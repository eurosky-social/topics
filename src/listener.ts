// The listener: every post on the network, from Jetstream, into the topic index (src/store.ts).
// A post that chose a topic, or uses hashtags, is recorded under each key; an edited post is
// recorded again; a deleted post or account is removed. It runs as its own process
// (`npm run listen`) and keeps its position in the stream in meta.listener_cursors, so a
// restart, or an outage shorter than Jetstream's replay window, loses nothing.
import { loadConfig } from "./config.ts";
import { createPool, type Pool } from "./db.ts";
import { postEntries } from "./extract.ts";
import { writeOps, type Op } from "./store.ts";

export const POST_COLLECTION = "app.bsky.feed.post";

const DID = /^did:[a-z]+:[A-Za-z0-9._:%-]{1,2000}$/;
const RKEY = /^[A-Za-z0-9._:~-]{1,512}$/;

interface JetstreamEvent {
  did?: unknown;
  time_us?: unknown;
  kind?: unknown;
  commit?: { operation?: unknown; collection?: unknown; rkey?: unknown; record?: unknown };
  account?: { active?: unknown; status?: unknown };
}

// One Jetstream message as an operation on the index, or null for anything that doesn't
// change it (other collections, identity events, posts without topic or hashtags).
export function toOp(event: JetstreamEvent): Op | null {
  const { did } = event;
  if (typeof did !== "string" || !DID.test(did)) return null;
  if (event.kind === "account") {
    // Only a deleted account takes its posts out; a deactivated or suspended one may come
    // back, and the AppView already hides its posts meanwhile.
    return event.account?.active === false && event.account.status === "deleted" ? { kind: "deleteAccount", did } : null;
  }
  if (event.kind !== "commit" || !event.commit || event.commit.collection !== POST_COLLECTION) return null;
  const { rkey, operation } = event.commit;
  if (typeof rkey !== "string" || !RKEY.test(rkey)) return null;
  const uri = `at://${did}/${POST_COLLECTION}/${rkey}`;
  const seenAt = typeof event.time_us === "number" && event.time_us > 0 ? new Date(Math.floor(event.time_us / 1000)) : new Date();
  switch (operation) {
    case "delete":
      return { kind: "delete", uri };
    case "create": {
      const post = postEntries(event.commit.record);
      return post ? { kind: "create", uri, did, post, seenAt } : null;
    }
    case "update":
      // An edit replaces what the post was recorded under, even when nothing is left.
      return { kind: "update", uri, did, post: postEntries(event.commit.record), seenAt };
    default:
      return null;
  }
}

export async function readCursor(pool: Pool, collection = POST_COLLECTION): Promise<number | undefined> {
  const { rows } = await pool.query<{ time_us: string }>("SELECT time_us FROM meta.listener_cursors WHERE collection = $1", [
    collection,
  ]);
  return rows[0] ? Number(rows[0].time_us) : undefined;
}

async function saveCursor(pool: Pool, timeUs: number, collection = POST_COLLECTION): Promise<void> {
  await pool.query(
    `INSERT INTO meta.listener_cursors (collection, time_us) VALUES ($1, $2)
     ON CONFLICT (collection) DO UPDATE SET time_us = GREATEST(meta.listener_cursors.time_us, excluded.time_us), updated_at = now()`,
    [collection, timeUs],
  );
}

export interface SinkOptions {
  // Wait this long after a message for more before writing (default 500 ms).
  flushMs?: number;
  // Write at once when this many messages are waiting (default 1000).
  maxBatch?: number;
}

// Collects messages from one connection and writes them in batches, each followed by the
// position in the stream it reached. Writes run one at a time, in arrival order. A failed
// write calls onError; the connection should then be dropped and a new one started from the
// saved position, so nothing is lost.
export class Sink {
  private queue: Array<{ timeUs: number; op: Op | null }> = [];
  private timer: NodeJS.Timeout | undefined;
  private writing: Promise<void> = Promise.resolve();
  private failed = false;
  readonly totals = { messages: 0, inserted: 0, removed: 0 };
  private readonly pool: Pool;
  private readonly onError: (error: unknown) => void;
  private readonly options: SinkOptions;

