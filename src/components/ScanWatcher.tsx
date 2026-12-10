"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

/**
 * While uploads on this request are still being scanned, checks every 2 seconds (for up to
 * 3 minutes) and refreshes the page as soon as a result arrives, so cleared files appear without
 * a reload. The check does not extend the 5-minute inactivity sign-out.
 */
export function ScanWatcher({ appId, pendingIds }: { appId: string; pendingIds: string[] }) {
  const router = useRouter();
  const [rejected, setRejected] = useState(0);
  const key = pendingIds.join(",");
  useEffect(() => {
    if (!key) return;
    const pending = new Set(key.split(","));
    const started = Date.now();
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      if (stopped) return;
      try {
        const r = await fetch(`/api/documents/scan-status?app=${appId}`, { cache: "no-store" });
        if (r.ok) {
          const body = (await r.json()) as { docs: { id: string; status: string }[] };
          const done = body.docs.filter((d) => pending.has(d.id) && d.status !== "QUARANTINED");
          if (done.length) {
            const bad = done.filter((d) => d.status === "REJECTED").length;
            if (bad) setRejected((n) => n + bad);
            router.refresh();
            return;
          }
        } else if (r.status === 401 || r.status === 403) return;
      } catch {
        // network blip: try again on the next tick
      }
      if (Date.now() - started < 180_000) timer = setTimeout(tick, 2000);
    };
    timer = setTimeout(tick, 1500);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [appId, key, router]);
  if (!rejected) return null;
  return (
    <div className="alert alert-error" role="alert">
      {rejected === 1 ? "An uploaded file failed the virus scan" : `${rejected} uploaded files failed the virus scan`} and will not be used. Check the file and upload it again.
    </div>
  );
}
