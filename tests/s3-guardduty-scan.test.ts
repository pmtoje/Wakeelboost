import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { NAIRA } from "@/server/money";
import { awaitStoredScan, listDocuments, readDocumentForActor, refreshPendingScans, uploadDocument } from "@/server/domain/documents";
import { getCase } from "@/server/domain/views";
import { rescanQuarantined } from "@/server/jobs/worker";
import { GUARDDUTY_TAG, GuardDutyS3Scanner, setDocumentScanner } from "@/server/storage/scanner";
import { assertProductionConfig } from "@/server/config";
import { act, createSubmittedCase, ctxFor, makePdf } from "@/server/demo/scenario";
import { audits, resetDb } from "./helpers";

/** Stands in for the tags AWS GuardDuty writes on S3 objects. */
const tags = new Map<string, string>();
const tagFor = (key: string) => tags.get(key);

beforeEach(async () => {
  await resetDb();
  tags.clear();
});
afterEach(() => setDocumentScanner(null));

/** Switch to the AWS scanner once the test request (and its documents) exists. */
function switchToGuardDuty() {
  setDocumentScanner(new GuardDutyS3Scanner(async (key): Promise<Record<string, string>> => (tagFor(key) ? { [GUARDDUTY_TAG]: tagFor(key)! } : {})));
}

async function returnedCase() {
  const id = await createSubmittedCase({ initiator: "RM", amountKobo: NAIRA(1_000) });
  await act(id, "RETURN", { reason: "more docs" });
  switchToGuardDuty();
  return { id, rm: await ctxFor("rm.ade@altbank.ng") };
}
const docRow = async (docId: string) => (await db.query("SELECT * FROM documents WHERE id = $1", [docId])).rows[0];

