import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import type { Pool } from "../src/db.ts";
import { readCursor, Sink, subscribeUrl, toOp } from "../src/listener.ts";
import { freshDatabase } from "./helpers/db.ts";
import { commit, postRecord } from "./helpers/posts.ts";

let pool: Pool;
before(async () => {
  pool = await freshDatabase();
});
after(async () => {
  await pool.end();
});
beforeEach(async () => {
  await pool.query("TRUNCATE topics.posts, topics.topics, meta.listener_cursors");
});

const ALICE = "did:plc:alice";

async function stream(messages: Array<Record<string, unknown>>): Promise<Sink> {
  const errors: unknown[] = [];
  const sink = new Sink(pool, (e) => errors.push(e), { flushMs: 5 });
  for (const m of messages) sink.push(JSON.stringify(m));
  await sink.flush();
  assert.deepEqual(errors, []);
  return sink;
}

async function rows(): Promise<Array<{ key: string; uri: string; source: number; spelling: string; langs: string[] }>> {
  return (await pool.query("SELECT key, uri, source, spelling, langs FROM topics.posts ORDER BY uri, key")).rows;
}

test("messages become operations; everything else is skipped", () => {
  const created = toOp(commit(ALICE, "3kone", "create", postRecord({ hashtags: ["F1"] })));
  assert.equal(created?.kind, "create");
  assert.equal((created as { uri: string }).uri, "at://did:plc:alice/app.bsky.feed.post/3kone");
  assert.equal(toOp(commit(ALICE, "3kone", "create", postRecord({ text: "nothing to index" }))), null);
  assert.deepEqual(toOp(commit(ALICE, "3kone", "delete")), { kind: "delete", uri: "at://did:plc:alice/app.bsky.feed.post/3kone" });
  // An edit that leaves nothing to index still replaces what was there.
  assert.equal((toOp(commit(ALICE, "3kone", "update", postRecord({ text: "plain now" }))) as { post: unknown }).post, null);
  assert.equal(toOp({ ...commit(ALICE, "3kone", "create", postRecord({ hashtags: ["F1"] })), commit: { collection: "app.bsky.feed.like", operation: "create", rkey: "3k" } }), null);
  assert.equal(toOp(commit("not-a-did", "3kone", "create", postRecord({ hashtags: ["F1"] }))), null);
  assert.equal(toOp(commit(ALICE, "bad/rkey", "create", postRecord({ hashtags: ["F1"] }))), null);
  assert.deepEqual(toOp({ did: ALICE, kind: "account", account: { active: false, status: "deleted" } }), { kind: "deleteAccount", did: ALICE });
  assert.equal(toOp({ did: ALICE, kind: "account", account: { active: false, status: "deactivated" } }), null);
  assert.equal(toOp({ did: ALICE, kind: "identity" }), null);
});

test("the subscription asks for posts only, from the saved position", () => {
  const url = new URL(subscribeUrl("wss://jetstream1.eurosky.network/subscribe", 1765100000000000));
  assert.equal(url.searchParams.get("wantedCollections"), "app.bsky.feed.post");
  assert.equal(url.searchParams.get("cursor"), "1765100000000000");
});

test("posts are recorded under each key, and the position is saved", async () => {
  await stream([
    commit(ALICE, "3kone", "create", postRecord({ tags: ["social.eurosky.topic:Formula 1"], hashtags: ["F1"], langs: ["de"] }), 1_000),
    commit(ALICE, "3ktwo", "create", postRecord({ text: "no tags" }), 2_000),
    { did: ALICE, time_us: 3_000, kind: "identity" },
  ]);
  assert.deepEqual(await rows(), [
    { key: "f1", uri: "at://did:plc:alice/app.bsky.feed.post/3kone", source: 2, spelling: "F1", langs: ["de"] },
    { key: "formula1", uri: "at://did:plc:alice/app.bsky.feed.post/3kone", source: 1, spelling: "Formula 1", langs: ["de"] },
  ]);
  assert.equal(await readCursor(pool), 3_000);
  const topics = await pool.query("SELECT key, suggestable, display_name FROM topics.topics ORDER BY key");
  // Chosen as a topic: offered by the type-ahead at once. A hashtag waits for the refresh.
  assert.deepEqual(topics.rows, [
    { key: "f1", suggestable: false, display_name: null },
    { key: "formula1", suggestable: true, display_name: "Formula 1" },
  ]);
});

test("a replayed stretch of the stream is recorded once, and the position never goes back", async () => {
  const messages = [commit(ALICE, "3kone", "create", postRecord({ hashtags: ["F1"] }), 5_000)];
  await stream(messages);
  await stream([commit(ALICE, "3kone", "create", postRecord({ hashtags: ["F1"] }), 4_000)]);
  assert.equal((await rows()).length, 1);
  assert.equal(await readCursor(pool), 5_000);
});

test("an edit replaces what a post was recorded under; a deletion removes it", async () => {
  await stream([commit(ALICE, "3kone", "create", postRecord({ hashtags: ["F1", "Monza"] }), 1_000)]);
  await stream([commit(ALICE, "3kone", "update", postRecord({ hashtags: ["Imola"] }), 2_000)]);
  assert.deepEqual((await rows()).map((r) => r.key), ["imola"]);
  await stream([commit(ALICE, "3kone", "delete", undefined, 3_000)]);
  assert.deepEqual(await rows(), []);
});

test("created and deleted in one batch is not recorded", async () => {
  await stream([
    commit(ALICE, "3kone", "create", postRecord({ hashtags: ["F1"] }), 1_000),
    commit(ALICE, "3kone", "delete", undefined, 2_000),
  ]);
  assert.deepEqual(await rows(), []);
});

test("a deleted account's posts go", async () => {
  await stream([
    commit(ALICE, "3kone", "create", postRecord({ hashtags: ["F1"] }), 1_000),
    commit("did:plc:bob", "3kone", "create", postRecord({ hashtags: ["F1"] }), 1_000),
    { did: ALICE, time_us: 2_000, kind: "account", account: { active: false, did: ALICE, status: "deleted" } },
  ]);
  assert.deepEqual((await rows()).map((r) => r.uri), ["at://did:plc:bob/app.bsky.feed.post/3kone"]);
});

test("a post dated in the future sorts as when it was seen", async () => {
  const seen = Date.parse("2026-12-07T10:00:00.000Z");
  await stream([commit(ALICE, "3kone", "create", postRecord({ hashtags: ["F1"], createdAt: "2030-01-01T00:00:00.000Z" }), seen * 1000)]);
  const { rows: r } = await pool.query<{ sort_at: Date; created_at: Date }>("SELECT sort_at, created_at FROM topics.posts");
  assert.equal(r[0]?.sort_at.toISOString(), "2026-12-07T10:00:00.000Z");
  assert.equal(r[0]?.created_at.toISOString(), "2030-01-01T00:00:00.000Z");
});

test("a failed write stops the sink and reports it, so the connection can start over", async () => {
  const errors: unknown[] = [];
  const broken = { query: async () => Promise.reject(new Error("db down")), connect: async () => Promise.reject(new Error("db down")) } as unknown as Pool;
  const sink = new Sink(broken, (e) => errors.push(e), { flushMs: 5 });
  sink.push(JSON.stringify(commit(ALICE, "3kone", "create", postRecord({ hashtags: ["F1"] }))));
  await sink.flush();
  sink.push(JSON.stringify(commit(ALICE, "3ktwo", "create", postRecord({ hashtags: ["F1"] }))));
  await sink.flush();
  assert.equal(errors.length, 1);
});
