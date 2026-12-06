import type { PlaceSummary } from "../api";
import { fmtCount } from "../api";
import { VERDICT_META, VERDICTS, NO_VERDICT, type Verdict } from "../verdict";
import { t } from "../i18n";

export function VerdictPill({ verdict, size = "md" }: { verdict: Verdict | null; size?: "sm" | "md" }) {
  const m = verdict ? VERDICT_META[verdict] : NO_VERDICT;
  return (
    <span className={`pill pill-${size}`} style={{ "--c": m.color } as React.CSSProperties}>
      <span aria-hidden>{m.emoji}</span>
      {m.label}
    </span>
  );
}

export function ExternalRatings({ place, compact }: { place: Pick<PlaceSummary, "google_rating" | "google_count" | "google_url" | "tabelog_rating" | "tabelog_count" | "tabelog_url">; compact?: boolean }) {
  const g = place.google_rating;
  const tl = place.tabelog_rating;
  if (compact) {
    return (
      <span className="ext-compact">
        {g != null && (
          <span className="ext-g">
            <b>G</b> {g.toFixed(1)}
          </span>
        )}
        {tl != null && (
          <span className="ext-t">
            <b>食</b> {tl.toFixed(2)}
          </span>
        )}
      </span>
    );
  }
  return (
    <div className="ext">
      <a className={`ext-card google ${place.google_url ? "" : "disabled"}`} href={place.google_url ?? undefined} target="_blank" rel="noreferrer">
        <span className="ext-brand">Google</span>
        {g != null ? (
          <span className="ext-score">
            <span className="star">★</span>
            {g.toFixed(1)}
            <small>{fmtCount(place.google_count)}</small>
          </span>
        ) : (
          <span className="ext-none">{place.google_url ? t("暂无评分") : t("未关联")}</span>
        )}
      </a>
      <a className={`ext-card tabelog ${place.tabelog_url ? "" : "disabled"}`} href={place.tabelog_url ?? undefined} target="_blank" rel="noreferrer">
        <span className="ext-brand">食べログ</span>
        {tl != null ? (
          <span className="ext-score">
            {tl.toFixed(2)}
            <small>{fmtCount(place.tabelog_count)}</small>
          </span>
        ) : (
          <span className="ext-none">{place.tabelog_url ? t("暂无评分") : t("未关联")}</span>
        )}
      </a>
    </div>
  );
}

export function VerdictBar({ counts }: { counts: Record<Verdict, number> }) {
  const total = VERDICTS.reduce((s, v) => s + counts[v], 0);
  if (!total) return null;
  return (
    <div className="vbar">
      <div className="vbar-track">
        {VERDICTS.filter((v) => counts[v]).map((v) => (
          <span key={v} style={{ flex: counts[v], background: VERDICT_META[v].color }} title={`${VERDICT_META[v].label} ${counts[v]}`} />
        ))}
      </div>
      <div className="vbar-legend">
        {VERDICTS.map((v) => (
          <span key={v} className={counts[v] ? "" : "zero"}>
            {VERDICT_META[v].emoji} {VERDICT_META[v].label} <b>{counts[v]}</b>
          </span>
        ))}
      </div>
    </div>
  );
}

export function Avatar({ user, size = 32 }: { user: { name: string; avatar_url: string | null }; size?: number }) {
  const initials = user.name.trim().slice(0, 1).toUpperCase();
  const hue = [...user.name].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 360, 7);
  return user.avatar_url ? (
    <img className="avatar" src={user.avatar_url} alt="" width={size} height={size} referrerPolicy="no-referrer" />
  ) : (
    <span className="avatar" style={{ width: size, height: size, background: `hsl(${hue} 45% 55%)`, fontSize: size * 0.45 }}>
      {initials}
    </span>
  );
}
