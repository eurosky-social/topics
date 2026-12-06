// Trends per language: topics that many more people posted about in the last hour than in an
// ordinary hour of the past week. People are counted, not posts, so one account posting a
// hundred times is one person. Languages come from the posts' own `langs`; "all" covers every
// post, with or without a language.
import { withTransaction, type Pool } from "./db.ts";

export const ALL = "all";

export interface TrendOptions {
  windowMinutes: number;
  // How far back the "ordinary hour" is averaged.
  baselineDays: number;
  // No trends until the index holds this much history: without it every busy hashtag would
  // look new.
  minHistoryHours: number;
  // People needed in the window, across all languages and within one language.
  minAuthorsAll: number;
  minAuthorsLang: number;
  // Trends kept per language.
  perLanguage: number;
  // Posts dated more than this long ago (imports, backdated posts) never count.
  maxPostAgeHours: number;
}

export const DEFAULT_TREND_OPTIONS: TrendOptions = {
  windowMinutes: 60,
  baselineDays: 7,
  minHistoryHours: 24,
  minAuthorsAll: 10,
  minAuthorsLang: 5,
  perLanguage: 20,
  maxPostAgeHours: 24,
};

export interface Candidate {
  key: string;
  lang: string;
  authors: number;
  posts: number;
  // Authors an ordinary hour has.
  baseline: number;
}

export interface Scored extends Candidate {
  score: number;
  hot: boolean;
}

// How unusual this hour is: the excess over an ordinary hour in standard deviations of a
// Poisson count (+1 so that a topic nobody used before isn't infinitely surprising). A trend
// needs at least twice the people of an ordinary hour and a score of 3.
export function score(c: Candidate, minAuthors: number): Scored | null {
  if (c.authors < minAuthors) return null;
  const ratio = c.authors / (c.baseline + 1);
  const z = (c.authors - c.baseline) / Math.sqrt(c.baseline + 1);
  if (ratio < 2 || z < 3) return null;
  return { ...c, score: z, hot: z >= 10 };
}

interface RecentRow {
  key: string;
  lang: string;
  authors: number;
  posts: number;
  display_name: string;
  recent_dids: string[];
}

export interface TrendRunResult {
  languages: number;
  trends: number;
}

export async function computeTrends(
  pool: Pool,
  now = new Date(),
  options: Partial<TrendOptions> = {},
): Promise<TrendRunResult> {
  const o = { ...DEFAULT_TREND_OPTIONS, ...options };
  const windowStart = new Date(now.getTime() - o.windowMinutes * 60_000);

  const { rows: first } = await pool.query<{ min: Date | null }>("SELECT min(seen_at) AS min FROM topics.posts");
  const historyStart = first[0]?.min;
  // Hours of history before the window (none when everything is from within it).
  const historyHours = historyStart ? Math.max(0, (windowStart.getTime() - historyStart.getTime()) / 3_600_000) : 0;
  if (!historyStart || historyHours < o.minHistoryHours) return replaceTrends(pool, now, []);
  const baselineHours = Math.max(1, Math.min(o.baselineDays * 24, historyHours));
  const baselineStart = new Date(windowStart.getTime() - baselineHours * 3_600_000);

  const { rows: recent } = await pool.query<RecentRow>(
    `SELECT p.key, l.lang,
            count(DISTINCT p.did)::int AS authors, count(*)::int AS posts,
            coalesce(min(t.display_name), mode() WITHIN GROUP (ORDER BY p.spelling)) AS display_name,
            (array_agg(p.did ORDER BY p.seen_at DESC))[1:50] AS recent_dids
     FROM topics.posts p
     CROSS JOIN LATERAL unnest(p.langs || ARRAY[$5::text]) AS l(lang)
     LEFT JOIN topics.topics t ON t.key = p.key
     WHERE p.seen_at > $1 AND p.seen_at <= $2 AND p.created_at > $3 AND NOT p.labeled
       AND NOT EXISTS (SELECT 1 FROM topics.blocked_keys b WHERE b.key = p.key)
     GROUP BY p.key, l.lang
     HAVING count(DISTINCT p.did) >= $4`,
    [
      windowStart.toISOString(),
      now.toISOString(),
      new Date(now.getTime() - o.maxPostAgeHours * 3_600_000).toISOString(),
      Math.min(o.minAuthorsAll, o.minAuthorsLang),
      ALL,
    ],
  );
  if (!recent.length) return replaceTrends(pool, now, []);

  const keys = [...new Set(recent.map((r) => r.key))];
  const { rows: usual } = await pool.query<{ key: string; lang: string; author_hours: number }>(
    `SELECT key, lang, sum(authors)::float8 AS author_hours
     FROM (
       SELECT p.key, l.lang, date_trunc('hour', p.seen_at) AS hour, count(DISTINCT p.did) AS authors
       FROM topics.posts p
       CROSS JOIN LATERAL unnest(p.langs || ARRAY[$4::text]) AS l(lang)
       WHERE p.key = ANY($1::text[]) AND p.seen_at > $2 AND p.seen_at <= $3 AND NOT p.labeled
       GROUP BY 1, 2, 3
     ) hours
     GROUP BY key, lang`,
    [keys, baselineStart.toISOString(), windowStart.toISOString(), ALL],
  );
  const baseline = new Map(usual.map((u) => [`${u.lang} ${u.key}`, u.author_hours / baselineHours]));

  const byLang = new Map<string, Array<Scored & { display: string; dids: string[] }>>();
  for (const r of recent) {
    const minAuthors = r.lang === ALL ? o.minAuthorsAll : o.minAuthorsLang;
    const s = score({ key: r.key, lang: r.lang, authors: r.authors, posts: r.posts, baseline: baseline.get(`${r.lang} ${r.key}`) ?? 0 }, minAuthors);
    if (!s) continue;
    const list = byLang.get(r.lang) ?? [];
    list.push({ ...s, display: r.display_name, dids: [...new Set(r.recent_dids)].slice(0, 5) });
    byLang.set(r.lang, list);
  }
  const ranked = [...byLang.values()].flatMap((list) =>
    list
      .sort((a, b) => b.score - a.score || b.authors - a.authors || a.key.localeCompare(b.key))
      .slice(0, o.perLanguage)
      .map((t, i) => ({ ...t, rank: i + 1 })),
  );
  return replaceTrends(pool, now, ranked);
}

