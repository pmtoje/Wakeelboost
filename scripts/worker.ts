import { loadEnv } from "./load-env";
loadEnv();
import { workerTick } from "../src/server/jobs/worker";
import { recordRun } from "../src/server/jobs/health";
import { closePool } from "../src/server/db";
import { assertProductionConfig, config } from "../src/server/config";

/**
 * Durable background worker. All state (outbox, schedule runs, digest deliveries, quarantine)
 * lives in PostgreSQL, so restarts resume safely and several workers may run concurrently.
 * Background work never touches user sessions, so it cannot reset inactivity timers.
 */
assertProductionConfig();
let stopping = false;

/** Host and user only: never log the password, but make it obvious which database is in use. */
function databaseTarget(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.hostname}:${url.port || "5432"} (user ${decodeURIComponent(url.username)})`;
  } catch {
    return "unparseable DATABASE_URL";
  }
}

async function main() {
  console.log(`[worker] started (poll ${config.workerPollMs}ms, env ${config.appEnv})`);
  console.log(`[worker] database ${databaseTarget(config.databaseUrl)}`);
  while (!stopping) {
    try {
      const r = await recordRun("worker", () => workerTick(new Date()));
      const o = r.outbox as { sent: number; failed: number };
      if (o.sent || o.failed) console.log(`[worker] outbox sent=${o.sent} failed=${o.failed}`);
      const w = r.weekly as { ran: boolean; sent: number; period: string };
      if (w.ran) console.log(`[worker] weekly digest ${w.period}: ${w.sent} email(s)`);
      const m = r.monthly as { ran: boolean; sent: number; period: string };
      if (m.ran) console.log(`[worker] monthly report ${m.period}: ${m.sent} email(s)`);
    } catch (e) {
      console.error("[worker] tick failed", e);
    }
    await new Promise((res) => setTimeout(res, config.workerPollMs));
  }
  await closePool();
}
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => (stopping = true));
main();
