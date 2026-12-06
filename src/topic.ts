// The topic tag (docs/topic-tag.md): one entry in a post's `tags`, "social.eurosky.topic:<topic>".
// This module is the reference for cleaning a topic, encoding and reading the tag, and the key
// that groups spellings ("Photo of the Day", "#PhotoOfTheDay") into one topic.
import { createHash } from "node:crypto";

export const TOPIC_TAG_PREFIX = "social.eurosky.topic:";

// What writers may put after the prefix. The post lexicon allows 64 graphemes per tag and the
// prefix takes 21; 40 leaves room and is close to Threads' 50.
export const TOPIC_MAX_GRAPHEMES = 40;

// The post lexicon's limits for one entry of `tags`.
export const TAG_MAX_GRAPHEMES = 64;
export const TAG_MAX_BYTES = 640;

const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });

export function graphemeLength(text: string): number {
  let n = 0;
  for (const _ of graphemes.segment(text)) n += 1;
  return n;
}

// The first `max` graphemes of `text`.
export function firstGraphemes(text: string, max: number): string {
  let out = "";
  let n = 0;
  for (const { segment } of graphemes.segment(text)) {
    if (n === max) break;
    out += segment;
    n += 1;
  }
  return out;
}

// `text` in at most `max` graphemes and `maxBytes` bytes of UTF-8 (lexicons limit both),
// ending in "…" when something was cut.
export function truncateGraphemes(text: string, max: number, maxBytes = Infinity): string {
  if (graphemeLength(text) <= max && Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let keep = Math.min(max - 1, graphemeLength(text));
  let out = `${firstGraphemes(text, keep).trimEnd()}…`;
  while (keep > 0 && Buffer.byteLength(out, "utf8") > maxBytes) {
    keep -= 1;
    out = `${firstGraphemes(text, keep).trimEnd()}…`;
  }
  return out;
}

// Control characters (newlines, tabs) count as spaces; invisible format characters (zero-width
// spaces, direction overrides) go, except the zero-width joiner emoji sequences are made of.
const CONTROL = /\p{Cc}/gu;
const INVISIBLE = /(?!‍)\p{Cf}/gu;

// A topic as people should see it: NFKC, one space between words, no leading "#".
export function cleanTopic(input: string): string {
  return input
    .normalize("NFKC")
    .replace(CONTROL, " ")
    .replace(INVISIBLE, "")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^#+/u, "")
    .trim();
}

// Punctuation, separators and whitespace drop out of the key, so that spellings people would
// call the same topic match: "Women's Health" = #WomensHealth, "Industry 4.0" = #Industry40.
const NOT_IN_KEY = /[\p{P}\p{Z}\s]/gu;

// The key posts are grouped by: the cleaned topic in lower case, without punctuation and
// spaces. Lower-casing can leave a string that is no longer NFKC (Turkish İ), so normalize again.
export function topicKey(topic: string): string {
  return cleanTopic(topic).toLowerCase().normalize("NFKC").replace(NOT_IN_KEY, "");
}

export interface Topic {
  // As spelled, cleaned.
  display: string;
  key: string;
}

// The topic in a tags entry, or null when the entry is not a usable topic tag. Readers accept
// anything that fits in a tag; only writers keep to TOPIC_MAX_GRAPHEMES.
export function parseTopicTag(tag: unknown): Topic | null {
  if (typeof tag !== "string" || !tag.startsWith(TOPIC_TAG_PREFIX)) return null;
  if (Buffer.byteLength(tag, "utf8") > TAG_MAX_BYTES || graphemeLength(tag) > TAG_MAX_GRAPHEMES) return null;
  const display = cleanTopic(tag.slice(TOPIC_TAG_PREFIX.length));
  const key = topicKey(display);
  if (!display || !key) return null;
  return { display, key };
}

// The topic named by the first usable topic tag of a post's `tags`.
export function topicOfTags(tags: unknown): Topic | null {
  if (!Array.isArray(tags)) return null;
  for (const tag of tags) {
    const topic = parseTopicTag(tag);
    if (topic) return topic;
  }
  return null;
}

export class TopicError extends Error {
  readonly code: "EmptyTopic" | "TopicTooLong";
  constructor(code: "EmptyTopic" | "TopicTooLong", message: string) {
    super(message);
    this.code = code;
  }
}

// The tags entry for a topic someone typed. Throws a TopicError when it is empty or too long.
export function encodeTopicTag(input: string): string {
  const display = cleanTopic(input);
  if (!display || !topicKey(display)) throw new TopicError("EmptyTopic", "a topic needs at least one letter, digit or emoji");
  const tag = `${TOPIC_TAG_PREFIX}${display}`;
  if (graphemeLength(display) > TOPIC_MAX_GRAPHEMES || Buffer.byteLength(tag, "utf8") > TAG_MAX_BYTES) {
    throw new TopicError("TopicTooLong", `a topic has at most ${TOPIC_MAX_GRAPHEMES} characters`);
  }
  return tag;
}

// The tags entry for a known topic's spelling, shortened to what a tag holds (a spelling that
// came from a long hashtag may not fit).
export function topicTagFor(display: string): string {
  let keep = TOPIC_MAX_GRAPHEMES;
  let tag = `${TOPIC_TAG_PREFIX}${firstGraphemes(display, keep).trim()}`;
  while (keep > 1 && Buffer.byteLength(tag, "utf8") > TAG_MAX_BYTES) {
    keep -= 1;
    tag = `${TOPIC_TAG_PREFIX}${firstGraphemes(display, keep).trim()}`;
  }
  return tag;
}

// The record key of a topic's feed (app.bsky.feed.generator). Record keys allow only a few
// ASCII characters, so it is derived from the key rather than spelled from it; derived, not
// numbered, so that a rebuilt database maps published feeds to the same topics. 64 bits of
// SHA-256 keep collisions out of reach for millions of topics.
export function feedRkey(key: string): string {
  return `t-${createHash("sha256").update(key, "utf8").digest("hex").slice(0, 16)}`;
}

// Primary language subtags of a post's `langs` ("de-AT" → "de"), at most 3, no duplicates.
export function primaryLanguages(langs: unknown): string[] {
  if (!Array.isArray(langs)) return [];
  const out: string[] = [];
  for (const lang of langs) {
    if (typeof lang !== "string") continue;
    const primary = lang.split(/[-_]/)[0]?.toLowerCase() ?? "";
    if (/^[a-z]{2,3}$/.test(primary) && !out.includes(primary)) out.push(primary);
    if (out.length === 3) break;
  }
  return out;
}
