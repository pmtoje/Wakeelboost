import { randomUUID } from "node:crypto";
import type { Db, Tx } from "../db";
import { db, withTx } from "../db";
import type { Ctx } from "../context";
import { systemCtx } from "../context";
import { runAfterResponse } from "../background";
import { audit, auditOutsideTx } from "../audit";
import { config } from "../config";
import { sha256Hex, hmac, safeEqualHex } from "../crypto";
import { DomainError, forbidden, invalid, notFound } from "../errors";
import { objectStore } from "../storage";
import { documentScanner, sniffAllowedType, ALLOWED_EXTENSIONS, type ScanResult } from "../storage/scanner";
import { caseAccess } from "./access";
import type { Stage } from "./stages";

export interface DocCategory {
  code: string;
  label: string;
  multiple: boolean;
}
export const DOC_CATEGORIES: DocCategory[] = [
  { code: "BANK_STATEMENT", label: "Bank statements (last 12 months)", multiple: true },
  { code: "CAC_CERTIFICATE", label: "CAC certificate", multiple: false },
  { code: "SUPPLIER_INVOICE", label: "Supplier invoice", multiple: false },
  { code: "APPLICATION_FORM", label: "Completed Wakeel application form", multiple: false },
  { code: "CONSENT_FORM", label: "Consent form", multiple: false },
  { code: "RENT_RECEIPT", label: "Recent rent receipt", multiple: false },
  { code: "CREDIT_REPORT", label: "Credit report", multiple: true },
  { code: "DSR_EXCEPTION_EVIDENCE", label: "DSR exception evidence (e.g. second bank statement)", multiple: true },
  { code: "GENERATED_OFFER", label: "Generated offer letter (editable Word)", multiple: false },
  { code: "GENERATED_OFFER_PDF", label: "Generated offer letter (PDF copy)", multiple: false },
  { code: "SIGNED_OFFER", label: "Signed offer letter", multiple: false },
  { code: "KYC", label: "KYC documents", multiple: true },
  { code: "PRE_DISBURSEMENT", label: "Pre-disbursement document", multiple: false },
  { code: "GSI_FORM", label: "GSI form", multiple: false },
  { code: "INSURANCE_SIGNED", label: "Customer-signed insurance document", multiple: false },
  { code: "INSURANCE_EVIDENCE", label: "Evidence of insurance (Credit Officer 3)", multiple: false },
  { code: "CRMS_EVIDENCE", label: "CRMS evidence", multiple: true },
  { code: "SUPPORTING", label: "Other supporting document", multiple: true },
  { code: "SEEDFI_CREDIT_REPORT", label: "SeedFi credit check report", multiple: false },
  { code: "POST_DISBURSEMENT", label: "Murabaha sale contract (signed, post-disbursement)", multiple: false },
  { code: "PREFILLED_POST_DISBURSEMENT", label: "Murabaha sale contract (prepared, unsigned · Word)", multiple: false },
  { code: "PREFILLED_POST_DISBURSEMENT_PDF", label: "Murabaha sale contract (prepared, unsigned · PDF)", multiple: false },
  { code: "PREFILLED_PRE_DISBURSEMENT", label: "Pre-disbursement agreement (prepared, unsigned · Word)", multiple: false },
  { code: "PREFILLED_PRE_DISBURSEMENT_PDF", label: "Pre-disbursement agreement (prepared, unsigned · PDF)", multiple: false },
  { code: "PREFILLED_GSI_FORM", label: "GSI form (prepared, unsigned · Word)", multiple: false },
  { code: "PREFILLED_GSI_FORM_PDF", label: "GSI form (prepared, unsigned · PDF)", multiple: false },
  { code: "PREFILLED_INSURANCE", label: "Insurance form (prepared, unsigned · Word)", multiple: false },
  { code: "PREFILLED_INSURANCE_PDF", label: "Insurance form (prepared, unsigned · PDF)", multiple: false },
  { code: "FACILITY_ARCHIVE", label: "Facility archive (ZIP)", multiple: false },
];
/** Categories that contain detailed credit information. */
// Credit data is need-to-know (security review M8): bureau reports and DSR exception evidence too.
export const RESTRICTED_CREDIT_CATEGORIES = ["SEEDFI_CREDIT_REPORT", "CREDIT_REPORT", "DSR_EXCEPTION_EVIDENCE", "FACILITY_ARCHIVE"];
export const CATEGORY_LABEL = Object.fromEntries(DOC_CATEGORIES.map((c) => [c.code, c.label])) as Record<string, string>;

