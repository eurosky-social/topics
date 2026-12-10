import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Lexicons } from "@atproto/lexicon";
import type { FastifyInstance } from "fastify";
import type { Pool } from "../src/db.ts";
import { buildApp } from "../src/server.ts";
import { refreshStats } from "../src/stats.ts";
import { feedRkey } from "../src/topic.ts";
import { computeTrends } from "../src/trends.ts";
import { freshDatabase } from "./helpers/db.ts";
import { lexicons } from "./helpers/lexicons.ts";
import { addPost, did } from "./helpers/posts.ts";

const PUBLISHER = "did:plc:publisher";
const SERVICE = "did:web:topics.eurosky.tech";
const NOW = new Date(Date.now() - 60_000);
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);
const FEED = `at://${PUBLISHER}/app.bsky.feed.generator/${feedRkey("formula1")}`;

let pool: Pool;
let app: FastifyInstance;
let lex: Lexicons;

before(async () => {
  pool = await freshDatabase();
  lex = await lexicons();
  // Formula 1: chosen by 12 people writing German, plus #F1 hashtags elsewhere; a feed is published.
  for (let i = 0; i < 12; i++) {
    await addPost(pool, did(i), { tags: ["social.eurosky.topic:Formula 1"], hashtags: ["Monza"], langs: ["de"] }, minutesAgo(i + 1));
  }
  await addPost(pool, did(50), { hashtags: ["Formula1"], langs: ["en"] }, minutesAgo(30));
  await refreshStats(pool, NOW);
  await pool.query("UPDATE topics.topics SET feed_published_at = now() WHERE key = 'formula1'");
  await computeTrends(pool, NOW, { minHistoryHours: 0 });
  app = buildApp({ pool, serviceDid: SERVICE, hostname: "topics.eurosky.tech", publisherDid: PUBLISHER });
});
after(async () => {
  await app.close();
  await pool.end();
});

async function get(url: string, headers: Record<string, string> = {}) {
  const res = await app.inject({ method: "GET", url, headers });
  return { status: res.statusCode, headers: res.headers, body: res.json() as Record<string, any> };
}

test("did:web document: the feed generator lives here", async () => {
  const { status, body } = await get("/.well-known/did.json");
  assert.equal(status, 200);
  assert.deepEqual(body, {
    "@context": ["https://www.w3.org/ns/did/v1"],
    id: SERVICE,
    service: [{ id: "#bsky_fg", type: "BskyFeedGenerator", serviceEndpoint: "https://topics.eurosky.tech" }],
  });
});

test("describeFeedGenerator lists the published topic feeds", async () => {
  const { body } = await get("/xrpc/app.bsky.feed.describeFeedGenerator");
  lex.assertValidXrpcOutput("app.bsky.feed.describeFeedGenerator", body);
  assert.deepEqual(body, { did: SERVICE, feeds: [{ uri: FEED }] });
});

test("getFeedSkeleton pages a topic feed; other feeds are unknown", async () => {
  const first = await get(`/xrpc/app.bsky.feed.getFeedSkeleton?feed=${encodeURIComponent(FEED)}&limit=10`);
  assert.equal(first.status, 200);
  lex.assertValidXrpcOutput("app.bsky.feed.getFeedSkeleton", first.body);
  assert.equal(first.body.feed.length, 10);
  const second = await get(`/xrpc/app.bsky.feed.getFeedSkeleton?feed=${encodeURIComponent(FEED)}&limit=10&cursor=${first.body.cursor}`);
  // 12 chosen + 1 hashtag post.
  assert.equal(second.body.feed.length, 3);
  assert.equal(second.body.cursor, undefined);

  for (const feed of [
    `at://did:plc:someoneelse/app.bsky.feed.generator/${feedRkey("formula1")}`,
    `at://${PUBLISHER}/app.bsky.feed.generator/t-0000000000000000`,
    "not a uri",
  ]) {
    const res = await get(`/xrpc/app.bsky.feed.getFeedSkeleton?feed=${encodeURIComponent(feed)}`);
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "UnknownFeed");
  }
  const bad = await get(`/xrpc/app.bsky.feed.getFeedSkeleton?feed=${encodeURIComponent(FEED)}&cursor=forged`);
  assert.deepEqual([bad.status, bad.body.error], [400, "InvalidRequest"]);
});

