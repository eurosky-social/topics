// Keeps the index to its size: hashtag posts go after the retention period (posts that chose a
// topic stay), and so do keys nothing refers to any more. Old posts go in small batches so that
// the listener's writes never wait long for them.
import type { Pool } from "./db.ts";

const BATCH = 5_000;

export interface PruneResult {
  posts: number;
  topics: number;
}

async function inBatches(pool: Pool, sql: string, params: unknown[]): Promise<number> {
  let total = 0;
  for (;;) {
    const n = (await pool.query(sql, params)).rowCount ?? 0;
    total += n;
    if (n < BATCH) return total;
  }
}

export async function prune(pool: Pool, retentionDays: number, now = new Date()): Promise<PruneResult> {
  const cutoff = new Date(now.getTime() - retentionDays * 86_400_000).toISOString();
  const posts = await inBatches(
    pool,
    `DELETE FROM topics.posts WHERE ctid = ANY(ARRAY(
       SELECT ctid FROM topics.posts WHERE source = 2 AND seen_at < $1 LIMIT ${BATCH}))`,
    [cutoff],
  );
  // A key with no posts left and no published feed: if it comes back, it starts afresh. One
  // statement: batches would rescan the keys that stay once per batch. It touches only idle
  // keys, so the listener's writes to active ones never wait for it.
  const topics =
    (
      await pool.query(
        `DELETE FROM topics.topics t
         WHERE t.feed_published_at IS NULL AND t.first_seen_at < $1
           AND NOT EXISTS (SELECT 1 FROM topics.posts p WHERE p.key = t.key)`,
        [cutoff],
      )
    ).rowCount ?? 0;
  return { posts, topics };
}
