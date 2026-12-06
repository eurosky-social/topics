// Publishing topic feeds: an app.bsky.feed.generator record in the publisher account's repo
// for each topic that qualifies, so that any Bluesky app can show, save and pin it. A topic
// qualifies once someone chose it as a topic and it has enough posts by enough people (hashtag
// posts with its key count too). Records go out a few per run: the publisher's PDS allows a
// few hundred writes an hour, and a flood of feeds at once would bury the account's profile.
import type { FeedRules, PublisherConfig } from "./config.ts";
import type { Pool } from "./db.ts";
import { truncateGraphemes } from "./topic.ts";

// The record lexicon's limits for displayName: graphemes, and bytes of UTF-8.
const DISPLAY_NAME_MAX = 24;
const DISPLAY_NAME_MAX_BYTES = 240;

export interface Candidate {
  key: string;
  display_name: string;
  feed_rkey: string;
}

export async function feedCandidates(pool: Pool, rules: FeedRules, limit: number): Promise<Candidate[]> {
  const { rows } = await pool.query<Candidate>(
    `SELECT t.key, t.display_name, t.feed_rkey
     FROM topics.topics t
     WHERE t.feed_published_at IS NULL AND t.topic_posts > 0 AND t.display_name IS NOT NULL
       AND greatest(t.topic_posts, t.posts_7d) >= $1 AND greatest(t.topic_authors, t.authors_7d) >= $2
       AND NOT EXISTS (SELECT 1 FROM topics.blocked_keys b WHERE b.key = t.key)
     ORDER BY t.topic_authors DESC, t.authors_7d DESC, t.key
     LIMIT $3`,
    [rules.minPosts, rules.minAuthors, limit],
  );
  return rows;
}

export function feedRecord(display: string, serviceDid: string, createdAt: Date, avatar?: unknown): Record<string, unknown> {
  const record: Record<string, unknown> = {
    $type: "app.bsky.feed.generator",
    did: serviceDid,
    displayName: truncateGraphemes(display, DISPLAY_NAME_MAX, DISPLAY_NAME_MAX_BYTES),
    description: `Posts on the topic “${display}”: posts that chose it, and posts with its hashtag. A topic feed by Eurosky.`,
    createdAt: createdAt.toISOString(),
  };
  if (avatar) record.avatar = avatar;
  return record;
}

export class PdsError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function xrpc(
  fetchFn: typeof fetch,
  pds: string,
  method: string,
  init: { body?: unknown; token?: string; query?: Record<string, string> } = {},
): Promise<Record<string, unknown>> {
  const url = new URL(`/xrpc/${method}`, pds);
  for (const [k, v] of Object.entries(init.query ?? {})) url.searchParams.set(k, v);
  const headers: Record<string, string> = {};
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetchFn(url, {
    method: init.body === undefined ? "GET" : "POST",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (!response.ok) throw new PdsError(response.status, `${method}: ${response.status} ${text.slice(0, 300)}`);
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

export interface PublishOptions {
  publisher: PublisherConfig;
  publisherDid: string;
  serviceDid: string;
  rules: FeedRules;
  fetch?: typeof fetch;
  now?: () => Date;
  log?: (message: string) => void;
}

// Publishes up to rules.perRun feed records; returns how many went out. Stops at the PDS's
// first refusal for too many requests, and leaves the rest for the next run.
export async function publishFeeds(pool: Pool, o: PublishOptions): Promise<number> {
  const candidates = await feedCandidates(pool, o.rules, o.rules.perRun);
  if (!candidates.length) return 0;
  const fetchFn = o.fetch ?? fetch;
  const log = o.log ?? (() => {});
  const now = o.now ?? (() => new Date());
  const { pds } = o.publisher;

  const session = await xrpc(fetchFn, pds, "com.atproto.server.createSession", {
    body: { identifier: o.publisher.identifier, password: o.publisher.password },
  });
  const token = String(session.accessJwt ?? "");
  if (session.did !== o.publisherDid) {
    throw new Error(`the publisher login is ${String(session.did)}, not PUBLISHER_DID ${o.publisherDid}`);
  }
  // The feeds wear the publisher's own avatar: its blob is already in the repo.
  let avatar: unknown;
  try {
    const profile = await xrpc(fetchFn, pds, "com.atproto.repo.getRecord", {
      query: { repo: o.publisherDid, collection: "app.bsky.actor.profile", rkey: "self" },
    });
    avatar = (profile.value as { avatar?: unknown } | undefined)?.avatar;
  } catch {
    avatar = undefined;
  }

  let published = 0;
  for (const c of candidates) {
    const record = feedRecord(c.display_name, o.serviceDid, now(), avatar);
    try {
      const out = await xrpc(fetchFn, pds, "com.atproto.repo.putRecord", {
        token,
        body: { repo: o.publisherDid, collection: "app.bsky.feed.generator", rkey: c.feed_rkey, record },
      });
      await pool.query(
        `UPDATE topics.topics SET feed_published_at = $2, feed_cid = $3, feed_display_name = $4 WHERE key = $1`,
        [c.key, now().toISOString(), typeof out.cid === "string" ? out.cid : null, record.displayName],
      );
      published += 1;
      log(`published the feed of "${c.display_name}" as ${c.feed_rkey}`);
    } catch (error) {
      if (error instanceof PdsError && error.status === 429) {
        log("the PDS asks to slow down; the rest waits for the next run");
        break;
      }
      log(`publishing "${c.display_name}" failed: ${(error as Error).message}`);
    }
  }
  return published;
}
