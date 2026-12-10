import { after } from "next/server";

/**
 * Run follow-up work (offer letters, archives, form prefill) after the response is sent. Inside a
 * request, `after` keeps a serverless function alive until the work is done and then sends the
 * emails it queued; outside one (worker, scripts, tests) the work runs as a background promise and
 * the worker sends the emails. Failures are logged and picked up again by the worker.
 */
/** `requestOnly`: skip the work outside a request (it is only worth doing while a request keeps the function alive). */
export function runAfterResponse(label: string, work: () => Promise<unknown>, opts: { requestOnly?: boolean } = {}) {
  const attempt = async () => {
    try {
      await work();
    } catch (e) {
      console.error(`[${label}] failed; the worker will retry`, e instanceof Error ? e.message : e);
    }
  };
  const run = async () => {
    await attempt();
    try {
      const { processOutbox } = await import("./jobs/outbox");
      await processOutbox(new Date(), 50);
    } catch (e) {
      console.error("[outbox] immediate send failed; the worker will retry", e instanceof Error ? e.message : e);
    }
  };
  try {
    after(run);
  } catch {
    if (!opts.requestOnly) void attempt();
  }
}
