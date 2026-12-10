"use server";
import { redirect } from "next/navigation";
import { requireUser } from "../../_lib/auth";
import { toActionError, type ActionState } from "../../_lib/action";
import {
  activateTemplate,
  approveTemplate,
  createDocxTemplateVersion,
  addGroupMember,
  adminAssignTask,
  createTemplateVersion,
  grantRole,
  isSuperAdmin,
  provisionStaff,
  removeGroupMember,
  revokeRole,
  setStaffStatus,
  unlockSignIn,
  updateMonthlySchedule,
} from "@/server/domain/admin";
import { retryOutbox } from "@/server/jobs/outbox";
import { retryAllFailedEmails } from "@/server/jobs/health";
import { auditOutsideTx } from "@/server/audit";
import { updatePricingSettings } from "@/server/domain/pricing";
import { updateSecondSignatory } from "@/server/domain/signatory";
import { updateCreditSettings } from "@/server/domain/credit-check";
import { importDirectory } from "@/server/domain/directory";

const s = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();
type Op = (fd: FormData, ctx: Awaited<ReturnType<typeof requireUser>>["ctx"]) => Promise<string | void>;

async function run(fd: FormData, op: Op, ok: string): Promise<ActionState> {
  const { ctx } = await requireUser();
  try {
    const r = await op(fd, ctx);
    return { ok: true, message: typeof r === "string" ? r : ok, nonce: Date.now() };
  } catch (e) {
    return toActionError(e);
  }
}

export async function provisionAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const { ctx } = await requireUser();
  let id: string;
  try {
    id = await provisionStaff(ctx, {
      email: s(fd, "email"),
      fullName: s(fd, "fullName"),
      region: s(fd, "region") || null,
      businessUnit: s(fd, "businessUnit") || null,
      role: s(fd, "role") || null,
    });
  } catch (e) {
    return toActionError(e);
  }
  redirect(`/admin/staff/${id}?created=1`);
}
export const grantRoleAction = async (_p: ActionState, fd: FormData) =>
  run(fd, (f, ctx) => grantRole(ctx, { staffId: s(f, "staffId"), role: s(f, "role"), region: s(f, "region") || null, businessUnit: s(f, "businessUnit") || null }), "Role granted.");
export const revokeRoleAction = async (_p: ActionState, fd: FormData) => run(fd, (f, ctx) => revokeRole(ctx, { staffId: s(f, "staffId"), role: s(f, "role") }), "Role revoked. Any open tasks under this role were moved to Assignment exceptions.");
export const unlockSignInAction = async (_p: ActionState, fd: FormData) => run(fd, (f, ctx) => unlockSignIn(ctx, s(f, "staffId")), "Sign-in unlocked.");
export const statusAction = async (_p: ActionState, fd: FormData) => run(fd, (f, ctx) => setStaffStatus(ctx, s(f, "staffId"), s(f, "status") === "SUSPENDED" ? "SUSPENDED" : "ACTIVE"), "Status updated.");
export const addMemberAction = async (_p: ActionState, fd: FormData) => run(fd, (f, ctx) => addGroupMember(ctx, s(f, "group"), s(f, "email")), "Recipient added.");
export const removeMemberAction = async (_p: ActionState, fd: FormData) => run(fd, (f, ctx) => removeGroupMember(ctx, s(f, "group"), s(f, "email")), "Recipient removed.");
export const assignTaskAction = async (_p: ActionState, fd: FormData) => run(fd, (f, ctx) => adminAssignTask(ctx, s(f, "taskId"), s(f, "staffId"), s(f, "note")), "Task assigned.");
export const createTemplateAction = async (_p: ActionState, fd: FormData) =>
  run(fd, async (f, ctx) => {
    await createTemplateVersion(ctx, { name: s(f, "name"), bodyHtml: String(f.get("bodyHtml") ?? ""), productionApproved: f.get("productionApproved") === "on", notes: s(f, "notes") });
  }, "Template version saved. Approve and activate it to use it for new documents.");
export const activateTemplateAction = async (_p: ActionState, fd: FormData) => run(fd, (f, ctx) => activateTemplate(ctx, s(f, "templateId")), "Template activated.");
export const scheduleAction = async (_p: ActionState, fd: FormData) =>
  run(fd, (f, ctx) =>
    updateMonthlySchedule(ctx, {
      enabled: f.get("enabled") === "on",
      dayOfMonth: Number(s(f, "dayOfMonth")),
      hour: Number(s(f, "hour")),
      minute: Number(s(f, "minute")),
      recipientIds: f.getAll("recipients").map(String),
    }), "Monthly schedule saved.");
