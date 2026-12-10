import { db } from "../db";
import { config } from "../config";
import { documentScanner, GUARDDUTY_OVERDUE_MS } from "../storage/scanner";

export type RunSource = "cron" | "worker";

/** Run a background job and record when it started, finished and whether it failed. */
export async function recordRun<T>(source: RunSource, fn: () => Promise<T>, now = new Date()): Promise<T> {
  // Recording must never stop the work itself (e.g. before migration 019 has been applied).
  const note = (sql: string, params: unknown[]) => db.query(sql, params).catch((e) => console.error("[health] could not record the run", e instanceof Error ? e.message : e));
  await note(
    `INSERT INTO worker_runs (source, last_started_at, runs) VALUES ($1, $2, 1)
     ON CONFLICT (source) DO UPDATE SET last_started_at = $2, runs = worker_runs.runs + 1`,
    [source, now],
  );
  try {
    const r = await fn();
    await note("UPDATE worker_runs SET last_finished_at = $2, last_ok = true, last_error = NULL WHERE source = $1", [source, new Date()]);
    return r;
  } catch (e) {
    const msg = (e instanceof Error ? e.message : String(e)).slice(0, 500);
    await note("UPDATE worker_runs SET last_finished_at = $2, last_ok = false, last_error = $3 WHERE source = $1", [source, new Date(), msg]);
    throw e;
  }
}

export type Level = "ok" | "warn" | "fail";
export interface Check {
  key: string;
  title: string;
  level: Level;
  summary: string;
  /** What to do about it, when something is wrong. */
  fix?: string;
  facts: { label: string; value: string }[];
  href?: string;
}
export interface Setting {
  label: string;
  value: string;
  level: Level;
  note?: string;
}
export interface Health {
  level: Level;
  checkedAt: Date;
  checks: Check[];
  settings: Setting[];
  failedEmails: number;
}

const worst = (ls: Level[]): Level => (ls.includes("fail") ? "fail" : ls.includes("warn") ? "warn" : "ok");
const ago = (from: Date, now: Date) => {
  const m = Math.max(0, Math.round((now.getTime() - from.getTime()) / 60_000));
  if (m < 1) return "less than a minute ago";
  if (m < 60) return `${m} minute${m === 1 ? "" : "s"} ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} hour${h === 1 ? "" : "s"} ago`;
  return `${Math.round(h / 24)} days ago`;
};
const SOURCE_LABEL: Record<string, string> = { cron: "scheduled run (Vercel)", worker: "background worker" };
/** The scheduled run is every 15 minutes (vercel.json); flag it after an hour, i.e. several missed runs. */
export const RUN_OVERDUE_MS = 60 * 60_000;
export const EMAIL_STUCK_MS = 30 * 60_000;

/**
 * What the Super Admin needs to know to trust that background work, email and virus scanning are
 * working. Reads only WakeelBoost's own records and whether settings are present; never their values
 * (except the public address, which is not secret).
 */
