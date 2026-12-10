import { timingSafeEqual } from "node:crypto";
import { processOutbox } from "./outbox";
import { workerTick } from "./worker";
import { recordRun } from "./health";

/**
 * Scheduled run of the background worker for serverless hosting (Vercel Cron), where no
 * long-running `npm run worker` process exists. One run does everything a worker tick does
 * (offer letters, archives, reminders, weekly/monthly emails, quarantine rescans, retention),
 * then keeps sending queued email until the queue is empty or the time budget is spent.
 * Every job keeps its state in PostgreSQL, so a scheduled run and a worker can overlap safely.
 */
export function cronAuthorized(authHeader: string | null, secret = process.env.CRON_SECRET): "ok" | "not_configured" | "denied" {
  if (!secret) return "not_configured";
  const expected = Buffer.from(`Bearer ${secret}`);
  const got = Buffer.from(authHeader ?? "");
  return got.length === expected.length && timingSafeEqual(got, expected) ? "ok" : "denied";
}

export async function runScheduledWorker(now = new Date(), budgetMs = 45_000) {
  return recordRun("cron", () => scheduledWork(now, budgetMs), now);
}

async function scheduledWork(now: Date, budgetMs: number) {
  const started = Date.now();
  const tick = await workerTick(now);
  let sent = 0;
  let failed = 0;
  while (Date.now() - started < budgetMs) {
    const o = await processOutbox(new Date());
    sent += o.sent;
    failed += o.failed;
    if (!o.sent && !o.failed) break;
  }
  return { ...tick, outboxDrain: { sent, failed } };
}
