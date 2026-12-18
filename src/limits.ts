import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

// Requests per client address and minute, for the endpoints apps call directly. Generous: each
// phone asks from its own address, a type-ahead asks every few keystrokes, and mobile networks
// put many people behind one address. The endpoints the AppView calls (feeds, the AppView's
// trends methods) are not limited: all its requests come from a few addresses.
export interface RateLimits {
  search: number;
  topic: number;
  posts: number;
  trends: number;
  counts: number;
}

export const PUBLIC_RATE_LIMITS: RateLimits = { search: 600, topic: 600, posts: 300, trends: 300, counts: 60 };

const ROUTES: Record<string, keyof RateLimits> = {
  "/xrpc/social.eurosky.topic.searchTopics": "search",
  "/xrpc/social.eurosky.topic.getTopic": "topic",
  "/xrpc/social.eurosky.topic.getTopicPosts": "posts",
  "/xrpc/social.eurosky.topic.getTrends": "trends",
  "/xrpc/social.eurosky.topic.getDailyCounts": "counts",
};

const WINDOW_MS = 60_000;

// Counts requests per address in one-minute windows, in memory only: an address is held until
// its minute is over and is never logged or stored.
export function registerRateLimits(app: FastifyInstance, limits: RateLimits, now: () => number = Date.now): void {
  const windows = new Map<string, { count: number; ends: number }>();
  let swept = now();

  app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
    const kind = ROUTES[request.routeOptions.url ?? ""];
    if (!kind || request.method === "OPTIONS") return;
    const t = now();
    if (t - swept > WINDOW_MS) {
      for (const [key, w] of windows) if (w.ends <= t) windows.delete(key);
      swept = t;
    }
    const key = `${kind} ${request.ip}`;
    let w = windows.get(key);
    if (!w || w.ends <= t) {
      w = { count: 0, ends: t + WINDOW_MS };
      windows.set(key, w);
    }
    w.count += 1;
    if (w.count <= limits[kind]) return;
    const seconds = Math.max(1, Math.ceil((w.ends - t) / 1000));
    return reply
      .code(429)
      .header("Access-Control-Allow-Origin", "*")
      .header("Retry-After", String(seconds))
      .header("Cache-Control", "no-store")
      .send({
        error: "RateLimitExceeded",
        message: `more than ${limits[kind]} requests a minute from this address; try again in ${seconds} s`,
      });
  });
}