const INITIAL = ["BANK_STATEMENT", "CAC_CERTIFICATE", "SUPPLIER_INVOICE", "APPLICATION_FORM", "CONSENT_FORM", "RENT_RECEIPT", "SUPPORTING"];
export const PACK = ["SIGNED_OFFER", "KYC", "PRE_DISBURSEMENT", "GSI_FORM", "INSURANCE_SIGNED"];

/** Which categories the current task holder may upload at each stage. */
export const UPLOADABLE_BY_STAGE: Partial<Record<Stage, string[]>> = {
  DRAFT: INITIAL,
  CREDIT_REVIEW: ["SUPPORTING"],
  CREDIT_CLARIFICATION: ["BANK_STATEMENT", "CONSENT_FORM", "SUPPORTING"],
  INITIATOR_CORRECTION: INITIAL,
  FIRST_CREDIT_REVIEW: ["CREDIT_REPORT", "DSR_EXCEPTION_EVIDENCE", "SUPPORTING"],
  CREDIT_CORRECTION: ["CREDIT_REPORT", "DSR_EXCEPTION_EVIDENCE", "SUPPORTING"],
  OFFER_PREPARATION: [...PACK, "SUPPORTING"],
  CO3_PACK_REVIEW: ["INSURANCE_EVIDENCE", "SUPPORTING"],
  // Evidence that the CRMS code was logged (Dec 2026: required for every product before disbursement).
  DISBURSEMENT_CHECK: ["CRMS_EVIDENCE", "SUPPORTING"],
  // Customer-signed documents are filed only by the initiator: CO3 returns the pack to them (security review M7).
  DISBURSEMENT_CORRECTION: ["INSURANCE_EVIDENCE", "SUPPORTING"],
  VENDOR_CONFIRMATION: ["POST_DISBURSEMENT", "SUPPORTING"],
};

export interface DocumentRow {
  id: string;
  application_id: string;
  category: string;
  slot: string;
  version_no: number;
  filename: string;
  mime_type: string;
  size_bytes: string;
  sha256: string;
  storage_key: string;
  scan_status: "QUARANTINED" | "CLEAN" | "REJECTED";
  scan_detail: string | null;
  generated: boolean;
  template_id: string | null;
  template_version: number | null;
  uploaded_by: string;
  uploaded_role: string | null;
  uploader_name?: string;
  uploaded_at: Date;
  stage: string | null;
  superseded_at: Date | null;
  superseded_by: string | null;
  purged_at: Date | null;
}

export async function listDocuments(q: Db, appId: string): Promise<DocumentRow[]> {
  const r = await q.query<DocumentRow>(
    `SELECT d.*, s.full_name AS uploader_name FROM documents d JOIN staff s ON s.id = d.uploaded_by
      WHERE d.application_id = $1 ORDER BY d.category, d.slot, d.version_no DESC`,
    [appId],
  );
  return r.rows;
}

/** Current (not superseded), clean documents - what gates and decisions are evaluated against. */
export async function currentCleanDocuments(q: Db, appId: string): Promise<DocumentRow[]> {
  const r = await q.query<DocumentRow>(
    `SELECT * FROM documents WHERE application_id = $1 AND superseded_at IS NULL AND scan_status = 'CLEAN' AND purged_at IS NULL
      ORDER BY category, uploaded_at`,
    [appId],
  );
  return r.rows;
}

export function sanitizeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "file";
  return base.replace(/[^\w.\- ()]/g, "_").slice(0, 150) || "file";
}

export interface UploadInput {
  applicationId: string;
  category: string;
  filename: string;
  data: Buffer;
  replacesDocumentId?: string | null;
}