export async function systemHealth(now = new Date(), env: Record<string, string | undefined> = process.env): Promise<Health> {
  const onVercel = !!env.VERCEL;
  const cronSecretSet = !!env.CRON_SECRET;

  // ---- background run
  type RunRow = { source: string; last_started_at: Date; last_finished_at: Date | null; last_ok: boolean | null; last_error: string | null; runs: string };
  let migrated = true;
  const runs = await db
    .query<RunRow>("SELECT * FROM worker_runs")
    .then((r) => r.rows)
    .catch((e: { code?: string }) => {
      if (e.code !== "42P01") throw e; // undefined_table: migration 019 not applied yet
      migrated = false;
      return [] as RunRow[];
    });
  const latest = runs.filter((r) => r.last_finished_at).sort((a, b) => b.last_finished_at!.getTime() - a.last_finished_at!.getTime())[0];
  let run: Check;
  const runFacts = runs.map((r) => ({
    label: SOURCE_LABEL[r.source] ?? r.source,
    value: r.last_finished_at ? `last finished ${ago(r.last_finished_at, now)}${r.last_ok === false ? " (failed)" : ""}, ${r.runs} run(s) in total` : `started ${ago(r.last_started_at, now)}, not finished`,
  }));
  if (!migrated) {
    run = {
      key: "run",
      title: "Background run",
      level: "fail",
      summary: "The database has not been updated for this release, so background runs cannot be recorded.",
      fix: "Run `npm run migrate` against the production database (release checklist, Deploying step 3).",
      facts: [],
    };
  } else if (!latest) {
    run = {
      key: "run",
      title: "Background run",
      level: "fail",
      summary: "The background run has never run. Reminders, the weekly digest, email retries and retention are not happening.",
      fix: onVercel && !cronSecretSet ? "Set CRON_SECRET in the Vercel project's environment variables and redeploy. The scheduled run then starts within 15 minutes." : "On Vercel, check that CRON_SECRET is set and the cron job is listed under Settings > Cron Jobs. On a server, start `npm run worker`.",
      facts: runFacts,
    };
  } else if (latest.last_ok === false) {
    run = {
      key: "run",
      title: "Background run",
      level: "fail",
      summary: `The last background run failed (${ago(latest.last_finished_at!, now)}).`,
      fix: "See the error below and the hosting logs. The next run tries again.",
      facts: [...runFacts, { label: "Error", value: latest.last_error ?? "unknown" }],
    };
  } else if (now.getTime() - latest.last_finished_at!.getTime() > RUN_OVERDUE_MS) {
    run = {
      key: "run",
      title: "Background run",
      level: "fail",
      summary: `The background run last finished ${ago(latest.last_finished_at!, now)}. It should run every 15 minutes.`,
      fix: onVercel && !cronSecretSet ? "CRON_SECRET is not set: Vercel's scheduled call is being refused. Set it and redeploy." : "Check the cron job under the Vercel project's Settings > Cron Jobs (or that `npm run worker` is running).",
      facts: runFacts,
    };
  } else {
    run = { key: "run", title: "Background run", level: "ok", summary: `Last finished ${ago(latest.last_finished_at!, now)}, without errors.`, facts: runFacts };
  }

  // ---- email
  const e = (
    await db.query<{ failed: string; dead: string; stuck: string; sent24: string; oldest_pending: Date | null }>(
      `SELECT count(*) FILTER (WHERE status = 'FAILED') AS failed,
              count(*) FILTER (WHERE status = 'DEAD') AS dead,
              count(*) FILTER (WHERE status IN ('PENDING','SENDING') AND created_at < $1) AS stuck,
              count(*) FILTER (WHERE status = 'SENT' AND sent_at > $2) AS sent24,
              min(created_at) FILTER (WHERE status IN ('PENDING','SENDING')) AS oldest_pending
         FROM notification_outbox`,
      [new Date(now.getTime() - EMAIL_STUCK_MS), new Date(now.getTime() - 24 * 3600_000)],
    )
  ).rows[0];
  const failed = Number(e.failed), dead = Number(e.dead), stuck = Number(e.stuck);
  const lastError = (await db.query<{ last_error: string }>("SELECT last_error FROM notification_outbox WHERE status IN ('FAILED','DEAD') AND last_error IS NOT NULL ORDER BY created_at DESC LIMIT 1")).rows[0]?.last_error;
  const emailFacts = [
    { label: "Sent in the last 24 hours", value: e.sent24 },
    { label: "Failed, retrying", value: String(failed) },
    { label: "Gave up (needs a retry)", value: String(dead) },
    { label: "Waiting over 30 minutes", value: String(stuck) },
    ...(lastError ? [{ label: "Latest error", value: lastError.slice(0, 300) }] : []),
  ];
  const email: Check =
    dead > 0
      ? { key: "email", title: "Emails", level: "fail", summary: `${dead} email(s) could not be delivered and are no longer retried.`, fix: "Fix the cause shown in the latest error (often the email service key or sending domain), then use Retry all failed emails.", facts: emailFacts, href: "/admin/outbox?status=DEAD" }
      : stuck > 0
        ? { key: "email", title: "Emails", level: "warn", summary: `${stuck} email(s) have waited over 30 minutes to be sent.`, fix: "Emails are normally sent straight away; the background run sends any left over. Check the Background run above.", facts: emailFacts, href: "/admin/outbox?status=PENDING" }
        : failed > 0
          ? { key: "email", title: "Emails", level: "warn", summary: `${failed} email(s) failed and will be retried automatically.`, fix: "If the latest error persists, check the email service settings.", facts: emailFacts, href: "/admin/outbox?status=FAILED" }
          : { key: "email", title: "Emails", level: "ok", summary: "No failed or stuck emails.", facts: emailFacts, href: "/admin/outbox" };

  // ---- virus scanning
  const driver = config.scannerDriver;
  const q = (
    await db.query<{ waiting: string; overdue: string; oldest: Date | null; rejected7: string }>(
      `SELECT count(*) FILTER (WHERE scan_status = 'QUARANTINED' AND purged_at IS NULL) AS waiting,
              count(*) FILTER (WHERE scan_status = 'QUARANTINED' AND purged_at IS NULL AND uploaded_at < $1) AS overdue,
              min(uploaded_at) FILTER (WHERE scan_status = 'QUARANTINED' AND purged_at IS NULL) AS oldest,
              count(*) FILTER (WHERE scan_status = 'REJECTED' AND uploaded_at > $2) AS rejected7
         FROM documents`,
      [new Date(now.getTime() - GUARDDUTY_OVERDUE_MS), new Date(now.getTime() - 7 * 86400_000)],
    )
  ).rows[0];
  const DRIVER_LABEL: Record<string, string> = { "s3-guardduty": "AWS GuardDuty (S3)", clamd: "ClamAV (clamd)", defer: "Deferred to a separate worker", dev: "Development test scanner" };
  const scanFacts = [
    { label: "Scanner", value: DRIVER_LABEL[driver] ?? driver },
    { label: "Waiting for a result", value: q.waiting },
    { label: "Waiting over 15 minutes", value: q.overdue },
    ...(q.oldest ? [{ label: "Oldest waiting", value: `uploaded ${ago(q.oldest, now)}` }] : []),
    { label: "Rejected in the last 7 days", value: q.rejected7 },
  ];
  const overdue = Number(q.overdue);
  const scanFix: Record<string, string> = {
    "s3-guardduty": "Check that GuardDuty Malware Protection for S3 is on for the bucket's quarantine/ folder, that GuardDuty can read the bucket (and its KMS key), and that WakeelBoost has s3:GetObjectTagging.",
    clamd: "Check that the ClamAV host is reachable from WakeelBoost (CLAMD_HOST and CLAMD_PORT).",
    defer: "Files are scanned by a separate worker with ClamAV. Start one, or switch to SCANNER_DRIVER=s3-guardduty.",
    dev: "Set SCANNER_DRIVER to s3-guardduty (or clamd).",
  };
  let scanning: Check;
  try {
    documentScanner();
    if (config.isProduction && driver === "dev") scanning = { key: "scan", title: "Virus scanning", level: "fail", summary: "The development test scanner is set. It cannot scan files in production.", fix: scanFix.dev, facts: scanFacts };
    else if (overdue > 0) scanning = { key: "scan", title: "Virus scanning", level: "warn", summary: `${overdue} file(s) have waited over 15 minutes for a scan result. Staff cannot open them until they are scanned.`, fix: scanFix[driver], facts: scanFacts };
    else if (driver === "defer" && !runs.some((r) => r.source === "worker")) scanning = { key: "scan", title: "Virus scanning", level: "warn", summary: "Scanning is deferred, but no separate worker has reported in. Uploads will stay blocked.", fix: scanFix.defer, facts: scanFacts };
    else scanning = { key: "scan", title: "Virus scanning", level: "ok", summary: Number(q.waiting) ? `${q.waiting} file(s) being scanned now.` : "No files waiting for a scan.", facts: scanFacts };
  } catch (err) {
    scanning = { key: "scan", title: "Virus scanning", level: "fail", summary: `The scanner is not set up correctly: ${err instanceof Error ? err.message : String(err)}`, fix: scanFix[driver], facts: scanFacts };
  }

  // ---- settings (present or not; never the values of secrets)
  const set = (b: boolean) => (b ? "set" : "not set");
  const appUrlOk = /^https:\/\//.test(config.appUrl) && !/localhost|127\.0\.0\.1/.test(config.appUrl);
  const mailOk = config.mailDriver === "resend" ? !!config.resend.apiKey : config.mailDriver === "smtp" ? !!config.smtp.host : !config.isProduction;
  const settings: Setting[] = [
    { label: "Public address (used in email links)", value: config.appUrl, level: appUrlOk ? "ok" : config.isProduction ? "fail" : "warn", note: appUrlOk ? undefined : "Set APP_URL to the https address staff use." },
    { label: "Document storage", value: config.storageDriver === "s3" ? `S3 bucket ${set(!!config.s3.bucket)}` : config.storageDriver, level: config.storageDriver === "s3" ? (config.s3.bucket ? "ok" : "fail") : config.isProduction && config.storageDriver === "local" ? "fail" : "ok" },
    { label: "Email service", value: `${config.mailDriver}${config.mailDriver === "resend" ? `, API key ${set(!!config.resend.apiKey)}` : config.mailDriver === "smtp" ? `, host ${set(!!config.smtp.host)}` : ""}`, level: mailOk ? "ok" : "fail" },
    { label: "Virus scanner", value: DRIVER_LABEL[driver] ?? driver, level: config.isProduction && driver === "dev" ? "fail" : "ok" },
    { label: "Scheduled run secret (CRON_SECRET)", value: set(cronSecretSet), level: cronSecretSet ? "ok" : onVercel ? "fail" : "warn", note: cronSecretSet ? undefined : onVercel ? "Without it Vercel's scheduled run is refused." : "Needed only on Vercel." },
    { label: "Retention purge", value: config.retentionPurgeEnabled ? `on (${config.retentionYears} years)` : "off", level: config.retentionPurgeEnabled ? "ok" : "warn" },
  ];

  const checks = [run, email, scanning];
  return { level: worst([...checks.map((c) => c.level), ...settings.map((s) => s.level)]), checkedAt: now, checks, settings, failedEmails: failed + dead };
}

/** Put every failed or given-up email back in the queue (same rows: nothing is sent twice). */
export async function retryAllFailedEmails(now = new Date()): Promise<number> {
  const r = await db.query("UPDATE notification_outbox SET status = 'PENDING', next_attempt_at = $1, max_attempts = attempts + 3 WHERE status IN ('FAILED','DEAD')", [now]);
  return r.rowCount ?? 0;
}
