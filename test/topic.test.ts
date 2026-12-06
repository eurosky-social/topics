import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cleanTopic,
  encodeTopicTag,
  feedRkey,
  graphemeLength,
  parseTopicTag,
  primaryLanguages,
  TOPIC_TAG_PREFIX,
  topicKey,
  topicOfTags,
  topicTagFor,
  truncateGraphemes,
} from "../src/topic.ts";

test("the prefix leaves 43 graphemes of a 64-grapheme tag, more than the 40 writers use", () => {
  assert.equal(TOPIC_TAG_PREFIX.length, 21);
});

test("cleaning: one space between words, no leading #, no invisible characters", () => {
  assert.equal(cleanTopic("  Photo   of\tthe\nDay  "), "Photo of the Day");
  assert.equal(cleanTopic("##Photo"), "Photo");
  assert.equal(cleanTopic("# Photo"), "Photo");
  assert.equal(cleanTopic("Photo​graphy"), "Photography");
  assert.equal(cleanTopic("evil‮txt"), "eviltxt");
  // NFKC: full-width letters become ordinary ones.
  assert.equal(cleanTopic("ＡＢＣ"), "ABC");
  // The zero-width joiner of an emoji sequence stays.
  assert.equal(cleanTopic("👩‍💻 Coding"), "👩‍💻 Coding");
});

test("keys: spellings people would call the same topic match (docs/topic-tag.md)", () => {
  const cases: Array<[string, string]> = [
    ["Photo of the Day", "photooftheday"],
    ["photo of the day", "photooftheday"],
    ["#PhotoOfTheDay", "photooftheday"],
    ["photo_of_the_day", "photooftheday"],
    ["Women's Health", "womenshealth"],
    ["Industry 4.0", "industry40"],
    ["Café Culture", "caféculture"],
    ["Формула 1", "формула1"],
    ["İstanbul", "i̇stanbul"],
    ["🍕", "🍕"],
  ];
  for (const [written, key] of cases) assert.equal(topicKey(written), key, written);
  assert.equal(topicKey("!!!"), "");
});

test("reading a tag: the prefix, then the topic as spelled", () => {
  assert.deepEqual(parseTopicTag("social.eurosky.topic:Photo of the Day"), { display: "Photo of the Day", key: "photooftheday" });
  assert.deepEqual(parseTopicTag("social.eurosky.topic:  Ratio: 16:9 "), { display: "Ratio: 16:9", key: "ratio169" });
  assert.equal(parseTopicTag("Photo of the Day"), null);
  assert.equal(parseTopicTag("social.eurosky.topic"), null);
  assert.equal(parseTopicTag("social.eurosky.topic:"), null);
  assert.equal(parseTopicTag("social.eurosky.topic:  ?! "), null);
  assert.equal(parseTopicTag("social.eurosky.topics:Photo"), null);
  assert.equal(parseTopicTag(42), null);
  // Longer than a tag may be: not a valid record, ignored.
  assert.equal(parseTopicTag(`social.eurosky.topic:${"x".repeat(44)}`), null);
  // Up to what fits is read, even past the 40 writers keep to.
  assert.equal(parseTopicTag(`social.eurosky.topic:${"x".repeat(43)}`)?.display.length, 43);
});

test("a post's topic is the first usable topic tag among its tags", () => {
  assert.deepEqual(
    topicOfTags(["example-app-marker", "social.eurosky.topic:", "social.eurosky.topic:Formula 1", "social.eurosky.topic:Other"]),
    { display: "Formula 1", key: "formula1" },
  );
  assert.equal(topicOfTags(["meta:v=1"]), null);
  assert.equal(topicOfTags(undefined), null);
});

// 40 graphemes of "x" stacked with 12 combining marks each (25 bytes per grapheme; "x" has no
// precomposed forms, so NFKC leaves them): more bytes than a tag holds.
const HEAVY = `x${"\u0300\u0301\u0302\u0303\u0304\u0305\u0306\u0307\u0308\u0309\u030A\u030B"}`.repeat(40);

test("writing a tag: cleaned, at most 40 graphemes", () => {
  assert.equal(encodeTopicTag("  #Photo of the  Day "), "social.eurosky.topic:Photo of the Day");
  assert.equal(encodeTopicTag("👩‍💻".repeat(40)).length > 0, true);
  assert.throws(() => encodeTopicTag("x".repeat(41)), { code: "TopicTooLong" });
  assert.throws(() => encodeTopicTag(" # "), { code: "EmptyTopic" });
  assert.throws(() => encodeTopicTag("..."), { code: "EmptyTopic" });
  // 40 graphemes, but each stacked with combining marks: more bytes than a tag holds.
  assert.throws(() => encodeTopicTag(HEAVY), { code: "TopicTooLong" });
});

test("the tag for a known spelling always fits in a tag", () => {
  assert.equal(topicTagFor("Photo of the Day"), "social.eurosky.topic:Photo of the Day");
  const long = topicTagFor("x".repeat(64));
  assert.equal(long, `social.eurosky.topic:${"x".repeat(40)}`);
  const heavy = topicTagFor(HEAVY);
  assert.ok(Buffer.byteLength(heavy, "utf8") <= 640);
  assert.ok(parseTopicTag(heavy));
});

test("graphemes are counted as people see them", () => {
  assert.equal(graphemeLength("👩‍💻"), 1);
  assert.equal(graphemeLength("Café"), 4);
  assert.equal(truncateGraphemes("Photographers of the World", 24), "Photographers of the Wo…");
  assert.equal(graphemeLength(truncateGraphemes("Photographers of the World", 24)), 24);
  assert.equal(truncateGraphemes("Short", 24), "Short");
  // Each 👩‍💻 is 11 bytes: 24 graphemes would be 264 bytes, over a 240-byte limit.
  const coders = truncateGraphemes("👩‍💻".repeat(30), 24, 240);
  assert.ok(Buffer.byteLength(coders, "utf8") <= 240);
  assert.equal(coders, `${"👩‍💻".repeat(21)}…`);
});

test("feed record keys: derived from the key, valid record keys, stable", () => {
  const rkey = feedRkey("photooftheday");
  assert.match(rkey, /^t-[0-9a-f]{16}$/);
  assert.equal(feedRkey("photooftheday"), rkey);
  assert.notEqual(feedRkey("formula1"), rkey);
});

test("languages: primary subtags, at most three, no duplicates", () => {
  assert.deepEqual(primaryLanguages(["de-AT", "de", "EN", "pt_BR", "fr"]), ["de", "en", "pt"]);
  assert.deepEqual(primaryLanguages(["x", 7, "toolong-x"]), []);
  assert.deepEqual(primaryLanguages(undefined), []);
});
