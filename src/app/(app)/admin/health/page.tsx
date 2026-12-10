import Link from "next/link";
import { AlertTriangle, CheckCircle2, XCircle } from "lucide-react";
import { requireSuperAdmin } from "../guard";
import { PageHeader } from "@/components/PageHeader";
import { formatLagos } from "@/server/time";
import { systemHealth, type Level } from "@/server/jobs/health";
import { RetryAllEmailsButton } from "../AdminForms";

export const metadata = { title: "System health" };
export const dynamic = "force-dynamic";

const BADGE: Record<Level, { cls: string; label: string }> = {
  ok: { cls: "badge-green", label: "Working" },
  warn: { cls: "badge-warn", label: "Needs attention" },
  fail: { cls: "badge-red", label: "Not working" },
};
function LevelIcon({ level }: { level: Level }) {
  const I = level === "ok" ? CheckCircle2 : level === "warn" ? AlertTriangle : XCircle;
  return <I className="icon" aria-hidden="true" />;
}

export default async function HealthPage() {
  await requireSuperAdmin();
  const h = await systemHealth();
  const banner =
    h.level === "ok"
      ? { cls: "alert-success", text: "Everything is working." }
      : h.level === "warn"
        ? { cls: "alert-warn", text: "WakeelBoost is working, but something needs attention." }
        : { cls: "alert-error", text: "Something is not working. See the items marked Not working." };
  return (
    <>
      <PageHeader eyebrow="Administration" title="System health" intro={`Background run, emails, virus scanning and settings. Checked ${formatLagos(h.checkedAt)}; reload the page to check again.`} />
      <div className={`alert ${banner.cls}`} role="status" style={{ marginBottom: 16 }}>
        <LevelIcon level={h.level} /> {banner.text}
      </div>
      {h.checks.map((c) => (
        <section key={c.key} className="card" aria-labelledby={`h-${c.key}`}>
          <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
            <h2 id={`h-${c.key}`} style={{ margin: 0 }}>{c.title}</h2>
            <span className={`badge ${BADGE[c.level].cls}`}><LevelIcon level={c.level} />{BADGE[c.level].label}</span>
          </div>
          <p style={{ marginBottom: c.fix ? 4 : 12 }}>{c.summary}</p>
          {c.fix && <p className="small"><strong>What to do:</strong> {c.fix}</p>}
          {c.facts.length > 0 && (
            <table className="kv">
              <tbody>
                {c.facts.map((f) => (
                  <tr key={f.label}><th scope="row">{f.label}</th><td style={{ overflowWrap: "anywhere" }}>{f.value}</td></tr>
                ))}
              </tbody>
            </table>
          )}
          <div className="row" style={{ marginTop: 8 }}>
            {c.key === "email" && h.failedEmails > 0 && <RetryAllEmailsButton count={h.failedEmails} />}
            {c.href && <Link className="btn btn-sm" href={c.href}>Open email delivery</Link>}
          </div>
        </section>
      ))}
      <section className="card" aria-labelledby="h-settings">
        <h2 id="h-settings">Settings</h2>
        <p className="small muted">Shows only whether each setting is present. Secret values are never shown.</p>
        <div className="table-wrap">
          <table className="data responsive">
            <thead><tr><th>Setting</th><th>Value</th><th>Status</th></tr></thead>
            <tbody>
              {h.settings.map((s) => (
                <tr key={s.label}>
                  <td>{s.label}</td>
                  <td className="small" style={{ overflowWrap: "anywhere" }}>{s.value}{s.note && <div className="muted">{s.note}</div>}</td>
                  <td><span className={`badge ${BADGE[s.level].cls}`}>{s.level === "ok" ? "OK" : BADGE[s.level].label}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
