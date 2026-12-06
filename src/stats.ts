// The hourly refresh of every topic's counts, its spelling to show, and whether the type-ahead
// offers it. Self-labelled adult posts don't count.
import type { Pool } from "./db.ts";

// A hashtag nobody chose as a topic is offered once this many people used it in a week.
export const SUGGEST_MIN_AUTHORS = 3;

export async function refreshStats(pool: Pool, now = new Date()): Promise<number> {
  const result = await pool.query(
    `WITH week AS (
       SELECT key, count(*)::int AS posts_7d, count(DISTINCT did)::int AS authors_7d, max(sort_at) AS last_post_at
       FROM topics.posts
       WHERE seen_at > $1::timestamptz - interval '7 days' AND NOT labeled
       GROUP BY key
     ), chosen AS (
       SELECT key, count(*)::int AS topic_posts, count(DISTINCT did)::int AS topic_authors, max(sort_at) AS last_post_at
       FROM topics.posts
       WHERE source = 1 AND NOT labeled
       GROUP BY key
     ), spelled AS (
       -- The spelling to show: a chosen one before a hashtag's (topics carry their spaces),
       -- then the one most people used, then the latest.
       SELECT DISTINCT ON (key) key, spelling
       FROM (
         SELECT key, spelling, bool_or(source = 1) AS chosen, count(DISTINCT did) AS authors, max(sort_at) AS latest
         FROM topics.posts
         WHERE (source = 1 OR seen_at > $1::timestamptz - interval '7 days') AND NOT labeled
         GROUP BY key, spelling
       ) s
       ORDER BY key, chosen DESC, authors DESC, latest DESC
     ), fresh AS (
       SELECT t.key,
              coalesce(w.posts_7d, 0) AS posts_7d, coalesce(w.authors_7d, 0) AS authors_7d,
              coalesce(c.topic_posts, 0) AS topic_posts, coalesce(c.topic_authors, 0) AS topic_authors,
              greatest(w.last_post_at, c.last_post_at) AS last_post_at, s.spelling
       FROM topics.topics t
       LEFT JOIN week w USING (key)
       LEFT JOIN chosen c USING (key)
       LEFT JOIN spelled s USING (key)
       -- Keys with something to count, or counts to clear.
       WHERE w.key IS NOT NULL OR c.key IS NOT NULL OR t.posts_7d > 0 OR t.topic_posts > 0 OR t.suggestable
     )
     UPDATE topics.topics t
     SET posts_7d = f.posts_7d,
         authors_7d = f.authors_7d,
         topic_posts = f.topic_posts,
         topic_authors = f.topic_authors,
         last_post_at = coalesce(f.last_post_at, t.last_post_at),
         display_name = coalesce(f.spelling, t.display_name),
         suggestable = (f.topic_posts > 0 OR f.authors_7d >= $2)
     FROM fresh f
     WHERE t.key = f.key`,
    [now.toISOString(), SUGGEST_MIN_AUTHORS],
  );
  return result.rowCount ?? 0;
}
