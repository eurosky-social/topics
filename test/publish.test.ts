import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import type { Pool } from "../src/db.ts";
import { feedCandidates, feedRecord, publishFeeds } from "../src/publish.ts";
import { refreshStats } from "../src/stats.ts";
import { feedRkey } from "../src/topic.ts";
import { freshDatabase } from "./helpers/db.ts";
import { lexicons } from "./helpers/lexicons.ts";
import { addPost, did } from "./helpers/posts.ts";

let pool: Pool;
before(async () => {
  pool = await freshDatabase();
});
after(async () => {
  await pool.end();
});
beforeEach(async () => {
  await pool.query("TRUNCATE topics.posts, topics.topics");
});

const NOW = new Date("2026-12-07T12:00:00.000Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);
const RULES = { minPosts: 5, minAuthors: 3, perRun: 20 };
const PUBLISHER = "did:plc:publisher";
const SERVICE = "did:web:topics.eurosky.tech";

// A PDS that answers the publisher's login, its profile and putRecord, and remembers the writes.
function fakePds(options: { did?: string; refuseAfter?: number } = {}) {
  const writes: Array<{ rkey: string; record: Record<string, unknown> }> = [];
  const fetchFn = (async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = url.pathname.replace("/xrpc/", "");
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (method === "com.atproto.server.createSession") {
      const body = JSON.parse(String(init?.body));
      assert.deepEqual(body, { identifier: "topics.eurosky.social", password: "app-pass" });
      return json(200, { did: options.did ?? PUBLISHER, accessJwt: "jwt" });
    }
    if (method === "com.atproto.repo.getRecord") {
      return json(200, { value: { avatar: { $type: "blob", ref: { $link: "bafkavatar" }, mimeType: "image/png", size: 1000 } } });
    }
    if (method === "com.atproto.repo.putRecord") {
      assert.equal((init?.headers as Record<string, string>).authorization, "Bearer jwt");
      if (options.refuseAfter !== undefined && writes.length >= options.refuseAfter) return json(429, { error: "RateLimitExceeded" });
      const body = JSON.parse(String(init?.body));
      assert.equal(body.repo, PUBLISHER);
      assert.equal(body.collection, "app.bsky.feed.generator");
      writes.push({ rkey: body.rkey, record: body.record });
      return json(200, { uri: `at://${PUBLISHER}/app.bsky.feed.generator/${body.rkey}`, cid: `bafy${writes.length}` });
    }
    return json(404, {});
  }) as typeof fetch;
  return { fetchFn, writes };
}

const publisher = { identifier: "topics.eurosky.social", password: "app-pass", pds: "https://eurosky.social" };

async function topicWithPeople(topic: string, people: number, extraHashtagPeople = 0) {
  for (let i = 0; i < people; i++) await addPost(pool, did(i), { tags: [`social.eurosky.topic:${topic}`] }, hoursAgo(i + 1));
  for (let i = 0; i < extraHashtagPeople; i++) await addPost(pool, did(100 + i), { hashtags: [topic.replace(/\s/g, "")] }, hoursAgo(i + 1));
}

test("a topic gets a feed once chosen, with enough posts by enough people; a busy hashtag alone doesn't", async () => {
  await topicWithPeople("Formula 1", 5);
  await topicWithPeople("Photo of the Day", 1, 6);
  await topicWithPeople("Too Few", 2, 1);
  for (let i = 0; i < 9; i++) await addPost(pool, did(i), { hashtags: ["JustAHashtag"] }, hoursAgo(1));
  await topicWithPeople("NSFW", 6);
  await refreshStats(pool, NOW);
  const keys = (await feedCandidates(pool, RULES, 20)).map((c) => c.key);
  assert.deepEqual(keys.sort(), ["formula1", "photooftheday"]);
});

test("publishing writes a valid feed record per topic and remembers it", async () => {
  await topicWithPeople("Photographers of the World", 5);
  await refreshStats(pool, NOW);
  const pds = fakePds();
  const n = await publishFeeds(pool, { publisher, publisherDid: PUBLISHER, serviceDid: SERVICE, rules: RULES, fetch: pds.fetchFn, now: () => NOW });
  assert.equal(n, 1);
  const [write] = pds.writes;
  assert.equal(write?.rkey, feedRkey("photographersoftheworld"));
  assert.equal(write?.record.displayName, "Photographers of the Wo…");
  assert.equal(write?.record.did, SERVICE);
  assert.deepEqual(write?.record.avatar, { $type: "blob", ref: { $link: "bafkavatar" }, mimeType: "image/png", size: 1000 });
  (await lexicons()).assertValidRecord("app.bsky.feed.generator", { ...write?.record, avatar: undefined });

  const { rows } = await pool.query("SELECT feed_published_at, feed_cid, feed_display_name FROM topics.topics WHERE key = 'photographersoftheworld'");
  assert.deepEqual(rows[0], { feed_published_at: NOW, feed_cid: "bafy1", feed_display_name: "Photographers of the Wo…" });
  // Published once only.
  assert.equal(await publishFeeds(pool, { publisher, publisherDid: PUBLISHER, serviceDid: SERVICE, rules: RULES, fetch: fakePds().fetchFn }), 0);
});

test("a PDS asking to slow down leaves the rest for the next run", async () => {
  await topicWithPeople("One", 5);
  await topicWithPeople("Two", 5);
  await topicWithPeople("Three", 5);
  await refreshStats(pool, NOW);
  const pds = fakePds({ refuseAfter: 1 });
  const n = await publishFeeds(pool, { publisher, publisherDid: PUBLISHER, serviceDid: SERVICE, rules: RULES, fetch: pds.fetchFn });
  assert.equal(n, 1);
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM topics.topics WHERE feed_published_at IS NULL AND topic_posts > 0");
  assert.equal(rows[0].n, 2);
});

test("a login for another account than PUBLISHER_DID publishes nothing", async () => {
  await topicWithPeople("Formula 1", 5);
  await refreshStats(pool, NOW);
  await assert.rejects(
    publishFeeds(pool, { publisher, publisherDid: PUBLISHER, serviceDid: SERVICE, rules: RULES, fetch: fakePds({ did: "did:plc:someoneelse" }).fetchFn }),
    /not PUBLISHER_DID/,
  );
});

test("feed records stay within the lexicon's limits", async () => {
  const record = feedRecord("👩‍💻".repeat(43), SERVICE, NOW);
  (await lexicons()).assertValidRecord("app.bsky.feed.generator", record);
});