test("searchTopics: the type-ahead, uncached, open to any origin", async () => {
  const res = await get("/xrpc/social.eurosky.topic.searchTopics?q=form");
  assert.equal(res.status, 200);
  lex.assertValidXrpcOutput("social.eurosky.topic.searchTopics", res.body);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(res.headers["access-control-allow-origin"], "*");
  assert.deepEqual(res.body.topics, [
    {
      topic: "formula1",
      displayName: "Formula 1",
      tag: "social.eurosky.topic:Formula 1",
      postCount: 13,
      authorCount: 13,
      topicPostCount: 12,
      feed: FEED,
    },
  ]);
  for (const url of ["/xrpc/social.eurosky.topic.searchTopics", "/xrpc/social.eurosky.topic.searchTopics?q=f&limit=99"]) {
    const bad = await get(url);
    assert.deepEqual([bad.status, bad.body.error], [400, "InvalidRequest"]);
  }
});

test("getTopic: any spelling; unknown topics are an error", async () => {
  const res = await get(`/xrpc/social.eurosky.topic.getTopic?topic=${encodeURIComponent("#Formula1")}`);
  lex.assertValidXrpcOutput("social.eurosky.topic.getTopic", res.body);
  assert.equal(res.body.topic.displayName, "Formula 1");
  const missing = await get("/xrpc/social.eurosky.topic.getTopic?topic=Nobody");
  assert.deepEqual([missing.status, missing.body.error], [400, "TopicNotFound"]);
});

test("getTopic: the topic of a published feed; any other feed is unknown", async () => {
  const res = await get(`/xrpc/social.eurosky.topic.getTopic?feed=${encodeURIComponent(FEED)}`);
  assert.equal(res.status, 200);
  lex.assertValidXrpcOutput("social.eurosky.topic.getTopic", res.body);
  assert.deepEqual([res.body.topic.topic, res.body.topic.displayName, res.body.topic.feed], ["formula1", "Formula 1", FEED]);

  for (const feed of [
    // Monza has a key, and so a record key, but no published feed.
    `at://${PUBLISHER}/app.bsky.feed.generator/${feedRkey("monza")}`,
    `at://did:plc:someoneelse/app.bsky.feed.generator/${feedRkey("formula1")}`,
    `at://${PUBLISHER}/app.bsky.feed.generator/t-0000000000000000`,
    `at://${PUBLISHER}/app.bsky.graph.list/${feedRkey("formula1")}`,
    "not a uri",
  ]) {
    const unknown = await get(`/xrpc/social.eurosky.topic.getTopic?feed=${encodeURIComponent(feed)}`);
    assert.deepEqual([unknown.status, unknown.body.error], [400, "TopicNotFound"], feed);
  }
  for (const url of [
    "/xrpc/social.eurosky.topic.getTopic",
    `/xrpc/social.eurosky.topic.getTopic?topic=Formula%201&feed=${encodeURIComponent(FEED)}`,
  ]) {
    const bad = await get(url);
    assert.deepEqual([bad.status, bad.body.error], [400, "InvalidRequest"], url);
  }
});

test("getTopicPosts: a topic's posts before or after its feed exists", async () => {
  const res = await get(`/xrpc/social.eurosky.topic.getTopicPosts?topic=${encodeURIComponent("Monza")}&limit=5`);
  lex.assertValidXrpcOutput("social.eurosky.topic.getTopicPosts", res.body);
  assert.equal(res.body.feed.length, 5);
  assert.ok(res.body.cursor);
  const empty = await get("/xrpc/social.eurosky.topic.getTopicPosts?topic=Nobody");
  assert.deepEqual(empty.body, { feed: [] });
});

test("getTrends: by the asked language, else Accept-Language, else all languages", async () => {
  const de = await get("/xrpc/social.eurosky.topic.getTrends", { "accept-language": "de-AT, en;q=0.5" });
  lex.assertValidXrpcOutput("social.eurosky.topic.getTrends", de.body);
  assert.equal(de.body.lang, "de");
  assert.deepEqual(
    de.body.trends.map((t: { topic: string }) => t.topic),
    ["formula1", "monza"],
  );
  assert.equal(de.body.trends[0].link, `/profile/${PUBLISHER}/feed/${feedRkey("formula1")}`);
  assert.equal(de.body.trends[0].feed, FEED);
  assert.equal(de.body.trends[1].link, "/search?q=Monza");
  assert.equal(de.headers.vary, "Accept-Language");
  const fr = await get("/xrpc/social.eurosky.topic.getTrends?lang=fr");
  assert.equal(fr.body.lang, "all");
});

