import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import type { Pool } from "../src/db.ts";
import { dailyCounts, decodeCursor, encodeCursor, getTopic, searchTopics, topicPosts } from "../src/queries.ts";
import { refreshStats } from "../src/stats.ts";
import { feedRkey } from "../src/topic.ts";
import { freshDatabase } from "./helpers/db.ts";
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

test("the refresh counts the last week, picks the spelling to show, and decides what is offered", async () => {
  // Chosen as a topic by two people, written two ways; one more uses the hashtag.
  await addPost(pool, did(1), { tags: ["social.eurosky.topic:Photo of the Day"] }, hoursAgo(1));
  await addPost(pool, did(2), { tags: ["social.eurosky.topic:photo of the day"] }, hoursAgo(2));
  await addPost(pool, did(3), { tags: ["social.eurosky.topic:Photo of the Day"] }, hoursAgo(3));
  await addPost(pool, did(4), { hashtags: ["PhotoOfTheDay"] }, hoursAgo(4));
  // A hashtag nobody chose: offered once three people use it in a week.
  for (const i of [1, 2, 3]) await addPost(pool, did(i), { hashtags: ["Sunset"] }, hoursAgo(i));
  await addPost(pool, did(1), { hashtags: ["Rare"] }, hoursAgo(1));
  // Only older than a week, and only adult-labelled: not counted.
  await addPost(pool, did(5), { hashtags: ["Sunset"] }, hoursAgo(24 * 8));
  for (const i of [6, 7, 8]) await addPost(pool, did(i), { hashtags: ["Spicy"], labels: ["porn"] }, hoursAgo(1));

  await refreshStats(pool, NOW);
  const { rows } = await pool.query(
    `SELECT key, display_name, topic_posts, topic_authors, posts_7d, authors_7d, suggestable FROM topics.topics ORDER BY key`,
  );
  assert.deepEqual(rows, [
    { key: "photooftheday", display_name: "Photo of the Day", topic_posts: 3, topic_authors: 3, posts_7d: 4, authors_7d: 4, suggestable: true },
    { key: "rare", display_name: "Rare", topic_posts: 0, topic_authors: 0, posts_7d: 1, authors_7d: 1, suggestable: false },
    { key: "spicy", display_name: null, topic_posts: 0, topic_authors: 0, posts_7d: 0, authors_7d: 0, suggestable: false },
    { key: "sunset", display_name: "Sunset", topic_posts: 0, topic_authors: 0, posts_7d: 3, authors_7d: 3, suggestable: true },
  ]);

  // A week later the hashtag has faded: counts cleared, no longer offered.
  await refreshStats(pool, new Date(NOW.getTime() + 8 * 86_400_000));
  const sunset = await pool.query("SELECT posts_7d, suggestable FROM topics.topics WHERE key = 'sunset'");
  assert.deepEqual(sunset.rows[0], { posts_7d: 0, suggestable: false });
});

test("type-ahead: prefix of the key in any spelling, exact match first, then by people", async () => {
  for (const i of [1, 2, 3, 4]) await addPost(pool, did(i), { hashtags: ["Photography"] }, hoursAgo(i));
  for (const i of [1, 2]) await addPost(pool, did(i), { tags: ["social.eurosky.topic:Photo of the Day"] }, hoursAgo(i));
  await addPost(pool, did(9), { tags: ["social.eurosky.topic:Photo"] }, hoursAgo(1));
  await addPost(pool, did(9), { tags: ["social.eurosky.topic:Pottery"] }, hoursAgo(1));
  await refreshStats(pool, NOW);

  const names = async (q: string) => (await searchTopics(pool, q, 8)).map((t) => t.displayName);
  // "Photo of the Day": 2 people chose it (×2) + 2 this week = 6; "Photography": 4.
  assert.deepEqual(await names("photo"), ["Photo", "Photo of the Day", "Photography"]);
  assert.deepEqual(await names("Photo of"), ["Photo of the Day"]);
  assert.deepEqual(await names("#PhotoOf"), ["Photo of the Day"]);
  assert.deepEqual(await names("p"), ["Photo of the Day", "Photography", "Photo", "Pottery"]);
  assert.deepEqual(await names("?!"), []);

  const [view] = await searchTopics(pool, "photo of", 1, "did:plc:publisher");
  assert.deepEqual(view, {
    topic: "photooftheday",
    displayName: "Photo of the Day",
    tag: "social.eurosky.topic:Photo of the Day",
    postCount: 2,
    authorCount: 2,
    topicPostCount: 2,
  });
});

