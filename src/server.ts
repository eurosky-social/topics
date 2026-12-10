import Fastify, { LogController, type FastifyInstance, type FastifyServerOptions } from "fastify";
import { isBusy, type Pool } from "./db.ts";
import { registerRateLimits, type RateLimits } from "./limits.ts";
import { POST_COLLECTION, readCursor } from "./listener.ts";
import {
  CursorError,
  dailyCounts,
  feedUri,
  getTopic,
  keyOfFeed,
  publishedFeeds,
  searchTopics,
  topicPosts,
} from "./queries.ts";
import { topicKey } from "./topic.ts";
import { acceptLanguages, readTrends, type TrendRow } from "./trends.ts";

export interface AppOptions {
  pool: Pool;
  // The feed generator's DID, e.g. did:web:topics.eurosky.tech.
  serviceDid: string;
  // The service's public host name; /.well-known/did.json answers when serviceDid is its did:web.
  hostname: string;
  // The account the feed records live in; without it no feed is served.
  publisherDid?: string;
  logger?: FastifyServerOptions["logger"];
  // Requests per client address and minute for the endpoints apps call; none when unset.
  rateLimits?: RateLimits;
}

class XrpcError extends Error {
  readonly status: number;
  readonly error: string;
  constructor(status: number, error: string, message: string) {
    super(message);
    this.status = status;
    this.error = error;
  }
}

const limit = (max: number, fallback: number) => ({ type: "integer", minimum: 1, maximum: max, default: fallback }) as const;
const cursor = { type: "string", minLength: 1, maxLength: 3000 } as const;

const schemas = {
  searchTopics: {
    type: "object",
    required: ["q"],
    properties: { q: { type: "string", minLength: 1, maxLength: 100 }, limit: limit(25, 8) },
  },
  getTopic: {
    type: "object",
    properties: {
      topic: { type: "string", minLength: 1, maxLength: 640 },
      feed: { type: "string", minLength: 1, maxLength: 3000 },
    },
  },
  getTopicPosts: {
    type: "object",
    required: ["topic"],
    properties: { topic: { type: "string", minLength: 1, maxLength: 640 }, limit: limit(100, 30), cursor },
  },
  getTrends: {
    type: "object",
    properties: { lang: { type: "string", pattern: "^[a-z]{2,3}$" }, limit: limit(50, 10) },
  },
  getFeedSkeleton: {
    type: "object",
    required: ["feed"],
    properties: { feed: { type: "string", minLength: 1, maxLength: 3000 }, limit: limit(100, 50), cursor },
  },
  appviewList: {
    type: "object",
    properties: { limit: limit(25, 10) },
  },
  getDailyCounts: {
    type: "object",
    properties: { days: limit(366, 30) },
  },
} as const;

const FEED_URI = /^at:\/\/([^/]+)\/app\.bsky\.feed\.generator\/([A-Za-z0-9._:~-]{1,512})$/;

// Where a trend leads in an app: the topic's feed, else a search for it.
function trendLink(t: TrendRow, publisherDid: string | undefined): string {
  if (t.feed_published_at && t.feed_rkey && publisherDid) return `/profile/${publisherDid}/feed/${t.feed_rkey}`;
  return `/search?q=${encodeURIComponent(t.display_name)}`;
}

