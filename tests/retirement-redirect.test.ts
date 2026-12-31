import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { middleware, retirementRoute, RETIREMENT_PAGE } from "@/middleware";

const at = (path: string, method = "GET") => middleware(new NextRequest(`https://wakeelboost.example.ng${path}`, { method }));

describe("WakeelBoost retirement: everyone goes to the ARAF notice", () => {
  it("sends every page, signed in or not, to the notice", () => {
    for (const p of ["/", "/sign-in", "/sign-in/verify", "/queue", "/requests/9fbe5bb8-0e87-430a-ae32-3adf49a7d0c9", "/requests/new", "/admin/health", "/oversight", "/session-expired", "/anything-else"]) {
      expect(retirementRoute(p), p).toBe("notice");
      const r = at(`${p}?task=1`);
      expect(r.status, p).toBe(307);
      expect(r.headers.get("location"), p).toBe(`https://wakeelboost.example.ng${RETIREMENT_PAGE}`);
      expect(r.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("turns a form post from a tab left open into a plain visit to the notice", () => {
    const r = at("/requests/abc/edit", "POST");
    expect(r.status).toBe(303);
    expect(r.headers.get("location")).toMatch(/\/moved-to-araf$/);
  });

  it("still serves the notice itself and the files it needs", () => {
    for (const p of [RETIREMENT_PAGE, "/_next/static/chunks/app.js", "/images/wakeel-merchant-1080.jpg", "/brand/altbank-logo-on-dark.png", "/icon.svg", "/favicon.ico"]) {
      expect(retirementRoute(p), p).toBe("pass");
    }
    expect(at(RETIREMENT_PAGE).status).toBe(200);
  });

  it("keeps the scheduled background run going; other APIs answer 410 Gone", async () => {
    expect(retirementRoute("/api/cron/worker")).toBe("pass");
    for (const p of ["/api/documents/upload", "/api/documents/scan-status", "/api/session/status", "/api/reports/export"]) {
      const r = at(p, p.endsWith("upload") ? "POST" : "GET");
      expect(r.status, p).toBe(410);
      expect((await r.json()).error).toMatch(/moved to ARAF/);
    }
  });

  it("can be turned off with RETIREMENT_REDIRECT=off", () => {
    expect(retirementRoute("/queue", { RETIREMENT_REDIRECT: "off" })).toBe("pass");
    expect(retirementRoute("/api/documents/upload", { RETIREMENT_REDIRECT: "off" })).toBe("pass");
  });
});