test("the AppView's trends methods answer in its own formats; its suggestion methods answer empty", async () => {
  const skeleton = await get("/xrpc/app.bsky.unspecced.getTrendsSkeleton?viewer=did:plc:viewer&limit=5", { "accept-language": "de" });
  lex.assertValidXrpcOutput("app.bsky.unspecced.getTrendsSkeleton", skeleton.body);
  assert.equal(skeleton.body.trends[0].displayName, "Formula 1");
  assert.equal(skeleton.body.trends[0].dids.length, 5);
  const topics = await get("/xrpc/app.bsky.unspecced.getTrendingTopics?limit=5", { "accept-language": "de" });
  lex.assertValidXrpcOutput("app.bsky.unspecced.getTrendingTopics", topics.body);
  assert.equal(topics.body.topics[0].topic, "Formula 1");
  for (const nsid of [
    "app.bsky.unspecced.getSuggestedFeedsSkeleton",
    "app.bsky.unspecced.getSuggestedStarterPacksSkeleton",
    "app.bsky.unspecced.getSuggestedUsersSkeleton",
    "app.bsky.unspecced.getOnboardingSuggestedStarterPacksSkeleton",
  ]) {
    const res = await get(`/xrpc/${nsid}?viewer=did:plc:viewer&limit=10`);
    assert.equal(res.status, 200, nsid);
    lex.assertValidXrpcOutput(nsid, res.body);
  }
});

test("browsers may ask first, with any headers", async () => {
  const res = await app.inject({
    method: "OPTIONS",
    url: "/xrpc/social.eurosky.topic.searchTopics",
    headers: { origin: "https://mu.social", "access-control-request-method": "GET", "access-control-request-headers": "atproto-accept-labelers" },
  });
  assert.equal(res.statusCode, 204);
  assert.equal(res.headers["access-control-allow-origin"], "*");
  assert.equal(res.headers["access-control-allow-headers"], "atproto-accept-labelers");
});

test("health says how far behind the listener is (no listener yet: null)", async () => {
  assert.deepEqual((await get("/health")).body, { status: "ok", listener: null });
});

test("too many type-ahead requests from one address are refused for the rest of the minute", async () => {
  const limited = buildApp({
    pool,
    serviceDid: SERVICE,
    hostname: "topics.eurosky.tech",
    publisherDid: PUBLISHER,
    rateLimits: { search: 2, topic: 2, posts: 2, trends: 2, counts: 2 },
  });
  const statuses = [];
  for (let i = 0; i < 3; i++) statuses.push((await limited.inject({ method: "GET", url: "/xrpc/social.eurosky.topic.searchTopics?q=f" })).statusCode);
  // The AppView's calls are never limited.
  for (let i = 0; i < 3; i++) statuses.push((await limited.inject({ method: "GET", url: "/xrpc/app.bsky.feed.describeFeedGenerator" })).statusCode);
  assert.deepEqual(statuses, [200, 200, 429, 200, 200, 200]);
  await limited.close();
});

test("getDailyCounts: posts that chose a topic per day, every day listed, valid output", async () => {
  const { status, headers, body } = await get("/xrpc/social.eurosky.topic.getDailyCounts?days=2");
  assert.equal(status, 200);
  assert.equal(headers["cache-control"], "public, max-age=300");
  lex.assertValidXrpcOutput("social.eurosky.topic.getDailyCounts", body);
  // Two days, ending today (UTC); the 12 Formula 1 posts (the #F1 hashtag post doesn't count)
  // were made in the last few minutes, which can straddle midnight.
  assert.equal(body.days.length, 2);
  assert.equal(body.days[1].day, new Date().toISOString().slice(0, 10));
  const sum = (field: string) => body.days.reduce((n: number, d: Record<string, number>) => n + (d[field] ?? 0), 0);
  assert.equal(sum("posts"), 12);
  assert.equal(sum("newTopics"), 1);

  assert.equal((await get("/xrpc/social.eurosky.topic.getDailyCounts?days=0")).status, 400);
  assert.equal((await get("/xrpc/social.eurosky.topic.getDailyCounts?days=367")).status, 400);
  const all = await get("/xrpc/social.eurosky.topic.getDailyCounts");
  assert.equal(all.body.days?.length, 30);
});
