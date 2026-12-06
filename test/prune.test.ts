import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Pool } from "../src/db.ts";
import { prune } from "../src/prune.ts";
import { freshDatabase } from "./helpers/db.ts";
import { addPost, did } from "./helpers/posts.ts";

let pool: Pool;
before(async () => {
  pool = await freshDatabase();
});
after(async () => {
  await pool.end();
});

test("old hashtag posts and unused keys go; chosen topics and published feeds stay", async () => {
  const NOW = new Date("2026-12-07T12:00:00.000Z");
  const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);
  await addPost(pool, did(1), { hashtags: ["Old"] }, daysAgo(40));
  await addPost(pool, did(1), { hashtags: ["Fresh"] }, daysAgo(2));
  await addPost(pool, did(1), { tags: ["social.eurosky.topic:Kept Forever"], hashtags: ["OldTag"] }, daysAgo(40));
  await addPost(pool, did(2), { hashtags: ["Published"] }, daysAgo(40));
  await pool.query("UPDATE topics.topics SET first_seen_at = $1", [daysAgo(40)]);
  await pool.query("UPDATE topics.topics SET feed_published_at = now() WHERE key = 'published'");

  assert.deepEqual(await prune(pool, 30, NOW), { posts: 3, topics: 2 });
  const posts = await pool.query("SELECT key FROM topics.posts ORDER BY key");
  assert.deepEqual(posts.rows.map((r) => r.key), ["fresh", "keptforever"]);
  const topics = await pool.query("SELECT key FROM topics.topics ORDER BY key");
  assert.deepEqual(topics.rows.map((r) => r.key), ["fresh", "keptforever", "published"]);
});
