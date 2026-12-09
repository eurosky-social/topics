import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_HASHTAGS, postEntries, SOURCE_HASHTAG, SOURCE_TOPIC } from "../src/extract.ts";
import { postRecord } from "./helpers/posts.ts";

test("a post's topic and its hashtags, each under its key", () => {
  const post = postEntries(
    postRecord({ tags: ["social.eurosky.topic:Photo of the Day"], hashtags: ["Berlin", "Spree"], langs: ["de-DE"] }),
  );
  assert.deepEqual(post?.entries, [
    { key: "photooftheday", spelling: "Photo of the Day", source: SOURCE_TOPIC },
    { key: "berlin", spelling: "Berlin", source: SOURCE_HASHTAG },
    { key: "spree", spelling: "Spree", source: SOURCE_HASHTAG },
  ]);
  assert.deepEqual(post?.langs, ["de"]);
  assert.equal(post?.labeled, false);
  assert.equal(post?.createdAt?.toISOString(), "2026-12-07T10:00:00.000Z");
});

test("a hashtag with the topic's key is the topic, once", () => {
  const post = postEntries(postRecord({ tags: ["social.eurosky.topic:Photo of the Day"], hashtags: ["PhotoOfTheDay", "photooftheday"] }));
  assert.deepEqual(post?.entries, [{ key: "photooftheday", spelling: "Photo of the Day", source: SOURCE_TOPIC }]);
});

test("replies, posts without topic or hashtags, and non-records count for nothing", () => {
  assert.equal(postEntries(postRecord({ tags: ["social.eurosky.topic:Formula 1"], reply: true })), null);
  assert.equal(postEntries(postRecord({ hashtags: ["F1"], reply: true })), null);
  assert.equal(postEntries(postRecord({ tags: ["example-app-marker"] })), null);
  assert.equal(postEntries(null), null);
  assert.equal(postEntries("post"), null);
});

test("the text itself is not scanned: only hashtags a client marked count", () => {
  assert.equal(postEntries(postRecord({ text: "we were #1 today" })), null);
});

test("only the first few hashtags of a stuffed post count", () => {
  const tags = Array.from({ length: 12 }, (_, i) => `tag${i}`);
  const post = postEntries(postRecord({ hashtags: tags }));
  assert.equal(post?.entries.length, MAX_HASHTAGS);
  assert.deepEqual(
    post?.entries.map((e) => e.key),
    tags.slice(0, MAX_HASHTAGS),
  );
});

test("self-labelled adult content is marked", () => {
  assert.equal(postEntries(postRecord({ hashtags: ["art"], labels: ["nudity"] }))?.labeled, true);
  assert.equal(postEntries(postRecord({ hashtags: ["art"], labels: ["!no-unauthenticated"] }))?.labeled, false);
});

test("an unparseable createdAt is no date", () => {
  assert.equal(postEntries(postRecord({ hashtags: ["art"], createdAt: "yesterday" }))?.createdAt, null);
});

test("cashtags are ticker symbols, not topics: skipped, and not counted among the hashtags", () => {
  assert.equal(postEntries(postRecord({ hashtags: ["$AAPL", "$TSLA"] })), null);
  const tags = ["$AAPL", ...Array.from({ length: MAX_HASHTAGS }, (_, i) => `tag${i}`)];
  assert.deepEqual(
    postEntries(postRecord({ hashtags: tags }))?.entries.map((e) => e.key),
    tags.slice(1),
  );
});
