// Writes what the listener saw: posts in, edited posts replaced, deleted posts and deleted
// accounts out. Everything is keyed by the post's URI, so a batch that arrives twice (a
// reconnect replays from the saved position) is recorded once.
import { withTransaction, type Pool } from "./db.ts";
import { SOURCE_TOPIC, type PostEntries } from "./extract.ts";
import { feedRkey } from "./topic.ts";

export type Op =
  // A post as created or edited; `post` is null when it has nothing to index (any more).
  | { kind: "create" | "update"; uri: string; did: string; post: PostEntries | null; seenAt: Date }
  | { kind: "delete"; uri: string }
  // The account is gone: its posts go too.
  | { kind: "deleteAccount"; did: string };

export interface WriteTotals {
  inserted: number;
  removed: number;
}

interface Row {
  key: string;
  uri: string;
  did: string;
  source: number;
  spelling: string;
  langs: string[];
  labeled: boolean;
  created_at: string | null;
  sort_at: string;
  seen_at: string;
}

export function rowsOf(op: Extract<Op, { kind: "create" | "update" }>): Row[] {
  if (!op.post) return [];
  const { entries, langs, labeled, createdAt } = op.post;
  // A post dated in the future sorts as if it was made when it was first seen.
  const sortAt = createdAt && createdAt < op.seenAt ? createdAt : op.seenAt;
  return entries.map((e) => ({
    key: e.key,
    uri: op.uri,
    did: op.did,
    source: e.source,
    spelling: e.spelling,
    langs,
    labeled,
    created_at: createdAt ? createdAt.toISOString() : null,
    sort_at: sortAt.toISOString(),
    seen_at: op.seenAt.toISOString(),
  }));
}

export async function writeOps(pool: Pool, ops: Op[]): Promise<WriteTotals> {
  // The last word on each post wins: created and deleted in one batch is deleted.
  const latest = new Map<string, Exclude<Op, { kind: "deleteAccount" }>>();
  const goneAccounts = new Set<string>();
  for (const op of ops) {
    if (op.kind === "deleteAccount") goneAccounts.add(op.did);
    else latest.set(op.uri, op);
  }
  const replaced: string[] = [];
  const rows: Row[] = [];
  for (const op of latest.values()) {
    if (op.kind !== "create") replaced.push(op.uri);
    if (op.kind !== "delete") rows.push(...rowsOf(op));
  }
  if (!replaced.length && !rows.length && !goneAccounts.size) return { inserted: 0, removed: 0 };

  return withTransaction(pool, async (client) => {
    let removed = 0;
    let inserted = 0;
    if (replaced.length) {
      removed += (await client.query("DELETE FROM topics.posts WHERE uri = ANY($1::text[])", [replaced])).rowCount ?? 0;
    }
    if (rows.length) {
      const keys = [...new Set(rows.map((r) => r.key))].sort();
      await client.query(
        `INSERT INTO topics.topics (key, feed_rkey)
         SELECT * FROM unnest($1::text[], $2::text[]) ON CONFLICT (key) DO NOTHING`,
        [keys, keys.map(feedRkey)],
      );
      inserted += (
        await client.query(
          `INSERT INTO topics.posts (key, uri, did, source, spelling, langs, labeled, created_at, sort_at, seen_at)
           SELECT key, uri, did, source, spelling, langs, labeled, created_at, sort_at, seen_at
           FROM jsonb_to_recordset($1::jsonb) AS r(key text, uri text, did text, source smallint, spelling text,
             langs text[], labeled boolean, created_at timestamptz, sort_at timestamptz, seen_at timestamptz)
           ON CONFLICT (key, uri) DO NOTHING`,
          [JSON.stringify(rows)],
        )
      ).rowCount ?? 0;
      // Someone chose these topics: offer them in the type-ahead now rather than after the next
      // hourly refresh, under the spelling just used if they have none yet.
      const chosen = rows.filter((r) => r.source === SOURCE_TOPIC && !r.labeled);
      if (chosen.length) {
        await client.query(
          `UPDATE topics.topics t
           SET suggestable = true,
               display_name = coalesce(t.display_name, c.spelling),
               last_post_at = greatest(t.last_post_at, c.sort_at)
           FROM jsonb_to_recordset($1::jsonb) AS c(key text, spelling text, sort_at timestamptz)
           WHERE t.key = c.key`,
          [JSON.stringify(chosen.map(({ key, spelling, sort_at }) => ({ key, spelling, sort_at })))],
        );
      }
    }
    if (goneAccounts.size) {
      removed += (
        await client.query("DELETE FROM topics.posts WHERE did = ANY($1::text[])", [[...goneAccounts]])
      ).rowCount ?? 0;
    }
    return { inserted, removed };
  });
}