test("daily counts leave blocked keys out, as posts and as new topics", async () => {
  const at = (iso: string) => new Date(iso);
  await addPost(pool, did(1), { tags: ["social.eurosky.topic:Formula 1"] }, at("2026-12-07T08:00:00Z"));
  await addPost(pool, did(2), { tags: ["social.eurosky.topic:Spam Topic"] }, at("2026-12-07T09:00:00Z"));
  await addPost(pool, did(3), { tags: ["social.eurosky.topic:Spam Topic"] }, at("2026-12-07T10:00:00Z"));
  assert.deepEqual(await dailyCounts(pool, 1, NOW), [{ day: "2026-12-07", posts: 3, authors: 3, newTopics: 2 }]);
  await pool.query("INSERT INTO topics.blocked_keys (key, reason) VALUES ('spamtopic', 'test')");
  assert.deepEqual(await dailyCounts(pool, 1, NOW), [{ day: "2026-12-07", posts: 1, authors: 1, newTopics: 1 }]);
});

test("type-ahead: blocked keys are never offered", async () => {
  await addPost(pool, did(1), { tags: ["social.eurosky.topic:NSFW"] }, hoursAgo(1));
  await refreshStats(pool, NOW);
  assert.deepEqual(await searchTopics(pool, "ns", 8), []);
  assert.equal(await getTopic(pool, "NSFW"), null);
});

test("a blocked key serves no posts, from the moment it is blocked", async () => {
  await addPost(pool, did(1), { tags: ["social.eurosky.topic:NSFW"] }, hoursAgo(2));
  await addPost(pool, did(2), { hashtags: ["Monza"] }, hoursAgo(1));
  assert.deepEqual(await topicPosts(pool, "nsfw", 10), { feed: [] });
  assert.equal((await topicPosts(pool, "monza", 10)).feed.length, 1);
  await pool.query("INSERT INTO topics.blocked_keys (key, reason) VALUES ('monza', 'test')");
  assert.deepEqual(await topicPosts(pool, "monza", 10), { feed: [] });
});

test("a topic by any spelling; its feed once published", async () => {
  await addPost(pool, did(1), { hashtags: ["PhotoOfTheDay"] }, hoursAgo(1));
  // Before any refresh, the latest spelling stands in.
  assert.equal((await getTopic(pool, "Photo of the Day"))?.displayName, "PhotoOfTheDay");
  await addPost(pool, did(2), { tags: ["social.eurosky.topic:Photo of the Day"] }, hoursAgo(1));
  await refreshStats(pool, NOW);
  const topic = await getTopic(pool, "#photooftheday", "did:plc:publisher");
  assert.equal(topic?.displayName, "Photo of the Day");
  assert.equal(topic?.feed, undefined);
  await pool.query("UPDATE topics.topics SET feed_published_at = now()");
  assert.equal(
    (await getTopic(pool, "photooftheday", "did:plc:publisher"))?.feed,
    `at://did:plc:publisher/app.bsky.feed.generator/${feedRkey("photooftheday")}`,
  );
  assert.equal(await getTopic(pool, "Nobody Uses This"), null);
});

