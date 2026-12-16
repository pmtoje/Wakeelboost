import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { baseCtx } from "../../../_lib/auth";
import { lookupSession, SESSION_COOKIE } from "@/server/auth/session";
import { db } from "@/server/db";
import { caseAccess } from "@/server/domain/access";
import { refreshPendingScans } from "@/server/domain/documents";

/**
 * Background polling while uploads are being scanned: picks up the scan result and reports each
 * file's status (ids and statuses only). Like /api/session/status it does NOT extend the
 * inactivity window, and only officers who can view the request get an answer.
 */
export async function GET(req: Request) {
  const appId = new URL(req.url).searchParams.get("app") ?? "";
  if (!/^[0-9a-f-]{36}$/.test(appId)) return NextResponse.json({ ok: false }, { status: 400 });
  const ctx = await baseCtx();
  const s = await lookupSession((await cookies()).get(SESSION_COOKIE)?.value, ctx, { touch: false });
  if (s.status !== "ok") return NextResponse.json({ ok: false }, { status: 401 });
  if (!(await caseAccess(db, s.session.staffId, appId)).canView) return NextResponse.json({ ok: false }, { status: 403 });
  await refreshPendingScans(appId, ctx.now);
  const docs = (
    await db.query<{ id: string; scan_status: string }>("SELECT id, scan_status FROM documents WHERE application_id = $1 AND purged_at IS NULL", [appId])
  ).rows;
  return NextResponse.json({ ok: true, docs: docs.map((d) => ({ id: d.id, status: d.scan_status })) }, { headers: { "Cache-Control": "no-store" } });
}
