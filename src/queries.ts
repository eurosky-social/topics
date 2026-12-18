// What the API reads: topics for the type-ahead, one topic, and a topic's posts newest first.
import type { Pool } from "./db.ts";
import { topicKey, topicTagFor } from "./topic.ts";

// social.eurosky.topic.defs#topicView
export interface TopicView {
  // The key: what the API takes back to name this topic.
  topic: string;
  displayName: string;
  // The tags entry a post writes to choose this topic.
  tag: string;
  // Posts and their authors in the last 7 days (topic and hashtag posts).
  postCount: number;
  authorCount: number;
  // Posts that chose this topic, all time.
  topicPostCount: number;
  // The topic's feed, once published.
  feed?: string;
}

interface TopicRow {
  key: string;
  display_name: string | null;
  feed_rkey: string;
  posts_7d: number;
  authors_7d: number;
  topic_posts: number;
  feed_published_at: Date | null;
}

const TOPIC_COLUMNS = "t.key, t.display_name, t.feed_rkey, t.posts_7d, t.authors_7d, t.topic_posts, t.feed_published_at";

export function feedUri(publisherDid: string, rkey: string): string {
  return `at://${publisherDid}/app.bsky.feed.generator/${rkey}`;
}

function view(row: TopicRow, displayName: string, publisherDid: string | undefined): TopicView {
  const out: TopicView = {
    topic: row.key,
    displayName,
    tag: topicTagFor(displayName),
    postCount: row.posts_7d,
    authorCount: row.authors_7d,
    topicPostCount: row.topic_posts,
  };
  if (row.feed_published_at && publisherDid) out.feed = feedUri(publisherDid, row.feed_rkey);
  return out;
}

// Type-ahead: suggestable topics whose key starts with what was typed (in key form, so
// "photo of" finds "Photo of the Day" and "#PhotoOf" too). Chosen topics weigh double:
// people picked them on purpose.
export async function searchTopics(pool: Pool, q: string, limit: number, publisherDid?: string): Promise<TopicView[]> {
  const prefix = topicKey(q);
  if (!prefix) return [];
  // Keys hold no punctuation, so none of LIKE's special characters (% _ \) can occur in them.
  const { rows } = await pool.query<TopicRow & { display_name: string }>(
    `SELECT ${TOPIC_COLUMNS}
     FROM topics.topics t
     WHERE t.suggestable AND t.key LIKE $1 || '%' AND t.display_name IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM topics.blocked_keys b WHERE b.key = t.key)
     ORDER BY (t.key = $1) DESC, t.authors_7d + 2 * t.topic_authors DESC, t.topic_posts DESC, t.key
     LIMIT $2`,
    [prefix, limit],
  );
  return rows.map((r) => view(r, r.display_name, publisherDid));
}