describe("malware scanning by AWS GuardDuty (S3)", () => {
  it("keeps an upload in quarantine until AWS reports no threats, then releases it to staff", async () => {
    const { id, rm } = await returnedCase();
    const r = await uploadDocument(rm, { applicationId: id, category: "SUPPORTING", filename: "letter.pdf", data: makePdf("ok") });
    expect(r.scanStatus).toBe("QUARANTINED");
    const quarantined = await docRow(r.id);
    expect(quarantined.storage_key).toMatch(/^quarantine\//);
    expect(quarantined.scan_detail).toMatch(/Waiting for the AWS GuardDuty malware scan/);
    await expect(readDocumentForActor(rm, r.id, "view")).rejects.toThrow(/quarantined/);

    tags.set(quarantined.storage_key, "NO_THREATS_FOUND");
    await getCase(rm, id); // opening the request picks up the result
    const clean = await docRow(r.id);
    expect(clean.scan_status).toBe("CLEAN");
    expect(clean.storage_key).toMatch(/^documents\//);
    expect((await readDocumentForActor(rm, r.id, "view")).doc.id).toBe(r.id);
    expect((await audits("DOCUMENT_SCAN_CLEAN")).some((a) => a.document_id === r.id)).toBe(true);
  });

  it("rejects files AWS flags, and files AWS could not scan, without ever releasing them", async () => {
    const { id, rm } = await returnedCase();
    const cases: [string, RegExp][] = [
      ["THREATS_FOUND", /threats found/],
      ["UNSUPPORTED", /password/],
      ["ACCESS_DENIED", /check GuardDuty's access/],
      ["FAILED", /FAILED/],
    ];
    for (const [status] of cases) {
      const r = await uploadDocument(rm, { applicationId: id, category: "SUPPORTING", filename: `${status}.pdf`, data: makePdf(status) });
      tags.set((await docRow(r.id)).storage_key, status);
    }
    await refreshPendingScans(id);
    const docs = (await listDocuments(db, id)).filter((d) => d.category === "SUPPORTING");
    for (const [status, detail] of cases) {
      const d = docs.find((x) => x.filename === `${status}.pdf`)!;
      expect(d.scan_status, status).toBe("REJECTED");
      expect(d.scan_detail).toMatch(detail);
    }
    expect((await audits("DOCUMENT_SCAN_REJECTED")).length).toBeGreaterThanOrEqual(4);
  });

  it("after the upload, keeps checking for the result; the scheduled run picks up any left over", async () => {
    const { id, rm } = await returnedCase();
    const a = await uploadDocument(rm, { applicationId: id, category: "SUPPORTING", filename: "a.pdf", data: makePdf("a") });
    const keyA = (await docRow(a.id)).storage_key;
    setTimeout(() => tags.set(keyA, "NO_THREATS_FOUND"), 30);
    expect(await awaitStoredScan(rm, a.id, { firstMs: 5, intervalMs: 20, maxMs: 2000 })).toBe("CLEAN");

    const b = await uploadDocument(rm, { applicationId: id, category: "SUPPORTING", filename: "b.pdf", data: makePdf("b") });
    expect(await awaitStoredScan(rm, b.id, { intervalMs: 10, maxMs: 40 })).toBe("QUARANTINED");
    tags.set((await docRow(b.id)).storage_key, "NO_THREATS_FOUND");
    await rescanQuarantined(new Date(Date.now() + 120_000));
    expect((await docRow(b.id)).scan_status).toBe("CLEAN");
  });

  it("tells the administrator what to check when AWS has not scanned a file after 15 minutes", async () => {
    const { id, rm } = await returnedCase();
    const r = await uploadDocument(rm, { applicationId: id, category: "SUPPORTING", filename: "late.pdf", data: makePdf("late") });
    await refreshPendingScans(id, new Date(Date.now() + 16 * 60_000));
    const d = await docRow(r.id);
    expect(d.scan_status).toBe("QUARANTINED");
    expect(d.scan_detail).toMatch(/Malware Protection for S3 is switched on/);
  });
});

describe("fast scan results", () => {
  it("checks AWS 1 second after the upload and every 2 seconds after that", async () => {
    const { id, rm } = await returnedCase();
    const r = await uploadDocument(rm, { applicationId: id, category: "SUPPORTING", filename: "fast.pdf", data: makePdf("fast") });
    const key = (await docRow(r.id)).storage_key;
    const t0 = Date.now();
    setTimeout(() => tags.set(key, "NO_THREATS_FOUND"), 200); // AWS finishes almost at once
    expect(await awaitStoredScan(rm, r.id)).toBe("CLEAN");
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(900);
    expect(took).toBeLessThan(2500); // released on the first check, not after a longer wait
  });
});

describe("production settings for scanning", () => {
  const keys = ["APP_ENV", "SCANNER_DRIVER", "STORAGE_DRIVER", "S3_BUCKET", "FIELD_ENCRYPTION_KEY", "APP_HMAC_KEY", "STORAGE_ENCRYPTION_KEY", "APP_URL", "TRUSTED_PROXY_HOPS"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  afterEach(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  it("refuses AWS GuardDuty scanning unless documents are stored in S3", () => {
    const key = () => randomBytes(32).toString("base64");
    Object.assign(process.env, {
      APP_ENV: "production",
      SCANNER_DRIVER: "s3-guardduty",
      STORAGE_DRIVER: "sharepoint",
      FIELD_ENCRYPTION_KEY: key(),
      APP_HMAC_KEY: key(),
      STORAGE_ENCRYPTION_KEY: key(),
      APP_URL: "https://wakeelboost.example.ng",
      TRUSTED_PROXY_HOPS: "1",
    });
    expect(() => assertProductionConfig({ NODE_ENV: "production", APP_ENV: "production" } as NodeJS.ProcessEnv)).toThrow(/needs STORAGE_DRIVER=s3/);
    process.env.STORAGE_DRIVER = "s3";
    process.env.S3_BUCKET = "wb-docs";
    expect(() => assertProductionConfig({ NODE_ENV: "production", APP_ENV: "production" } as NodeJS.ProcessEnv)).not.toThrow(/needs STORAGE_DRIVER=s3/);
  });
});