export const retryOutboxAction = async (_p: ActionState, fd: FormData) =>
  run(fd, async (f, ctx) => {
    if (!(await isSuperAdmin(ctx.actor!.staffId))) throw new Error("forbidden");
    await retryOutbox(s(f, "outboxId"));
    await auditOutsideTx(ctx, { action: "EMAIL_RETRY_REQUESTED", actorRole: "SUPER_ADMIN", details: { outboxId: s(f, "outboxId") } });
  }, "Message re-queued.");
export const retryAllEmailsAction = async (_p: ActionState, fd: FormData) =>
  run(fd, async (_f, ctx) => {
    if (!(await isSuperAdmin(ctx.actor!.staffId))) throw new Error("forbidden");
    const n = await retryAllFailedEmails();
    await auditOutsideTx(ctx, { action: "EMAIL_RETRY_REQUESTED", actorRole: "SUPER_ADMIN", details: { all: true, count: n } });
    return `${n} email(s) put back in the queue. They are sent by the next background run.`;
  }, "Emails re-queued.");
export async function uploadTemplateAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const { ctx } = await requireUser();
  const file = fd.get("file");
  if (!(file instanceof File) || file.size === 0) return { ok: false, error: "Choose the .docx template file." };
  try {
    await createDocxTemplateVersion(ctx, {
      name: s(fd, "name"),
      applicantType: s(fd, "applicantType"),
      docType: s(fd, "docType") || "OFFER_LETTER",
      filename: file.name,
      data: Buffer.from(await file.arrayBuffer()),
      productionApproved: fd.get("productionApproved") === "on",
      notes: s(fd, "notes"),
    });
    return { ok: true, message: "Template version saved. Approve and activate it to use it for new documents.", nonce: Date.now() };
  } catch (e) {
    return toActionError(e);
  }
}
export const approveTemplateAction = async (_p: ActionState, fd: FormData) => run(fd, (f, ctx) => approveTemplate(ctx, s(f, "templateId")), "Template approved for production offers.");
export async function pricingSettingsAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const { ctx } = await requireUser();
  const eff = s(fd, "effectiveFrom");
  try {
    const r = await updatePricingSettings(ctx, {
      maxTenorMonths: Number(s(fd, "maxTenorMonths")),
      shortRatePercent: s(fd, "shortRatePercent"),
      longRatePercent: s(fd, "longRatePercent"),
      // datetime-local is Lagos wall-clock time (WAT, UTC+1)
      effectiveFrom: eff ? new Date(`${eff}:00+01:00`) : null,
      reason: s(fd, "reason"),
    });
    return { ok: true, message: `Pricing settings v${r.version} saved, effective ${r.effectiveFrom.toISOString()}. Existing assessments keep their snapshot.`, nonce: Date.now() };
  } catch (e) {
    return toActionError(e);
  }
}
export const signatoryAction = async (_p: ActionState, fd: FormData) =>
  run(fd, async (f, ctx) => {
    await updateSecondSignatory(ctx, { name: s(f, "name"), title: s(f, "title"), reason: s(f, "reason") });
  }, "Signatory saved. It applies to offer letters generated from now on; letters already generated are unchanged.");
export async function directoryImportAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const { ctx } = await requireUser();
  const file = fd.get("file");
  if (!(file instanceof File) || file.size === 0) return { ok: false, error: "Choose the directory file (.xlsx or .csv)." };
  const mode = s(fd, "mode") === "REPLACE" ? "REPLACE" : "MERGE";
  const intent = s(fd, "intent");
  try {
    const summary = await importDirectory(ctx, { filename: file.name, data: Buffer.from(await file.arrayBuffer()), mode, dryRun: intent !== "import" });
    return {
      ok: true,
      data: summary,
      message: summary.applied ? `Directory imported: ${summary.added} added, ${summary.updated} updated, ${summary.deactivated} deactivated.` : "Preview ready. Nothing has been saved yet.",
      nonce: Date.now(),
    };
  } catch (e) {
    return toActionError(e);
  }
}

export async function creditRulesAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const { ctx } = await requireUser();
  try {
    await updateCreditSettings(ctx, { minAcceptableScore: Number(s(fd, "minAcceptableScore")), scoreBasis: s(fd, "scoreBasis"), requireCreditHistory: fd.get("requireCreditHistory") === "on", reason: s(fd, "reason") });
    return { ok: true, message: "Credit rules saved. They apply to new credit checks; earlier results keep the rules version they were classified with.", nonce: Date.now() };
  } catch (e) {
    return toActionError(e);
  }
}
