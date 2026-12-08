import type { PlaceSummary } from "../api";
import { Pic } from "./Pic";
import { timeAgo } from "../api";
import { navigate } from "../router";
import { VERDICT_META, NO_VERDICT, WANT } from "../verdict";
import { ExternalRatings, VerdictPill } from "./Ratings";
import { t } from "../i18n";
import { ExtImg } from "./ExtImg";
import type { SortMode } from "../filtering";

export function PlaceCard({ p, meId }: { p: PlaceSummary; meId?: number | null }) {
  const m = p.verdict ? VERDICT_META[p.verdict] : NO_VERDICT;
  const iWant = meId != null && p.want_by.includes(meId);
  return (
    <button className="card" onClick={() => navigate(`/p/${p.id}`)}>
      <div className="card-thumb" style={{ "--c": m.color } as React.CSSProperties}>
        {/* Tabelog's photo of the shop first; friends' latest photo if there's none or it fails */}
        <ExtImg
          src={p.tabelog_image}
          fallback={p.cover ? <Pic src={p.cover} alt={p.cover_alt} loading="lazy" /> : <span>{m.emoji}</span>}
        />
      </div>
      <div className="card-body">
        <div className="card-title">
          <span className="name">{p.name}</span>
          {iWant && (
            <span className="want-mark" title={t("我想吃")} aria-label={t("我想吃")}>
              {WANT.emoji}
            </span>
          )}
        </div>
        <div className="card-meta">
          {[p.genre, p.area].filter(Boolean).join(" · ") || "　"}
        </div>
        <div className="card-foot">
          {p.verdict || !p.want_by.length ? <VerdictPill verdict={p.verdict} size="sm" /> : <WantPill n={p.want_by.length} />}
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

/** For places nobody has rated yet: how many friends want to go */
export function WantPill({ n }: { n: number }) {
  return (
    <span className="pill pill-sm" style={{ "--c": WANT.color } as React.CSSProperties}>
      <span aria-hidden>{WANT.emoji}</span>
      {t("{n} 人想吃", { n })}
    </span>
  );
}

export function PlaceList({
  places,
  total,
  filtered,
  wantOnly,
  meId,
  sort,
  onSort,
  inView,
  onInView,
}: {
  places: PlaceSummary[];
  total: number;
  filtered: boolean;
  /** The 我想吃 filter is on */
  wantOnly: boolean;
  meId: number | null;
  sort: SortMode;
  onSort(s: SortMode): void;
  inView: boolean;
  onInView(): void;
}) {
  return (
    <div className="list">
      <div className="list-head">
        <div className={`sort-seg ${sort}`} role="tablist" aria-label={t("排序")}>
          <i className="sort-thumb" aria-hidden />
          <button role="tab" aria-selected={sort === "top"} onClick={() => onSort("top")}>
            {t("🔥 安利榜")}
          </button>
          <button role="tab" aria-selected={sort === "recent"} onClick={() => onSort("recent")}>
            {t("🕒 最新")}
          </button>
        </div>
        <div className="list-tools">
          <button
            className={`view-toggle ${inView ? "on" : ""}`}
            aria-pressed={inView}
            onClick={onInView}
            title={t("只看地图范围内的店")}
            aria-label={t("只看地图范围内的店")}
          >
            <FrameIcon />
          </button>
          <span className="muted small">{t("{n} 家", { n: filtered ? `${places.length} / ${total}` : total })}</span>
        </div>
      </div>
      {places.length === 0 ? (
        <div className="empty">
          <div className="empty-emoji">{inView && total > 0 ? "🗺️" : wantOnly ? WANT.emoji : "🍜"}</div>
          {total === 0 ? (
            <>
              <p>{t("还没有人记录吃过的店")}</p>
              <button className="btn primary" onClick={() => navigate("/add")}>
                {t("记第一家")}
              </button>
            </>
          ) : inView ? (
            <>
              <p>{t("地图范围内没有店")}</p>
              <button className="btn" onClick={onInView}>
                {t("显示全部")}
              </button>
            </>
          ) : wantOnly ? (
            <>
              <p>{t("想吃清单还是空的")}</p>
              <p className="muted small">{t("在店铺页点「🤤 想吃」，或者记一家还没吃过的店")}</p>
              <button className="btn primary" onClick={() => navigate("/add")}>
                {t("记一家想吃的")}
              </button>
            </>
          ) : (
            <p>{t("没有符合条件的店")}</p>
          )}
        </div>
      ) : (
        places.map((p) => <PlaceCard key={p.id} p={p} meId={meId} />)
      )}
    </div>
  );
}

/** Viewfinder corners: "what's on the map" */
function FrameIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M4 9V5a1 1 0 0 1 1-1h4" />
      <path d="M15 4h4a1 1 0 0 1 1 1v4" />
      <path d="M20 15v4a1 1 0 0 1-1 1h-4" />
      <path d="M9 20H5a1 1 0 0 1-1-1v-4" />
      <circle cx="12" cy="12" r="2.2" />
    </svg>
  );
}
