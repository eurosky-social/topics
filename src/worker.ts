// The worker: everything that runs on a schedule. `npm run worker` runs all tasks for ever;
// `npm run worker -- <task>` runs one task once (stats, trends, publish, prune).
import { loadConfig, type Config } from "./config.ts";
import { createPool, type Pool } from "./db.ts";
import { prune } from "./prune.ts";
import { publishFeeds } from "./publish.ts";
import { refreshStats } from "./stats.ts";
import { computeTrends } from "./trends.ts";

type Log = (message: string) => void;

interface Task {
  name: string;
  everyMs: number;
  run: (pool: Pool, config: Config, log: Log) => Promise<string>;
}

export const TASKS: Task[] = [
  {
    name: "stats",
    everyMs: 60 * 60_000,
    run: async (pool) => `${await refreshStats(pool)} topics refreshed`,
  },
  {
    name: "trends",
    everyMs: 5 * 60_000,
    run: async (pool) => {
      const { languages, trends } = await computeTrends(pool);
      return `${trends} trends in ${languages} languages`;
    },
  },
  {
    name: "publish",
    everyMs: 10 * 60_000,
    run: async (pool, config, log) => {
      if (!config.publisher || !config.publisherDid) return "no publisher configured";
      const n = await publishFeeds(pool, {
        publisher: config.publisher,
        publisherDid: config.publisherDid,
        serviceDid: config.serviceDid,
        rules: config.feedRules,
        log,
      });
      return `${n} feeds published`;
    },
  },
  {
    name: "prune",
    everyMs: 24 * 60 * 60_000,
    run: async (pool, config) => {
      const { posts, topics } = await prune(pool, config.hashtagRetentionDays);
      return `${posts} old hashtag posts and ${topics} unused topics removed`;
    },
  },
];

// Runs a task and logs how it went; false when it failed.
async function runTask(task: Task, pool: Pool, config: Config, log: Log): Promise<boolean> {
  const started = Date.now();
  try {
    const summary = await task.run(pool, config, log);
    log(`${task.name}: ${summary} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
    return true;
  } catch (error) {
    log(`${task.name} failed: ${(error as Error).message}`);
    return false;
  }
}

// Each task runs at start, then again its interval after the previous run ended (runs of one
// task never overlap).
async function loop(task: Task, pool: Pool, config: Config, log: Log, stopping: AbortSignal): Promise<void> {
  while (!stopping.aborted) {
    await runTask(task, pool, config, log);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, task.everyMs);
      stopping.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
    });
  }
}

if (import.meta.main) {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl, 4);
  const log: Log = (message) => console.log(`${new Date().toISOString()} ${message}`);
  const only = process.argv[2];
  if (only) {
    const task = TASKS.find((t) => t.name === only);
    if (!task) {
      console.error(`unknown task "${only}"; tasks: ${TASKS.map((t) => t.name).join(", ")}`);
      process.exitCode = 2;
    } else if (!(await runTask(task, pool, config, log))) {
      process.exitCode = 1;
    }
  } else {
    const controller = new AbortController();
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => controller.abort());
    await Promise.all(TASKS.map((task) => loop(task, pool, config, log, controller.signal)));
  }
  await pool.end();
}
