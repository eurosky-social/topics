// Builders for post records and Jetstream messages.
import type { Pool } from "../../src/db.ts";
import { postEntries } from "../../src/extract.ts";
import { writeOps, type Op } from "../../src/store.ts";

export interface PostSpec {
  text?: string;
  hashtags?: string[];
  tags?: string[];
  langs?: string[];
  reply?: boolean;
  labels?: string[];
  createdAt?: string;
}

export function postRecord(spec: PostSpec = {}): Record<string, unknown> {
  const hashtags = spec.hashtags ?? [];
  const text = spec.text ?? ["a post", ...hashtags.map((h) => `#${h}`)].join(" ");
  const facets = hashtags.map((tag) => {
    const at = Buffer.from(text.slice(0, text.indexOf(`#${tag}`)), "utf8").length;
    return {
      index: { byteStart: at, byteEnd: at + Buffer.byteLength(`#${tag}`, "utf8") },
      features: [{ $type: "app.bsky.richtext.facet#tag", tag }],
    };
  });
  const record: Record<string, unknown> = {
    $type: "app.bsky.feed.post",
    text,
    createdAt: spec.createdAt ?? "2026-12-07T10:00:00.000Z",
  };
  if (facets.length) record.facets = facets;
  if (spec.tags) record.tags = spec.tags;
  if (spec.langs) record.langs = spec.langs;
  if (spec.reply) {
    const parent = { uri: "at://did:plc:parent/app.bsky.feed.post/3kparent", cid: "bafyreib2rxk3rh6kzwq" };
    record.reply = { root: parent, parent };
  }
  if (spec.labels) record.labels = { $type: "com.atproto.label.defs#selfLabels", values: spec.labels.map((val) => ({ val })) };
  return record;
}

export function commit(
  did: string,
  rkey: string,
  operation: "create" | "update" | "delete",
  record?: Record<string, unknown>,
  timeUs = Date.parse("2026-12-07T10:00:00.000Z") * 1000,
): Record<string, unknown> {
  return {
    did,
    time_us: timeUs,
    kind: "commit",
    commit: { rev: "3kabc", operation, collection: "app.bsky.feed.post", rkey, ...(record ? { record, cid: "bafyrei" } : {}) },
  };
}

let n = 0;

// Records one post directly (no Jetstream), seen at `seenAt`; returns its URI.
export async function addPost(pool: Pool, did: string, spec: PostSpec, seenAt: Date): Promise<string> {
  n += 1;
  const uri = `at://${did}/app.bsky.feed.post/3k${String(n).padStart(11, "0")}`;
  const post = postEntries(postRecord({ createdAt: seenAt.toISOString(), ...spec }));
  if (!post) throw new Error("this post has nothing to index");
  const op: Op = { kind: "create", uri, did, post, seenAt };
  await writeOps(pool, [op]);
  return uri;
}

export const did = (i: number) => `did:plc:author${String(i).padStart(4, "0")}`;
