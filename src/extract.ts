// What a post contributes to the index: its topic (the topic tag) and its hashtags, each as an
// entry under the topic key it belongs to. Replies contribute nothing: topics are for posts
// that start a conversation, and replies would flood trends with one thread's chatter.
import {
  cleanTopic,
  graphemeLength,
  primaryLanguages,
  TAG_MAX_GRAPHEMES,
  topicKey,
  topicOfTags,
} from "./topic.ts";

export const SOURCE_TOPIC = 1;
export const SOURCE_HASHTAG = 2;
export type Source = typeof SOURCE_TOPIC | typeof SOURCE_HASHTAG;

// Posts stuffed with hashtags are mostly spam; only the first few count.
export const MAX_HASHTAGS = 5;

// Self-labels that mark adult or graphic content. Such posts stay in feeds (apps hide them by
// the viewer's settings) but never count towards trends or suggestions.
const ADULT_LABELS = new Set(["porn", "sexual", "nudity", "graphic-media", "gore"]);

const TAG_FEATURE = "app.bsky.richtext.facet#tag";

export interface Entry {
  key: string;
  // As written: the topic as the author spelled it, or the hashtag without "#".
  spelling: string;
  source: Source;
}

export interface PostEntries {
  entries: Entry[];
  langs: string[];
  labeled: boolean;
  // The record's createdAt, when it parses.
  createdAt: Date | null;
}

interface PostRecord {
  text?: unknown;
  reply?: unknown;
  tags?: unknown;
  facets?: unknown;
  langs?: unknown;
  labels?: unknown;
  createdAt?: unknown;
}

// The hashtags of a post, from its rich-text facets (every client writes them; the text itself
// is not scanned, so "#1" in a sentence is not mistaken for a tag nobody marked).
function hashtags(facets: unknown): string[] {
  if (!Array.isArray(facets)) return [];
  const out: string[] = [];
  for (const facet of facets as Array<{ features?: unknown }>) {
    if (!Array.isArray(facet?.features)) continue;
    for (const feature of facet.features as Array<{ $type?: unknown; tag?: unknown }>) {
      if (feature?.$type === TAG_FEATURE && typeof feature.tag === "string") out.push(feature.tag);
    }
  }
  return out;
}

function isLabeled(labels: unknown): boolean {
  const values = (labels as { values?: unknown } | undefined)?.values;
  if (!Array.isArray(values)) return false;
  return values.some((v) => ADULT_LABELS.has(String((v as { val?: unknown })?.val ?? "")));
}

// A post record's entries, or null when it has none (or is a reply, or not a post at all).
export function postEntries(record: unknown): PostEntries | null {
  if (!record || typeof record !== "object") return null;
  const post = record as PostRecord;
  if (post.reply !== undefined && post.reply !== null) return null;

  const entries: Entry[] = [];
  const seen = new Set<string>();
  const topic = topicOfTags(post.tags);
  if (topic) {
    entries.push({ key: topic.key, spelling: topic.display, source: SOURCE_TOPIC });
    seen.add(topic.key);
  }
  let counted = 0;
  for (const raw of hashtags(post.facets)) {
    if (counted === MAX_HASHTAGS) break;
    // Cashtags ($AAPL) reach us as tag facets too, but they name a stock, not a topic.
    if (raw.startsWith("$")) continue;
    if (graphemeLength(raw) > TAG_MAX_GRAPHEMES) continue;
    const spelling = cleanTopic(raw);
    const key = topicKey(spelling);
    if (!key) continue;
    counted += 1;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ key, spelling, source: SOURCE_HASHTAG });
  }
  if (!entries.length) return null;

  const at = typeof post.createdAt === "string" ? Date.parse(post.createdAt) : NaN;
  return {
    entries,
    langs: primaryLanguages(post.langs),
    labeled: isLabeled(post.labels),
    createdAt: Number.isFinite(at) ? new Date(at) : null,
  };
}