async function insertDocumentRow(
  tx: Tx,
  ctx: Ctx,
  p: {
    appId: string;
    category: string;
    filename: string;
    mime: string;
    data: Buffer;
    storageKey: string;
    status: "QUARANTINED" | "CLEAN";
    replacesDocumentId?: string | null;
    generated?: boolean;
    templateId?: string | null;
    templateVersion?: number | null;
    role: string | null;
    stage: string;
    versionId: string | null;
    uploadedBy?: string;
  },
): Promise<{ id: string; version: number; slot: string }> {
  const cat = DOC_CATEGORIES.find((c) => c.code === p.category);
  if (!cat) throw invalid("Unknown document category.");
  let slot = cat.multiple ? `${p.category}:${randomUUID()}` : p.category;
  if (p.replacesDocumentId) {
    const prev = (await tx.query<DocumentRow>("SELECT * FROM documents WHERE id = $1 AND application_id = $2", [p.replacesDocumentId, p.appId])).rows[0];
    if (!prev || prev.category !== p.category) throw invalid("The document being replaced was not found in this category.");
    slot = prev.slot;
  }
  const v = await tx.query<{ max: number | null }>("SELECT max(version_no) AS max FROM documents WHERE application_id = $1 AND slot = $2", [p.appId, slot]);
  const version = (v.rows[0].max ?? 0) + 1;
  const ins = await tx.query<{ id: string }>(
    `INSERT INTO documents (application_id, category, slot, version_no, filename, mime_type, size_bytes, sha256, storage_key,
       scan_status, generated, template_id, template_version, uploaded_by, uploaded_role, uploaded_at, stage, app_version_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
    [
      p.appId, p.category, slot, version, p.filename, p.mime, p.data.length, sha256Hex(p.data), p.storageKey, p.status,
      p.generated ?? false, p.templateId ?? null, p.templateVersion ?? null, p.uploadedBy ?? ctx.actor!.staffId, p.role, ctx.now, p.stage, p.versionId,
    ],
  );
  const id = ins.rows[0].id;
  // Preserve prior versions: mark them superseded, never delete.
  await tx.query(
    `UPDATE documents SET superseded_at = $3, superseded_by = $4 WHERE application_id = $1 AND slot = $2 AND id <> $4 AND superseded_at IS NULL`,
    [p.appId, slot, ctx.now, id],
  );
  return { id, version, slot };
}

/** Upload a document: validate, store in quarantine, record, then scan. */
export async function uploadDocument(ctx: Ctx, input: UploadInput): Promise<{ id: string; version: number; scanStatus: string }> {
  const actor = ctx.actor;
  if (!actor) throw forbidden();
  const filename = sanitizeFilename(input.filename);
  if (input.data.length === 0) throw invalid("The file is empty.");
  if (input.data.length > config.maxUploadBytes) throw invalid(`The file exceeds the ${Math.round(config.maxUploadBytes / 1048576)} MB limit.`);
  const mime = sniffAllowedType(filename, input.data);
  if (!mime) throw invalid(`Unsupported or mismatched file type. Allowed: ${ALLOWED_EXTENSIONS.join(", ")}.`);
  if (input.category === "SIGNED_OFFER" && mime !== "application/pdf") throw invalid("Upload the signed offer letter as a PDF file.");
  if (input.category === "GENERATED_OFFER" || input.category === "GENERATED_OFFER_PDF" || input.category === "FACILITY_ARCHIVE" || input.category === "SEEDFI_CREDIT_REPORT" || input.category.startsWith("PREFILLED_")) throw forbidden("Generated documents are produced by the system.");

  if (!/^[0-9a-f-]{36}$/i.test(input.applicationId)) throw notFound();
  const quarantineKey = `quarantine/${input.applicationId}/${randomUUID()}`;
  try {
    await objectStore().put(quarantineKey, input.data, mime);
  } catch (e) {
    console.error("[upload] object storage write failed", e);
    await auditOutsideTx(ctx, {
      action: "DOCUMENT_UPLOAD_FAILED",
      outcome: "FAILURE",
      applicationId: input.applicationId,
      details: { category: input.category, filename, reason: e instanceof Error ? e.message : String(e) },
    }).catch(() => undefined);
    throw new DomainError(
      "CONFIG",
      "Document storage is not available. An administrator must check the object storage configuration (STORAGE_DRIVER / S3 settings).",
    );
  }
  let rec: { id: string; version: number };
  try {
    rec = await withTx(async (tx) => {
      const app = (await tx.query("SELECT * FROM applications WHERE id = $1 FOR UPDATE", [input.applicationId])).rows[0];
      if (!app) throw notFound();
      const task = (await tx.query("SELECT * FROM tasks WHERE application_id = $1 AND status = 'OPEN'", [app.id])).rows[0];
      let role: string | null = null;
      let allowed: string[] = [];
      const { originationOpen } = await import("./credit-check");
      if (app.initiator_id === actor.staffId && originationOpen(app)) {
        // Facility documents: after the credit check cleared, or after "Proceed with Reason".
        allowed = UPLOADABLE_BY_STAGE.DRAFT!;
        role = app.initiator_role;
      } else if (app.stage === "DRAFT" && app.initiator_id === actor.staffId) {
        // Until the credit check clears, only the customer's consent form can be attached.
        allowed = ["CONSENT_FORM"];
        role = app.initiator_role;
      } else if (task && task.assignee_id === actor.staffId) {
        allowed = UPLOADABLE_BY_STAGE[task.stage as Stage] ?? [];
        role = task.assignee_role;
        const held = await tx.query("SELECT 1 FROM role_assignments WHERE staff_id = $1 AND role = $2 AND active", [actor.staffId, role]);
        if (!held.rowCount) allowed = [];
      }
      if (!allowed.includes(input.category)) {
        throw forbidden("You cannot upload this document type at the current stage.");
      }
      const draftVersion = (await tx.query("SELECT id FROM application_versions WHERE application_id = $1 AND submitted_at IS NULL", [app.id])).rows[0];
      const r = await insertDocumentRow(tx, ctx, {
        appId: app.id,
        category: input.category,
        filename,
        mime,
        data: input.data,
        storageKey: quarantineKey,
        status: "QUARANTINED",
        replacesDocumentId: input.replacesDocumentId,
        role,
        stage: app.stage,
        versionId: draftVersion?.id ?? app.current_version_id,
      });
      if (input.category === "SIGNED_OFFER") {
        // Customer acceptance of the issued Murabaha letter (dynamic import avoids a module cycle).
        const { recordSignedOffer } = await import("./offer-letters");
        await recordSignedOffer(tx, ctx, app.id, r.id);
      }
      await audit(tx, ctx, {
        action: "DOCUMENT_UPLOADED",
        actorRole: role,
        applicationId: app.id,
        stage: app.stage,
        documentId: r.id,
        documentVersion: r.version,
        details: { category: input.category, filename, size: input.data.length, replaces: input.replacesDocumentId ?? null },
      });
      return r;
    });
  } catch (e) {
    await objectStore().delete(quarantineKey);
    if (e instanceof DomainError && e.code === "FORBIDDEN") {
      await auditOutsideTx(ctx, { action: "DOCUMENT_UPLOAD_DENIED", outcome: "DENIED", applicationId: input.applicationId, details: { category: input.category } });
    }
    throw e;
  }
  const scanStatus = await scanDocument(ctx, rec.id).catch((err) => {
    console.error("[scan] deferred to worker", err);
    return "QUARANTINED";
  });
  if (scanStatus === "QUARANTINED" && documentScanner().scanStored) {
    // AWS scans in the background: keep checking for its result for a short while after the response.
    runAfterResponse("scan", () => awaitStoredScan(ctx, rec.id), { requestOnly: true });
  }
  return { ...rec, scanStatus };
}

/**
 * Re-check an upload's AWS scan result until it is known or the time is up: first after 1 second,
 * then every 2 seconds (a tag lookup each time, no file download).
 */
export async function awaitStoredScan(ctx: Ctx, docId: string, opts: { firstMs?: number; intervalMs?: number; maxMs?: number } = {}) {
  const deadline = Date.now() + (opts.maxMs ?? 55_000);
  let wait = opts.firstMs ?? opts.intervalMs ?? 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, wait));
    wait = opts.intervalMs ?? 2000;
    const s = await scanDocument({ ...ctx, now: new Date() }, docId);
    if (s !== "QUARANTINED") return s;
  }
  return "QUARANTINED";
}

/**
 * Pick up AWS scan results for a request's files still in quarantine, so opening the request shows
 * them released (or rejected) without waiting for the scheduled run. Only for scanners that read
 * the stored object (a cheap tag lookup); other scanners are left to the worker.
 */
export async function refreshPendingScans(appId: string, now = new Date()) {
  if (!documentScanner().scanStored) return;
  const pending = (await db.query<{ id: string }>("SELECT id FROM documents WHERE application_id = $1 AND scan_status = 'QUARANTINED' LIMIT 20", [appId])).rows;
  for (const d of pending) await scanDocument(systemCtx(now), d.id).catch(() => undefined);
}

/**
 * Storage path that people can browse (SharePoint): request reference, document type, then the file
 * name with its version and a short unique id, e.g.
 *   documents/WB-2026-001035/SIGNED_OFFER/Signed-Murabaha-offer-letter-v1-3f2a9c1e.pdf
 * Customer names stay out of folder names.
 */
export async function documentStorageKey(q: Db, appId: string, category: string, filename: string, uniq: string, version?: number): Promise<string> {
  const ref = (await q.query<{ ref: string }>("SELECT ref FROM applications WHERE id = $1", [appId])).rows[0]?.ref ?? appId;
  const safe = filename.replace(/[^A-Za-z0-9._ ()-]+/g, "-").replace(/^[.\s-]+/, "") || "file";
  const dot = safe.lastIndexOf(".");
  const base = (dot > 0 ? safe.slice(0, dot) : safe).slice(0, 100).trim() || "file";
  const ext = dot > 0 ? safe.slice(dot).slice(0, 10) : "";
  const cat = category.replace(/[^A-Z0-9_]/g, "_");
  return `documents/${ref.replace(/[^A-Za-z0-9-]/g, "_")}/${cat}/${base}${version ? `-v${version}` : ""}-${uniq.slice(0, 8)}${ext}`;
}

/** Store a system-generated document (offer letters). Generated content is trusted; stored directly as clean. */
export async function storeGeneratedDocument(
  tx: Tx,
  ctx: Ctx,
  p: { appId: string; category: string; filename: string; mime: string; data: Buffer; templateId: string | null; templateVersion: number | null; role: string; stage: string; versionId: string | null; uploadedBy?: string },
) {
  const key = await documentStorageKey(tx, p.appId, p.category, p.filename, randomUUID());
  await objectStore().put(key, p.data, p.mime);
  return insertDocumentRow(tx, ctx, { ...p, storageKey: key, status: "CLEAN", generated: true });
}

/** Scan a quarantined document; clean files move out of quarantine, infected ones are rejected. */
export async function scanDocument(ctx: Ctx, docId: string): Promise<string> {
  const doc = (await db.query<DocumentRow>("SELECT * FROM documents WHERE id = $1", [docId])).rows[0];
  if (!doc || doc.scan_status !== "QUARANTINED") return doc?.scan_status ?? "MISSING";

  let res: ScanResult;
  try {
    const scanner = documentScanner();
    res = scanner.scanStored
      ? await scanner.scanStored(doc.storage_key, new Date(doc.uploaded_at), ctx.now)
      : await scanner.scan(await objectStore().get(doc.storage_key));
  } catch (e) {
    // Keep the row quarantined so the worker can retry, but record why it is stuck.
    const detail = `Scan pending: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500);
    console.error("[scan] failed, leaving in quarantine", doc.id, e);
    await db.query("UPDATE documents SET scan_detail = $2 WHERE id = $1 AND scan_status = 'QUARANTINED'", [doc.id, detail]).catch(() => undefined);
    await auditOutsideTx(ctx, {
      action: "DOCUMENT_SCAN_FAILED",
      outcome: "FAILURE",
      applicationId: doc.application_id,
      documentId: doc.id,
      documentVersion: doc.version_no,
      details: { detail },
    }).catch(() => undefined);
    throw e;
  }

  if (res.deferred) {
    await db.query("UPDATE documents SET scan_detail = $2 WHERE id = $1 AND scan_status = 'QUARANTINED'", [doc.id, res.detail]).catch(() => undefined);
    return "QUARANTINED";
  }

  if (res.clean) {
    const key = await documentStorageKey(db, doc.application_id, doc.category, doc.filename, doc.id, doc.version_no);
    await objectStore().move(doc.storage_key, key);
    await db.query("UPDATE documents SET scan_status = 'CLEAN', scan_detail = $2, storage_key = $3 WHERE id = $1", [doc.id, res.detail, key]);
  } else {
    await objectStore().delete(doc.storage_key);
    await withTx(async (tx) => {
      await tx.query("UPDATE documents SET scan_status = 'REJECTED', scan_detail = $2 WHERE id = $1", [doc.id, res.detail]);
      // A rejected upload must not supersede the previous good version.
      await tx.query(
        `UPDATE documents SET superseded_at = NULL, superseded_by = NULL WHERE superseded_by = $1`,
        [doc.id],
      );
      await tx.query("UPDATE documents SET superseded_at = $2 WHERE id = $1", [doc.id, ctx.now]);
    });
  }
  await auditOutsideTx(ctx, {
    action: res.clean ? "DOCUMENT_SCAN_CLEAN" : "DOCUMENT_SCAN_REJECTED",
    outcome: res.clean ? "SUCCESS" : "FAILURE",
    applicationId: doc.application_id,
    documentId: doc.id,
    documentVersion: doc.version_no,
    details: { detail: res.detail },
  });
  return res.clean ? "CLEAN" : "REJECTED";
}

