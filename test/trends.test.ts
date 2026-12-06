import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import type { Pool } from "../src/db.ts";
import { postEntries } from "../src/extract.ts";
import { writeOps, type Op } from "../src/store.ts";
import { acceptLanguages, computeTrends, readTrends, score } from "../src/trends.ts";
import { freshDatabase } from "./helpers/db.ts";
import { did, postRecord, type PostSpec } from "./helpers/posts.ts";

let pool: Pool;
before(async () => {
  pool = await freshDatabase();
});
after(async () => {
  await pool.end();
});
beforeEach(async () => {
  await pool.query("TRUNCATE topics.posts, topics.topics, topics.trends, topics.trend_state");
});

const NOW = new Date("2026-12-07T12:00:00.000Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);

let n = 0;
function op(author: string, spec: PostSpec, seenAt: Date): Op {
  n += 1;
  const post = postEntries(postRecord({ createdAt: seenAt.toISOString(), ...spec }));
  if (!post) throw new Error("nothing to index");
  return { kind: "create", uri: `at://${author}/app.bsky.feed.post/3t${String(n).padStart(11, "0")}`, did: author, post, seenAt };
}

// `people` different authors each post once, spread over the hour that ends `endMinutesAgo` ago.
function hourOf(key: string, people: number, endMinutesAgo: number, spec: PostSpec = {}, firstAuthor = 0): Op[] {
  return Array.from({ length: people }, (_, i) =>
    op(did(firstAuthor + i), { hashtags: [key], langs: ["en"], ...spec }, minutesAgo(endMinutesAgo + 1 + ((i * 7) % 58))),
  );
}

test("scoring: a trend needs enough people, twice an ordinary hour, and a clear excess", () => {
  const c = (authors: number, baseline: number) => ({ key: "k", lang: "all", authors, posts: authors, baseline });
  assert.equal(score(c(9, 0), 10), null);
  assert.equal(score(c(10, 0), 10)?.hot, true);
  // Busy every hour: not a trend.
  assert.equal(score(c(150, 100), 10), null);
  // Twice as busy, clearly above chance.
  assert.ok(score(c(25, 10), 10));
  assert.equal(score(c(25, 10), 10)?.hot, false);
});

test("trends per language: what spiked this hour, not what is always busy", async () => {
  const ops: Op[] = [];
  // A week of steady #Art: the same 12 people every hour, this hour too.
  for (let h = 0; h < 7 * 24 + 1; h++) ops.push(...hourOf("Art", 12, h * 60));
  // #Bundestag: one German post an hour, then 8 people this hour.
  for (let h = 1; h < 7 * 24 + 1; h++) ops.push(...hourOf("Bundestag", 1, h * 60, { langs: ["de"] }, 500));
  ops.push(...hourOf("Bundestag", 8, 0, { langs: ["de"] }, 600));
  // #Eclipse, new: 15 people this hour, English.
  ops.push(...hourOf("Eclipse", 15, 0, {}, 100));
  // Never trends: adult-labelled, backdated imports, blocked keys, one person posting a lot.
  ops.push(...hourOf("Spicy", 20, 0, { labels: ["porn"] }, 200));
  ops.push(...hourOf("Throwback", 20, 0, { createdAt: "2026-12-01T00:00:00.000Z" }, 300));
  ops.push(...hourOf("NSFW", 20, 0, {}, 400));
  for (let i = 0; i < 30; i++) ops.push(op(did(999), { hashtags: ["Spam"], langs: ["en"] }, minutesAgo(i + 1)));
  await writeOps(pool, ops);

  const result = await computeTrends(pool, NOW);
  assert.deepEqual(result, { languages: 3, trends: 3 });

  const en = await readTrends(pool, ["en"], 10);
  assert.equal(en.lang, "en");
  assert.deepEqual(en.trends.map((t) => [t.key, t.authors_1h, t.status]), [["eclipse", 15, "hot"]]);
  assert.equal(en.trends[0]?.display_name, "Eclipse");
  assert.equal(en.trends[0]?.started_at.toISOString(), NOW.toISOString());
  assert.equal(en.trends[0]?.sample_dids.length, 5);

  const de = await readTrends(pool, ["de", "en"], 10);
  assert.deepEqual(de.trends.map((t) => t.key), ["bundestag"]);

  // Across all languages Bundestag's 8 people are too few.
  const all = await readTrends(pool, [], 10);
  assert.equal(all.lang, "all");
  assert.deepEqual(all.trends.map((t) => t.key), ["eclipse"]);
  // A language without trends of its own gets those of all languages.
  assert.equal((await readTrends(pool, ["fr"], 10)).lang, "all");
});

test("a trend keeps the time it started while it keeps trending", async () => {
  const ops: Op[] = [];
  for (let h = 1; h < 48; h++) ops.push(...hourOf("Art", 2, h * 60));
  ops.push(...hourOf("Eclipse", 15, 0, {}, 100));
  await writeOps(pool, ops);
  await computeTrends(pool, NOW);
  const later = new Date(NOW.getTime() + 5 * 60_000);
  await computeTrends(pool, later);
  const { trends } = await readTrends(pool, [], 10);
  assert.equal(trends[0]?.key, "eclipse");
  assert.equal(trends[0]?.started_at.toISOString(), NOW.toISOString());
});

test("no trends until the index holds a day of history", async () => {
  await writeOps(pool, hourOf("Eclipse", 15, 0));
  assert.deepEqual(await computeTrends(pool, NOW), { languages: 0, trends: 0 });
  assert.deepEqual((await readTrends(pool, [], 10)).trends, []);
  assert.deepEqual(await computeTrends(pool, NOW, { minHistoryHours: 0 }), { languages: 2, trends: 2 });
});

test("Accept-Language: primary languages, most wanted first", () => {
  assert.deepEqual(acceptLanguages("fr-CH, fr;q=0.9, en;q=0.8, de;q=0.7, *;q=0.5"), ["fr", "en", "de"]);
  assert.deepEqual(acceptLanguages("en;q=0.2, de"), ["de", "en"]);
  assert.deepEqual(acceptLanguages("x-klingon, nl;q=0"), []);
  assert.deepEqual(acceptLanguages(undefined), []);
});