export function buildApp({ pool, serviceDid, hostname, publisherDid, logger = false, rateLimits }: AppOptions): FastifyInstance {
  // No per-request log lines: requests carry what people type into the type-ahead.
  const app = Fastify({
    logger,
    logController: new LogController({ disableRequestLogging: true }),
    // The edge (Caddy) passes the client's address in X-Forwarded-For; only a proxy on this
    // machine or its container network is believed.
    trustProxy: "127.0.0.1,::1,172.16.0.0/12",
  });

  if (rateLimits) registerRateLimits(app, rateLimits);

  // Apps on any origin may call every endpoint from a browser; no credentials are involved.
  app.addHook("onRequest", async (request, reply) => {
    if (request.url.startsWith("/xrpc/") || request.url.startsWith("/.well-known/")) {
      reply.header("Access-Control-Allow-Origin", "*");
    }
  });
  app.options("/xrpc/*", async (request, reply) =>
    reply
      .code(204)
      .header("Access-Control-Allow-Methods", "GET")
      .header("Access-Control-Allow-Headers", request.headers["access-control-request-headers"] ?? "*")
      .header("Access-Control-Max-Age", "86400")
      .send(),
  );

  app.setErrorHandler(async (error, request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (error instanceof XrpcError) return reply.code(error.status).send({ error: error.error, message: error.message });
    if (error instanceof CursorError) return reply.code(400).send({ error: "InvalidRequest", message: error.message });
    if ((error as { validation?: unknown }).validation) {
      return reply.code(400).send({ error: "InvalidRequest", message: (error as Error).message });
    }
    if (isBusy(error)) {
      request.log.warn({ code: (error as { code?: string }).code ?? "pool" }, "busy");
      return reply.code(503).header("Retry-After", "5").send({ error: "Busy", message: "busy; try again in a few seconds" });
    }
    request.log.error({ err: error }, "request failed");
    return reply.code(500).send({ error: "InternalServerError", message: "something went wrong" });
  });

  app.get("/health", async () => {
    const at = await readCursor(pool, POST_COLLECTION);
    return {
      status: "ok",
      listener: at === undefined ? null : { at: new Date(at / 1000).toISOString(), behindSeconds: Math.round((Date.now() - at / 1000) / 1000) },
    };
  });

  // did:web document: the feed records point here (#bsky_fg).
  app.get("/.well-known/did.json", async (_request, reply) => {
    const own = `did:web:${hostname.replace(":", "%3A")}`;
    if (serviceDid !== own) throw new XrpcError(404, "NotFound", "this service's DID is not its did:web");
    reply.header("Cache-Control", "public, max-age=3600");
    return {
      "@context": ["https://www.w3.org/ns/did/v1"],
      id: serviceDid,
      service: [{ id: "#bsky_fg", type: "BskyFeedGenerator", serviceEndpoint: `https://${hostname}` }],
    };
  });

  // The topic whose published feed this is: the feed's record lives in the publisher's repo and
  // its record key is the topic's. Null for any other feed, or a topic whose feed isn't out yet.
  async function topicOfFeed(uri: string) {
    const m = FEED_URI.exec(uri);
    const key = m && publisherDid && m[1] === publisherDid ? await keyOfFeed(pool, m[2]!) : null;
    const topic = key ? await getTopic(pool, key, publisherDid) : null;
    return topic?.feed === uri ? topic : null;
  }

  // --- For apps: type-ahead, one topic, a topic's posts, trends ---------------------------

  app.get<{ Querystring: { q: string; limit: number } }>(
    "/xrpc/social.eurosky.topic.searchTopics",
    { schema: { querystring: schemas.searchTopics } },
    async (request, reply) => {
      // What people type is not kept anywhere along the way.
      reply.header("Cache-Control", "no-store");
      return { topics: await searchTopics(pool, request.query.q, request.query.limit, publisherDid) };
    },
  );

  // A topic by any spelling, or the topic of one of its published feeds (apps writing a post
  // from that feed name its topic).
  app.get<{ Querystring: { topic?: string; feed?: string } }>(
    "/xrpc/social.eurosky.topic.getTopic",
    { schema: { querystring: schemas.getTopic } },
    async (request, reply) => {
      const { topic: spelling, feed } = request.query;
      if ((spelling === undefined) === (feed === undefined)) {
        throw new XrpcError(400, "InvalidRequest", "give exactly one of topic and feed");
      }
      const topic = spelling !== undefined ? await getTopic(pool, spelling, publisherDid) : await topicOfFeed(feed!);
      if (!topic) {
        throw new XrpcError(400, "TopicNotFound", spelling !== undefined ? "nobody has used this topic" : "not a topic feed of this service");
      }
      reply.header("Cache-Control", "public, max-age=60");
      return { topic };
    },
  );

  app.get<{ Querystring: { topic: string; limit: number; cursor?: string } }>(
    "/xrpc/social.eurosky.topic.getTopicPosts",
    { schema: { querystring: schemas.getTopicPosts } },
    async (request, reply) => {
      const key = topicKey(request.query.topic);
      if (!key) throw new XrpcError(400, "InvalidRequest", "topic has no letters, digits or emoji");
      reply.header("Cache-Control", "public, max-age=15");
      return topicPosts(pool, key, request.query.limit, request.query.cursor);
    },
  );

  app.get<{ Querystring: { lang?: string; limit: number } }>(
    "/xrpc/social.eurosky.topic.getTrends",
    { schema: { querystring: schemas.getTrends } },
    async (request, reply) => {
      const langs = request.query.lang ? [request.query.lang] : acceptLanguages(request.headers["accept-language"]);
      const { lang, trends } = await readTrends(pool, langs, request.query.limit);
      reply.header("Cache-Control", "public, max-age=60").header("Vary", "Accept-Language");
      return {
        lang,
        trends: trends.map((t) => ({
          topic: t.key,
          displayName: t.display_name,
          postCount: t.posts_1h,
          authorCount: t.authors_1h,
          startedAt: t.started_at.toISOString(),
          ...(t.status ? { status: t.status } : {}),
          ...(t.feed_published_at && publisherDid && t.feed_rkey ? { feed: feedUri(publisherDid, t.feed_rkey) } : {}),
          link: trendLink(t, publisherDid),
        })),
      };
    },
  );

  // How many posts chose a topic each day: for dashboards. Counts only, nothing about anyone.
  app.get<{ Querystring: { days: number } }>(
    "/xrpc/social.eurosky.topic.getDailyCounts",
    { schema: { querystring: schemas.getDailyCounts } },
    async (request, reply) => {
      reply.header("Cache-Control", "public, max-age=300");
      return { days: await dailyCounts(pool, request.query.days) };
    },
  );

  // --- Feed generator ----------------------------------------------------------------------

  app.get("/xrpc/app.bsky.feed.describeFeedGenerator", async () => ({
    did: serviceDid,
    feeds: publisherDid ? (await publishedFeeds(pool)).map((rkey) => ({ uri: feedUri(publisherDid, rkey) })) : [],
  }));

  app.get<{ Querystring: { feed: string; limit: number; cursor?: string } }>(
    "/xrpc/app.bsky.feed.getFeedSkeleton",
    { schema: { querystring: schemas.getFeedSkeleton } },
    async (request) => {
      const m = FEED_URI.exec(request.query.feed);
      const key = m && publisherDid && m[1] === publisherDid ? await keyOfFeed(pool, m[2]!) : null;
      if (!key) throw new XrpcError(400, "UnknownFeed", "not a topic feed of this service");
      return topicPosts(pool, key, request.query.limit, request.query.cursor);
    },
  );

  // --- For the AppView (BSKY_TOPICS_URL): its trends methods, and empty answers for the
  // --- suggestion methods it sends to the same service -------------------------------------

  app.get<{ Querystring: { limit: number } }>(
    "/xrpc/app.bsky.unspecced.getTrendsSkeleton",
    { schema: { querystring: schemas.appviewList } },
    async (request) => {
      const { trends } = await readTrends(pool, acceptLanguages(request.headers["accept-language"]), request.query.limit);
      return {
        trends: trends.map((t) => ({
          topic: t.key,
          displayName: t.display_name,
          link: trendLink(t, publisherDid),
          startedAt: t.started_at.toISOString(),
          postCount: t.posts_1h,
          ...(t.status ? { status: t.status } : {}),
          dids: t.sample_dids,
        })),
      };
    },
  );

  app.get<{ Querystring: { limit: number } }>(
    "/xrpc/app.bsky.unspecced.getTrendingTopics",
    { schema: { querystring: schemas.appviewList } },
    async (request) => {
      const { trends } = await readTrends(pool, acceptLanguages(request.headers["accept-language"]), request.query.limit);
      return {
        topics: trends.map((t) => ({ topic: t.display_name, displayName: t.display_name, link: trendLink(t, publisherDid) })),
        suggested: [],
      };
    },
  );

  app.get("/xrpc/app.bsky.unspecced.getSuggestedFeedsSkeleton", async () => ({ feeds: [] }));
  app.get("/xrpc/app.bsky.unspecced.getSuggestedStarterPacksSkeleton", async () => ({ starterPacks: [] }));
  app.get("/xrpc/app.bsky.unspecced.getOnboardingSuggestedStarterPacksSkeleton", async () => ({ starterPacks: [] }));
  app.get("/xrpc/app.bsky.unspecced.getSuggestedUsersSkeleton", async () => ({ dids: [] }));

  return app;
}