  constructor(pool: Pool, onError: (error: unknown) => void, options: SinkOptions = {}) {
    this.pool = pool;
    this.onError = onError;
    this.options = options;
  }

  push(raw: string): void {
    if (this.failed) return;
    let message: JetstreamEvent;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    this.totals.messages += 1;
    const timeUs = typeof message.time_us === "number" && Number.isSafeInteger(message.time_us) ? message.time_us : 0;
    this.queue.push({ timeUs, op: toOp(message) });
    if (this.queue.length >= (this.options.maxBatch ?? 1000)) void this.flush();
    else this.timer ??= setTimeout(() => void this.flush(), this.options.flushMs ?? 500);
  }

  // Writes everything received so far; resolves when it is stored.
  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    const batch = this.queue.splice(0);
    if (!batch.length) return this.writing;
    this.writing = this.writing.then(async () => {
      if (this.failed) return;
      try {
        const ops = batch.flatMap((b) => (b.op ? [b.op] : []));
        const { inserted, removed } = await writeOps(this.pool, ops);
        this.totals.inserted += inserted;
        this.totals.removed += removed;
        const reached = Math.max(...batch.map((b) => b.timeUs));
        if (reached > 0) await saveCursor(this.pool, reached);
      } catch (error) {
        this.failed = true;
        this.onError(error);
      }
    });
    return this.writing;
  }
}

export function subscribeUrl(base: string, cursor: number | undefined): string {
  const url = new URL(base);
  url.searchParams.set("wantedCollections", POST_COLLECTION);
  if (cursor !== undefined) url.searchParams.set("cursor", String(cursor));
  return url.toString();
}

type Log = (message: string) => void;

// One connection: resolves when it closes, for any reason.
function listenOnce(pool: Pool, base: string, cursor: number | undefined, log: Log, stopping: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const socket = new WebSocket(subscribeUrl(base, cursor));
    const sink = new Sink(pool, (error) => {
      log(`writing failed, reconnecting: ${(error as Error).message}`);
      socket.close();
    });
    const stop = () => socket.close();
    stopping.addEventListener("abort", stop, { once: true });
    // A line every 10 minutes, so the logs show the listener is alive and keeping up.
    const report = setInterval(() => {
      const { messages, inserted, removed } = sink.totals;
      log(`so far: ${messages} messages, ${inserted} rows added, ${removed} removed`);
    }, 600_000);
    socket.addEventListener("open", () =>
      log(`connected${cursor === undefined ? "" : ` from ${new Date(cursor / 1000).toISOString()}`}`),
    );
    socket.addEventListener("message", (m) => sink.push(typeof m.data === "string" ? m.data : ""));
    socket.addEventListener("error", () => {
      // "close" follows and does the rest.
    });
    socket.addEventListener("close", async (event) => {
      clearInterval(report);
      stopping.removeEventListener("abort", stop);
      await sink.flush();
      const { messages, inserted, removed } = sink.totals;
      const why = `${event.code}${event.reason ? ` ${event.reason}` : ""}`;
      log(`disconnected (${why}) after ${messages} messages; ${inserted} rows added, ${removed} removed`);
      resolve();
    });
  });
}

// Reconnects for ever, from the last saved position, waiting longer after each failure (up
// to a minute) and starting over once a connection has lasted.
export async function run(pool: Pool, base: string, log: Log, stopping: AbortSignal): Promise<void> {
  let wait = 1_000;
  while (!stopping.aborted) {
    const started = Date.now();
    await listenOnce(pool, base, await readCursor(pool), log, stopping);
    if (stopping.aborted) break;
    if (Date.now() - started > 60_000) wait = 1_000;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, wait);
      stopping.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
    });
    wait = Math.min(wait * 2, 60_000);
  }
}

if (import.meta.main) {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl, 4);
  const controller = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => controller.abort());
  const log: Log = (message) => console.log(`${new Date().toISOString()} ${message}`);
  log(`following ${POST_COLLECTION} on ${config.jetstreamUrl}`);
  await run(pool, config.jetstreamUrl, log, controller.signal);
  await pool.end();
}
