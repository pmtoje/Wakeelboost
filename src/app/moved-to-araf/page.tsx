import { ArrowRight, CheckCircle2, Bookmark, Route } from "lucide-react";
import { AuthScene } from "@/components/Brand";
import { config } from "@/server/config";
import { currentTheme } from "../_lib/theme";

export const metadata = { title: "WakeelBoost has moved to ARAF" };

/**
 * Retirement notice: WakeelBoost is closing and everything now lives in ARAF. Public (no sign-in).
 * Nothing links or redirects here yet; that is a separate step.
 */
export default async function MovedToAraf() {
  const url = config.arafUrl;
  const host = url.replace(/^https?:\/\//, "").replace(/\/$/, "");
  return (
    <AuthScene theme={await currentTheme()}>
      <p className="move-eyebrow">WakeelBoost is being retired</p>
      <h1 className="auth-h1-sm">
        WakeelBoost has moved to <span>ARAF</span>
      </h1>
      <p className="lede move-lede">
        As the year closes, WakeelBoost is shutting down. Everything you worked on here is already in ARAF, so you can carry on there.
      </p>
      <a className="auth-continue move-cta" href={url}>
        <span>Go to {host}</span>
        <ArrowRight className="icon" aria-hidden="true" />
      </a>
      <ul className="move-points">
        <li>
          <CheckCircle2 className="icon" aria-hidden="true" />
          <span>
            <strong>Nothing to move.</strong> Your requests, documents and history are already in ARAF.
          </span>
        </li>
        <li>
          <Bookmark className="icon" aria-hidden="true" />
          <span>
            <strong>Update your bookmarks</strong> to {host}.
          </span>
        </li>
        <li>
          <Route className="icon" aria-hidden="true" />
          <span>
            <strong>Soon this address will take you to ARAF</strong> automatically.
          </span>
        </li>
      </ul>
    </AuthScene>
  );
}