test("a topic's posts: newest first, chosen and hashtag alike, paged without gaps or repeats", async () => {
  // Posts 10 to 4 hours ago, alternating chosen topic and hashtag.
  const uris: string[] = [];
  for (let i = 0; i < 7; i++) {
    const spec = i % 2 ? { hashtags: ["Formula1"] } : { tags: ["social.eurosky.topic:Formula 1"] };
    uris.push(await addPost(pool, did(i), spec, hoursAgo(10 - i)));
  }
  // Two posts at the same moment, 3 hours ago, on either side of a page break: the URI breaks
  // the tie (higher first).
  const tied = [
    await addPost(pool, did(7), { hashtags: ["Formula_1"] }, hoursAgo(3)),
    await addPost(pool, did(8), { tags: ["social.eurosky.topic:Formula 1"] }, hoursAgo(3)),
  ].sort()
    .reverse();
  await addPost(pool, did(9), { hashtags: ["Other"] }, hoursAgo(1));

  const seen: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = await topicPosts(pool, "formula1", 1 + (pages === 0 ? 0 : 2), cursor);
    seen.push(...page.feed.map((f) => f.post));
    cursor = page.cursor;
    pages += 1;
  } while (cursor && pages < 10);
  assert.deepEqual(seen, [...tied, ...uris.slice().reverse()]);
  assert.equal(pages, 4);
  // The last page has no cursor at all (the AppView refuses "cursor": null).
  const last = await topicPosts(pool, "formula1", 100);
  assert.equal("cursor" in last, false);
});

test("cursors round-trip, and a forged one is refused", () => {
  const c = encodeCursor(1765100000123, "at://did:plc:x/app.bsky.feed.post/3k~a.b");
  assert.deepEqual(decodeCursor(c), { sortAt: new Date(1765100000123), uri: "at://did:plc:x/app.bsky.feed.post/3k~a.b" });
  assert.throws(() => decodeCursor("nope"));
  assert.throws(() => decodeCursor(`123.${Buffer.from("http://x").toString("base64url")}`));
});

test("daily counts: posts that chose a topic, per UTC day, every day listed, new topics on their first day", async () => {
  const at = (iso: string) => new Date(iso);
  // 5 December: two people choose Formula 1, one of them twice; a hashtag post doesn't count.
  await addPost(pool, did(1), { tags: ["social.eurosky.topic:Formula 1"] }, at("2026-12-05T08:00:00Z"));
  await addPost(pool, did(1), { tags: ["social.eurosky.topic:Formula 1"] }, at("2026-12-05T23:59:59Z"));
  await addPost(pool, did(2), { tags: ["social.eurosky.topic:formula1"] }, at("2026-12-05T10:00:00Z"));
  await addPost(pool, did(3), { hashtags: ["Formula1"] }, at("2026-12-05T10:00:00Z"));
  // 7 December: Formula 1 again (not new), and a new topic.
  await addPost(pool, did(2), { tags: ["social.eurosky.topic:Formula 1"] }, at("2026-12-07T00:00:00Z"));
  await addPost(pool, did(4), { tags: ["social.eurosky.topic:Photo of the Day"] }, at("2026-12-07T09:00:00Z"));
  // Dated tomorrow, seen today: it counts today.
  await addPost(pool, did(5), { tags: ["social.eurosky.topic:Sunsets"], createdAt: "2026-12-08T09:00:00.000Z" }, at("2026-12-07T11:00:00Z"));
  // Before the four days asked for: Knitting was first chosen on 1 December, so it is not new on the 4th.
  await addPost(pool, did(6), { tags: ["social.eurosky.topic:Knitting"] }, at("2026-12-01T12:00:00Z"));
  await addPost(pool, did(6), { tags: ["social.eurosky.topic:Knitting"] }, at("2026-12-04T12:00:00Z"));

  assert.deepEqual(await dailyCounts(pool, 4, NOW), [
    { day: "2026-12-04", posts: 1, authors: 1, newTopics: 0 },
    { day: "2026-12-05", posts: 3, authors: 2, newTopics: 1 },
    { day: "2026-12-06", posts: 0, authors: 0, newTopics: 0 },
    { day: "2026-12-07", posts: 3, authors: 3, newTopics: 2 },
  ]);
  assert.deepEqual(await dailyCounts(pool, 1, NOW), [{ day: "2026-12-07", posts: 3, authors: 3, newTopics: 2 }]);
});