// ------------------------------------------------------------------ expiring access URLs
const LINK_TTL_SECONDS = 300;

export function signDocumentLink(docId: string, staffId: string, sessionId: string, mode: "view" | "download", now = new Date()) {
  const exp = Math.floor(now.getTime() / 1000) + LINK_TTL_SECONDS;
  const sig = hmac(`${docId}|${staffId}|${sessionId}|${mode}|${exp}`);
  return `/api/documents/${docId}?mode=${mode}&exp=${exp}&sig=${sig}`;
}
export function verifyDocumentLink(docId: string, staffId: string, sessionId: string, mode: string, exp: string, sig: string, now = new Date()): boolean {
  if (!/^\d+$/.test(exp) || !/^[0-9a-f]{64}$/.test(sig)) return false;
  if (Number(exp) < Math.floor(now.getTime() / 1000)) return false;
  return safeEqualHex(sig, hmac(`${docId}|${staffId}|${sessionId}|${mode}|${exp}`));
}

/**
 * Authorise and read a document for preview/download. Re-checks case-scoped access on every
 * request and records VIEW / DOWNLOAD in the audit trail.
 */
export async function readDocumentForActor(ctx: Ctx, docId: string, mode: "view" | "download") {
  const actor = ctx.actor;
  if (!actor) throw forbidden();
  const doc = (await db.query<DocumentRow>("SELECT * FROM documents WHERE id = $1", [docId])).rows[0];
  if (!doc) throw notFound();
  const access = await caseAccess(db, actor.staffId, doc.application_id);
  if (!access.canView) {
    await auditOutsideTx(ctx, { action: mode === "view" ? "DOCUMENT_VIEW" : "DOCUMENT_DOWNLOAD", outcome: "DENIED", applicationId: doc.application_id, documentId: doc.id, documentVersion: doc.version_no });
    throw forbidden("You do not have access to documents on this request.");
  }
  if (RESTRICTED_CREDIT_CATEGORIES.includes(doc.category)) {
    // Credit detail (SeedFi report, and the archive that contains it): initiator, Product Manager,
    // credit officers and approvers on the case, Super Admin.
    const { canSeeCreditDetail } = await import("./credit-check");
    if (!(await canSeeCreditDetail(db, actor.staffId, doc.application_id))) {
      await auditOutsideTx(ctx, { action: mode === "view" ? "DOCUMENT_VIEW" : "DOCUMENT_DOWNLOAD", outcome: "DENIED", applicationId: doc.application_id, documentId: doc.id, documentVersion: doc.version_no, reason: "Restricted credit information" });
      throw forbidden("This document contains credit information you are not authorised to open.");
    }
  }
  if (doc.scan_status !== "CLEAN") throw forbidden("This file is quarantined or failed the malware scan and cannot be opened.");
  if (doc.purged_at) throw notFound("This document was purged under the retention policy.");
  const data = await objectStore().get(doc.storage_key);
  await auditOutsideTx(ctx, {
    action: doc.category === "FACILITY_ARCHIVE" ? "FACILITY_ARCHIVE_DOWNLOADED" : mode === "view" ? "DOCUMENT_VIEW" : "DOCUMENT_DOWNLOAD",
    applicationId: doc.application_id,
    documentId: doc.id,
    documentVersion: doc.version_no,
    details: { category: doc.category, capacities: access.capacities },
  });
  return { doc, data };
}
