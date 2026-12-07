import type { PlaceSummary } from "../api";
import { timeAgo } from "../api";
import { navigate } from "../router";
import { VERDICT_META, NO_VERDICT } from "../verdict";
import { ExternalRatings, VerdictPill } from "./Ratings";
import { t } from "../i18n";
import { ExtImg } from "./ExtImg";

export function PlaceCard({ p }: { p: PlaceSummary }) {
  const m = p.verdict ? VERDICT_META[p.verdict] : NO_VERDICT;
  return (
    <button className="card" onClick={() => navigate(`/p/${p.id}`)}>
      <div className="card-thumb" style={{ "--c": m.color } as React.CSSProperties}>
        {/* Tabelog's photo of the shop first; friends' latest photo if there's none or it fails */}
        <ExtImg
          src={p.tabelog_image}
          fallback={p.cover ? <img src={p.cover} alt="" loading="lazy" /> : <span>{m.emoji}</span>}
        />
      </div>
      <div className="card-body">
        <div className="card-title">
          <span className="name">{p.name}</span>
        </div>
        <div className="card-meta">
          {[p.genre, p.area].filter(Boolean).join(" · ") || "　"}
        </div>
        <div className="card-foot">
          <VerdictPill verdict={p.verdict} size="sm" />
          <ExternalRatings place={p} compact />
          <span className="muted small grow-right">
            {p.review_count ? t("{n} 条", { n: p.review_count }) + " · " : ""}
            {timeAgo(p.last_activity)}
          </span>
        </div>
      </div>
    </button>
  );
}

export function PlaceList({ places, total, filtered }: { places: PlaceSummary[]; total: number; filtered: boolean }) {
  return (
    <div className="list">
      <div className="list-head">
        <h2>{filtered ? t("筛选结果") : t("最近动态")}</h2>
        <span className="muted">{t("{n} 家", { n: filtered ? `${places.length} / ${total}` : total })}</span>
      </div>
      {places.length === 0 ? (
        <div className="empty">
          <div className="empty-emoji">🍜</div>
          {total === 0 ? (
            <>
              <p>{t("还没有人记录吃过的店")}</p>
              <button className="btn primary" onClick={() => navigate("/add")}>
                {t("记第一家")}
              </button>
            </>
          ) : (
            <p>{t("没有符合条件的店")}</p>
          )}
        </div>
      ) : (
        places.map((p) => <PlaceCard key={p.id} p={p} />)
      )}
    </div>
  );
}
