import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { NAIRA } from "@/server/money";
import { recordRun, retryAllFailedEmails, systemHealth, RUN_OVERDUE_MS } from "@/server/jobs/health";
import { runScheduledWorker } from "@/server/jobs/cron";
import { uploadDocument } from "@/server/domain/documents";
import { GuardDutyS3Scanner, setDocumentScanner } from "@/server/storage/scanner";
import { act, createSubmittedCase, ctxFor, makePdf } from "@/server/demo/scenario";
import { resetDb } from "./helpers";

beforeEach(async () => {
  await resetDb();
});
afterEach(() => setDocumentScanner(null));

const check = async (key: string, now = new Date(), env: Record<string, string | undefined> = {}) => (await systemHealth(now, env)).checks.find((c) => c.key === key)!;
const HOUR = 3600_000;

describe("System Health: background run", () => {
  it("says it has never run, and on Vercel without CRON_SECRET says to set it", async () => {
    const c = await check("run", new Date(), { VERCEL: "1" });
    expect(c.level).toBe("fail");
    expect(c.summary).toMatch(/never run/);
    expect(c.fix).toMatch(/Set CRON_SECRET/);
  });

  it("is working after a scheduled run, and not working when an hour passes without one", async () => {
    await runScheduledWorker(new Date(), 1000);
    expect((await check("run")).level).toBe("ok");
    expect((await check("run")).facts[0].label).toMatch(/scheduled run/);
    expect(RUN_OVERDUE_MS).toBe(HOUR);
    expect((await check("run", new Date(Date.now() + 45 * 60_000))).level).toBe("ok"); // two missed runs: still fine
    const later = new Date(Date.now() + RUN_OVERDUE_MS + 60_000);
    const c = await check("run", later, { VERCEL: "1" });
    expect(c.level).toBe("fail");
    expect(c.summary).toMatch(/It should run every 15 minutes/);
    expect(c.fix).toMatch(/CRON_SECRET is not set/);
  });

  it("reports a failed run with its error, and recovers on the next good run", async () => {
    await expect(recordRun("cron", async () => { throw new Error("database unreachable"); })).rejects.toThrow();
    const c = await check("run");
    expect(c.level).toBe("fail");
    expect(c.facts.some((f) => f.value === "database unreachable")).toBe(true);
    await recordRun("cron", async () => 1);
    expect((await check("run")).level).toBe("ok");
    expect((await db.query("SELECT runs FROM worker_runs WHERE source = 'cron'")).rows[0].runs).toBe("2");
  });
});

describe("System Health before the database update", () => {
  it("keeps the background run going and says to run the migration", async () => {
    await db.query("DROP TABLE worker_runs");
    const r = await runScheduledWorker(new Date(), 500);
    expect(r.outboxDrain.failed).toBe(0);
    const c = await check("run");
    expect(c.level).toBe("fail");
    expect(c.fix).toMatch(/npm run migrate/);
  });
});

describe("System Health: emails", () => {
  it("flags emails that could not be delivered, and Retry all puts them back without duplicates", async () => {
    await createSubmittedCase({ initiator: "RM", amountKobo: NAIRA(1_000) });
    const before = Number((await db.query("SELECT count(*) AS n FROM notification_outbox")).rows[0].n);
    await db.query("UPDATE notification_outbox SET status = 'DEAD', attempts = 8, last_error = 'Resend 401: invalid API key'");
    const c = await check("email");
    expect(c.level).toBe("fail");
    expect(c.facts.find((f) => f.label === "Latest error")!.value).toMatch(/invalid API key/);
    expect((await systemHealth()).failedEmails).toBe(before);

    expect(await retryAllFailedEmails()).toBe(before);
    expect(Number((await db.query("SELECT count(*) AS n FROM notification_outbox")).rows[0].n)).toBe(before);
    expect(Number((await db.query("SELECT count(*) AS n FROM notification_outbox WHERE status = 'PENDING'")).rows[0].n)).toBe(before);
  });

  it("warns about emails waiting over 30 minutes", async () => {
    await createSubmittedCase({ initiator: "RM", amountKobo: NAIRA(1_000) });
    await db.query("UPDATE notification_outbox SET status = 'PENDING'");
    expect((await check("email", new Date(Date.now() + 31 * 60_000))).level).toBe("warn");
  });
});

describe("System Health: virus scanning", () => {
  it("warns about files waiting over 15 minutes, with what to check for AWS GuardDuty", async () => {
    const id = await createSubmittedCase({ initiator: "RM", amountKobo: NAIRA(1_000) });
    await act(id, "RETURN", { reason: "more docs" });
    setDocumentScanner(new GuardDutyS3Scanner(async (): Promise<Record<string, string>> => ({})));
    await uploadDocument(await ctxFor("rm.ade@altbank.ng"), { applicationId: id, category: "SUPPORTING", filename: "x.pdf", data: makePdf("x") });
    expect((await check("scan")).level).toBe("ok");
    const prev = process.env.SCANNER_DRIVER;
    process.env.SCANNER_DRIVER = "s3-guardduty";
    try {
      const c = await check("scan", new Date(Date.now() + 16 * 60_000));
      expect(c.level).toBe("warn");
      expect(c.summary).toMatch(/1 file\(s\) have waited over 15 minutes/);
      expect(c.fix).toMatch(/GuardDuty Malware Protection for S3/);
    } finally {
      process.env.SCANNER_DRIVER = prev;
    }
  });
});

describe("System Health: settings", () => {
  it("shows whether secrets are set, never their values", async () => {
    const prev = { CRON_SECRET: process.env.CRON_SECRET, RESEND_API_KEY: process.env.RESEND_API_KEY, MAIL_DRIVER: process.env.MAIL_DRIVER };
    process.env.MAIL_DRIVER = "resend";
    process.env.RESEND_API_KEY = "re_secret_value_123";
    try {
      const h = await systemHealth(new Date(), { VERCEL: "1", CRON_SECRET: "cron_secret_value_456" });
      const text = JSON.stringify(h);
      expect(text).not.toMatch(/re_secret_value_123|cron_secret_value_456/);
      expect(h.settings.find((s) => s.label.startsWith("Scheduled run secret"))).toMatchObject({ value: "set", level: "ok" });
      expect(h.settings.find((s) => s.label === "Email service")!.value).toBe("resend, API key set");
      const without = await systemHealth(new Date(), { VERCEL: "1" });
      expect(without.settings.find((s) => s.label.startsWith("Scheduled run secret"))).toMatchObject({ value: "not set", level: "fail" });
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
