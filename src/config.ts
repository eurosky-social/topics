export interface PublisherConfig {
  // The account whose repo holds the topic feeds' records (app.bsky.feed.generator).
  identifier: string;
  // An app password of that account.
  password: string;
  // Its PDS, e.g. https://eurosky.social.
  pds: string;
}

export interface FeedRules {
  // A topic gets a published feed once it has this many posts by this many people, and at
  // least one post that chose it as a topic (hashtag-only keys never get a feed record).
  minPosts: number;
  minAuthors: number;
  // Feed records written per run: the publisher's PDS allows a few hundred writes an hour.
  perRun: number;
}

export interface Config {
  databaseUrl: string;
  host: string;
  port: number;
  // The service's public host name, e.g. topics.eurosky.tech: its did:web and link base.
  hostname: string;
  // The feed generator's DID; did:web:<hostname> unless set.
  serviceDid: string;
  // The DID of the account that publishes the feed records; feeds are refused for any other.
  publisherDid: string | undefined;
  // Login for publishing feed records; unset: the worker publishes nothing.
  publisher: PublisherConfig | undefined;
  feedRules: FeedRules;
  // The Jetstream the listener follows (its /subscribe endpoint).
  jetstreamUrl: string;
  // Hashtag posts are kept this many days; posts that chose a topic are kept for good.
  hashtagRetentionDays: number;
  // Longest a public request's query may run before Postgres cancels it (ms); 0 for none.
  statementTimeoutMs: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const hostname = (env.PUBLIC_HOSTNAME || "topics.eurosky.tech").toLowerCase();
  if (!/^[a-z0-9.-]+(:[0-9]+)?$/.test(hostname)) throw new Error("PUBLIC_HOSTNAME must be a bare host name");
  const publisherDid = env.PUBLISHER_DID || undefined;
  if (publisherDid && !/^did:(plc|web):[A-Za-z0-9._:%-]+$/.test(publisherDid)) throw new Error("PUBLISHER_DID is not a DID");
  const identifier = env.PUBLISHER_IDENTIFIER || undefined;
  const password = env.PUBLISHER_APP_PASSWORD || undefined;
  if (Boolean(identifier) !== Boolean(password)) {
    throw new Error("PUBLISHER_IDENTIFIER and PUBLISHER_APP_PASSWORD go together");
  }
  if (identifier && !publisherDid) throw new Error("publishing feeds needs PUBLISHER_DID");
  return {
    databaseUrl: env.DATABASE_URL ?? "postgres://topics:topics@127.0.0.1:5436/topics",
    host: env.HOST ?? "127.0.0.1",
    port: wholeNumber(env.PORT, 3000, "PORT"),
    hostname,
    serviceDid: env.SERVICE_DID || `did:web:${hostname.replace(":", "%3A")}`,
    publisherDid,
    publisher:
      identifier && password
        ? { identifier, password, pds: (env.PUBLISHER_PDS || "https://eurosky.social").replace(/\/+$/, "") }
        : undefined,
    feedRules: {
      minPosts: wholeNumber(env.FEED_MIN_POSTS, 5, "FEED_MIN_POSTS"),
      minAuthors: wholeNumber(env.FEED_MIN_AUTHORS, 3, "FEED_MIN_AUTHORS"),
      perRun: wholeNumber(env.FEED_PUBLISH_PER_RUN, 20, "FEED_PUBLISH_PER_RUN"),
    },
    jetstreamUrl: env.JETSTREAM_URL || "wss://jetstream1.eurosky.network/subscribe",
    hashtagRetentionDays: wholeNumber(env.HASHTAG_RETENTION_DAYS, 30, "HASHTAG_RETENTION_DAYS"),
    statementTimeoutMs: wholeNumber(env.STATEMENT_TIMEOUT_MS, 3000, "STATEMENT_TIMEOUT_MS"),
  };
}

function wholeNumber(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a whole number`);
  return n;
}