async function replaceTrends(
  pool: Pool,
  now: Date,
  ranked: Array<Scored & { display: string; dids: string[]; rank: number }>,
): Promise<TrendRunResult> {
  return withTransaction(pool, async (client) => {
    // A trend keeps the time it started while it keeps trending (gaps under two hours).
    if (ranked.length) {
      await client.query(
        `INSERT INTO topics.trend_state (lang, key, started_at, last_seen_at)
         SELECT lang, key, $3, $3 FROM unnest($1::text[], $2::text[]) AS u(lang, key)
         ON CONFLICT (lang, key) DO UPDATE
         SET started_at = CASE WHEN topics.trend_state.last_seen_at < $3::timestamptz - interval '2 hours'
                               THEN excluded.started_at ELSE topics.trend_state.started_at END,
             last_seen_at = excluded.last_seen_at`,
        [ranked.map((t) => t.lang), ranked.map((t) => t.key), now.toISOString()],
      );
    }
    await client.query("DELETE FROM topics.trend_state WHERE last_seen_at < $1::timestamptz - interval '1 day'", [
      now.toISOString(),
    ]);
    await client.query("DELETE FROM topics.trends");
    if (ranked.length) {
      await client.query(
        `INSERT INTO topics.trends (lang, rank, key, display_name, authors_1h, posts_1h, baseline, score, status,
                                    started_at, sample_dids, computed_at)
         SELECT r.lang, r.rank, r.key, r.display_name, r.authors, r.posts, r.baseline, r.score, r.status,
                s.started_at, r.dids, $2
         FROM jsonb_to_recordset($1::jsonb) AS r(lang text, rank smallint, key text, display_name text, authors int,
              posts int, baseline real, score real, status text, dids text[])
         JOIN topics.trend_state s ON s.lang = r.lang AND s.key = r.key`,
        [
          JSON.stringify(
            ranked.map((t) => ({
              lang: t.lang,
              rank: t.rank,
              key: t.key,
              display_name: t.display,
              authors: t.authors,
              posts: t.posts,
              baseline: t.baseline,
              score: t.score,
              status: t.hot ? "hot" : null,
              dids: t.dids,
            })),
          ),
          now.toISOString(),
        ],
      );
    }
    return { languages: new Set(ranked.map((t) => t.lang)).size, trends: ranked.length };
  });
}

export interface TrendRow {
  lang: string;
  key: string;
  display_name: string;
  authors_1h: number;
  posts_1h: number;
  status: string | null;
  started_at: Date;
  sample_dids: string[];
  feed_rkey: string | null;
  feed_published_at: Date | null;
}

// The trends of the first of `langs` that has any, else those across all languages.
export async function readTrends(pool: Pool, langs: string[], limit: number): Promise<{ lang: string; trends: TrendRow[] }> {
  const wanted = [...langs.filter((l) => l !== ALL), ALL];
  const { rows } = await pool.query<TrendRow>(
    `SELECT tr.lang, tr.key, tr.display_name, tr.authors_1h, tr.posts_1h, tr.status, tr.started_at, tr.sample_dids,
            t.feed_rkey, t.feed_published_at
     FROM topics.trends tr
     LEFT JOIN topics.topics t ON t.key = tr.key
     WHERE tr.lang = (SELECT lang FROM topics.trends WHERE lang = ANY($1::text[])
                      ORDER BY array_position($1::text[], lang) LIMIT 1)
     ORDER BY tr.rank
     LIMIT $2`,
    [wanted, limit],
  );
  return { lang: rows[0]?.lang ?? ALL, trends: rows };
}

// Primary language subtags of an Accept-Language header, most wanted first: "fr-CH, fr;q=0.9,
// en;q=0.8, *;q=0.5" → ["fr", "en"].
export function acceptLanguages(header: string | string[] | undefined): string[] {
  const value = Array.isArray(header) ? header.join(",") : header;
  if (!value) return [];
  const parsed: Array<{ lang: string; q: number; i: number }> = [];
  value.split(",").forEach((part, i) => {
    const [tag, ...params] = part.trim().split(";");
    const lang = tag?.trim().split("-")[0]?.toLowerCase() ?? "";
    if (!/^[a-z]{2,3}$/.test(lang)) return;
    const qParam = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    const q = qParam ? Number(qParam.slice(2)) : 1;
    if (!Number.isFinite(q) || q <= 0) return;
    parsed.push({ lang, q, i });
  });
  parsed.sort((a, b) => b.q - a.q || a.i - b.i);
  return [...new Set(parsed.map((p) => p.lang))];
}
