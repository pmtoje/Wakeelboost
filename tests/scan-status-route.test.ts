import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The route reads the session cookie and request headers through next/headers.
let cookieToken: string | null = null;
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => (cookieToken ? { value: cookieToken } : undefined) }),
  headers: async () => new Headers(),
}));

import { db, withTx } from "@/server/db";
import { NAIRA } from "@/server/money";
import { createSession } from "@/server/auth/session";
import { uploadDocument } from "@/server/domain/documents";
import { GUARDDUTY_TAG, GuardDutyS3Scanner, setDocumentScanner } from "@/server/storage/scanner";
import { act, createSubmittedCase, ctxFor, makePdf } from "@/server/demo/scenario";
import { resetDb } from "./helpers";
import { GET } from "@/app/api/documents/scan-status/route";

const tags = new Map<string, string>();
beforeEach(async () => {
  await resetDb();
  tags.clear();
  cookieToken = null;
});
afterEach(() => setDocumentScanner(null));

async function signIn(email: string) {
  const ctx = await ctxFor(email);
  const s = await withTx((tx) => createSession(tx, ctx, ctx.actor!.staffId, null));
  cookieToken = s.token;
  return s.sessionId;
}
const call = (appId: string) => GET(new Request(`http://localhost/api/documents/scan-status?app=${appId}`));

describe("scan status check used by the page while a file is scanning", () => {
  it("releases the file as soon as AWS has a result, without extending the inactivity sign-out", async () => {
    const id = await createSubmittedCase({ initiator: "RM", amountKobo: NAIRA(1_000) });
    await act(id, "RETURN", { reason: "more docs" });
    setDocumentScanner(new GuardDutyS3Scanner(async (key): Promise<Record<string, string>> => (tags.get(key) ? { [GUARDDUTY_TAG]: tags.get(key)! } : {})));
    const rm = await ctxFor("rm.ade@altbank.ng");
    const r = await uploadDocument(rm, { applicationId: id, category: "SUPPORTING", filename: "s.pdf", data: makePdf("s") });

    const sessionId = await signIn("rm.ade@altbank.ng");
    const before = (await db.query("SELECT last_activity_at FROM sessions WHERE id = $1", [sessionId])).rows[0].last_activity_at;

    let body = await (await call(id)).json();
    expect(body.docs.find((d: { id: string }) => d.id === r.id).status).toBe("QUARANTINED");

    const key = (await db.query("SELECT storage_key FROM documents WHERE id = $1", [r.id])).rows[0].storage_key;
    tags.set(key, "NO_THREATS_FOUND");
    body = await (await call(id)).json();
    expect(body.docs.find((d: { id: string }) => d.id === r.id).status).toBe("CLEAN");
    expect(JSON.stringify(body)).not.toMatch(/s\.pdf|storage|key/i); // ids and statuses only

    const after = (await db.query("SELECT last_activity_at FROM sessions WHERE id = $1", [sessionId])).rows[0].last_activity_at;
    expect(after.getTime()).toBe(before.getTime());
  });

  it("answers only signed-in officers who can view the request", async () => {
    const id = await createSubmittedCase({ initiator: "RM", amountKobo: NAIRA(1_000) });
    expect((await call(id)).status).toBe(401);
    expect((await call("not-a-request")).status).toBe(400);
    // An officer with no part in this request
    await signIn("pm@altbank.ng");
    expect((await call(id)).status).toBe(403);
  });
});