// One topic, named by any spelling ("Photo of the Day", "photooftheday", "#PhotoOfTheDay"), or
// null when nobody has used it (or it is blocked).
export async function getTopic(pool: Pool, spelling: string, publisherDid?: string): Promise<TopicView | null> {
  const key = topicKey(spelling);
  if (!key) return null;
  const { rows } = await pool.query<TopicRow>(
    `SELECT ${TOPIC_COLUMNS} FROM topics.topics t
     WHERE t.key = $1 AND NOT EXISTS (SELECT 1 FROM topics.blocked_keys b WHERE b.key = t.key)`,
    [key],
  );
  const row = rows[0];
  if (!row) return null;
  let displayName = row.display_name;
  if (!displayName) {
    // Not refreshed yet: the latest chosen spelling, else the latest hashtag's.
    const latest = await pool.query<{ spelling: string }>(
      "SELECT spelling FROM topics.posts WHERE key = $1 ORDER BY source, sort_at DESC LIMIT 1",
      [key],
    );
    displayName = latest.rows[0]?.spelling ?? spelling.replace(/^#+/u, "").trim();
  }
  return view(row, displayName, publisherDid);
}

// The key of the topic a feed record belongs to, by its record key; null for unknown or
// blocked topics.
export async function keyOfFeed(pool: Pool, rkey: string): Promise<string | null> {
  const { rows } = await pool.query<{ key: string }>(
    `SELECT t.key FROM topics.topics t
     WHERE t.feed_rkey = $1 AND NOT EXISTS (SELECT 1 FROM topics.blocked_keys b WHERE b.key = t.key)`,
    [rkey],
  );
  return rows[0]?.key ?? null;
}

// Published feeds, most chosen first (describeFeedGenerator lists them).
export async function publishedFeeds(pool: Pool, limit = 1000): Promise<string[]> {
  const { rows } = await pool.query<{ feed_rkey: string }>(
    `SELECT feed_rkey FROM topics.topics WHERE feed_published_at IS NOT NULL
     ORDER BY topic_posts DESC, feed_published_at LIMIT $1`,
    [limit],
  );
  return rows.map((r) => r.feed_rkey);
}

export class CursorError extends Error {}

// A page's cursor: the last post's sort time (ms) and its URI, which breaks ties.
export function encodeCursor(sortAtMs: number, uri: string): string {
  return `${sortAtMs}.${Buffer.from(uri, "utf8").toString("base64url")}`;
}

export function decodeCursor(cursor: string): { sortAt: Date; uri: string } {
  const m = /^(\d{1,15})\.([A-Za-z0-9_-]{1,2800})$/.exec(cursor);
  const uri = m ? Buffer.from(m[2]!, "base64url").toString("utf8") : "";
  if (!m || !uri.startsWith("at://")) throw new CursorError("malformed cursor");
  return { sortAt: new Date(Number(m[1])), uri };
}

export interface Skeleton {
  feed: Array<{ post: string }>;
  cursor?: string;
}

// A topic's posts, newest first: those that chose it and those whose hashtag has its key.
// None for a blocked key.
export async function topicPosts(pool: Pool, key: string, limit: number, cursor?: string): Promise<Skeleton> {
  const after = cursor ? decodeCursor(cursor) : undefined;
  const notBlocked = "NOT EXISTS (SELECT 1 FROM topics.blocked_keys b WHERE b.key = $1)";
  const { rows } = await pool.query<{ uri: string; ms: string }>(
    after
      ? `SELECT uri, (extract(epoch FROM sort_at) * 1000)::bigint AS ms FROM topics.posts
         WHERE key = $1 AND (sort_at, uri) < ($3::timestamptz, $4::text) AND ${notBlocked}
         ORDER BY sort_at DESC, uri DESC LIMIT $2`
      : `SELECT uri, (extract(epoch FROM sort_at) * 1000)::bigint AS ms FROM topics.posts
         WHERE key = $1 AND ${notBlocked} ORDER BY sort_at DESC, uri DESC LIMIT $2`,
    after ? [key, limit + 1, after.sortAt.toISOString(), after.uri] : [key, limit + 1],
  );
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const out: Skeleton = { feed: page.map((r) => ({ post: r.uri })) };
  // Bluesky's AppView rejects "cursor": null, so a last page has no cursor at all.
  if (rows.length > limit && last) out.cursor = encodeCursor(Number(last.ms), last.uri);
  return out;
}

// social.eurosky.topic.defs#dayCount
export interface DayCount {
  // A UTC day, YYYY-MM-DD.
  day: string;
  // Posts that chose a topic that day, and the people who wrote them.
  posts: number;
  authors: number;
  // Topics chosen for the first time that day.
  newTopics: number;
}

const DAY_MS = 86_400_000;

// The last `days` days up to today (UTC), oldest first, each day listed even when nothing was
// posted. A post counts on the day it was made, but never later than when it was first seen
// (sort_at). Only posts that chose a topic count; hashtag posts don't, and are kept 30 days only.
export async function dailyCounts(pool: Pool, days: number, now: Date = new Date()): Promise<DayCount[]> {
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + DAY_MS;
  const start = end - days * DAY_MS;
  const { rows } = await pool.query<{ day: string; posts: number; authors: number; new_topics: number }>(
    `SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
            coalesce(c.posts, 0) AS posts, coalesce(c.authors, 0) AS authors, coalesce(f.new_topics, 0) AS new_topics
     FROM generate_series(($1::timestamptz AT TIME ZONE 'UTC')::date,
                          ($2::timestamptz AT TIME ZONE 'UTC')::date - 1, interval '1 day') AS d(day)
     LEFT JOIN (
       SELECT (sort_at AT TIME ZONE 'UTC')::date AS day,
              count(DISTINCT uri)::int AS posts, count(DISTINCT did)::int AS authors
       FROM topics.posts p
       WHERE source = 1 AND sort_at >= $1 AND sort_at < $2
         AND NOT EXISTS (SELECT 1 FROM topics.blocked_keys b WHERE b.key = p.key)
       GROUP BY 1
     ) c ON c.day = d.day::date
     LEFT JOIN (
       SELECT (first_at AT TIME ZONE 'UTC')::date AS day, count(*)::int AS new_topics
       FROM (SELECT key, min(sort_at) AS first_at FROM topics.posts p
             WHERE source = 1 AND NOT EXISTS (SELECT 1 FROM topics.blocked_keys b WHERE b.key = p.key)
             GROUP BY key) k
       WHERE first_at >= $1 AND first_at < $2
       GROUP BY 1
     ) f ON f.day = d.day::date
     ORDER BY d.day`,
    [new Date(start).toISOString(), new Date(end).toISOString()],
  );
  return rows.map((r) => ({ day: r.day, posts: r.posts, authors: r.authors, newTopics: r.new_topics }));
}
