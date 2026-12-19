import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { PlaceSummary, VirtualAccount } from "../api";
import { Pic } from "./Pic";
import { timeAgo } from "../api";
import { navigate } from "../router";
import { VERDICT_META, NO_VERDICT, WANT } from "../verdict";
import { Avatar, ExternalRatings, VerdictPill } from "./Ratings";
import { t } from "../i18n";
import { ExtImg } from "./ExtImg";
import { ALL, FRIENDS, type Scope, type SortMode } from "../filtering";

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
            <span className="want-mark" title={t("想吃")} aria-label={t("想吃")}>
              {WANT.emoji}
            </span>
          )}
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

export function PlaceList({
  places,
  total,
  filtered,
  allPlaces,
  accounts,
  scope,
  onScope,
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
  /** Every place, for the list switcher's counts */
  allPlaces: PlaceSummary[];
  accounts: VirtualAccount[];
  /** Which list: 小众点评 (friends), a virtual account's, or all */
  scope: Scope;
  onScope(s: Scope): void;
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
          {accounts.length > 0 ? (
            <ListSwitch
              count={t("{n} 家", { n: filtered ? `${places.length} / ${total}` : total })}
              allPlaces={allPlaces}
              accounts={accounts}
              scope={scope}
              onScope={onScope}
            />
          ) : (
            <span className="muted small">{t("{n} 家", { n: filtered ? `${places.length} / ${total}` : total })}</span>
          )}
        </div>
      </div>
      {places.length === 0 ? (
        <div className="empty">
          <div className="empty-emoji">{inView && total > 0 ? "🗺️" : wantOnly ? WANT.emoji : "🍜"}</div>
          {total === 0 && scope !== FRIENDS ? (
            <p>{t("这份清单里还没有店")}</p>
          ) : total === 0 ? (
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
              <p className="muted small">{t("在店铺页点 🤤 加进来")}</p>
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

/**
 * Which list the map and the list show, folded into the place count: "🍚 小众点评 · 241 家 ⌄".
 * Opens a small menu: the friends' own list, each virtual account's, and everything.
 */
function ListSwitch({
  count,
  allPlaces,
  accounts,
  scope,
  onScope,
}: {
  count: string;
  allPlaces: PlaceSummary[];
  accounts: VirtualAccount[];
  scope: Scope;
  onScope(s: Scope): void;
}) {
  const [open, setOpen] = useState(false);
  // The menu lives in <body> (the panel clips its overflow), placed under the button, or above
  // it when there's no room below (the phone sheet at its lowest)
  const [pos, setPos] = useState<{ right: number; top?: number; bottom?: number }>({ right: 0 });
  const root = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) =>
      !root.current?.contains(e.target as Node) && !menu.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    const close = () => setOpen(false);
    addEventListener("pointerdown", away);
    addEventListener("keydown", esc, true);
    addEventListener("resize", close);
    return () => {
      removeEventListener("pointerdown", away);
      removeEventListener("keydown", esc, true);
      removeEventListener("resize", close);
    };
  }, [open]);

  const current = accounts.find((a) => String(a.id) === scope);
  const options: { id: Scope; name: string; sub: string; icon: React.ReactNode; n: number }[] = [
    { id: FRIENDS, name: t("小众点评"), sub: t("群友吃过、想吃的店"), icon: <span className="ls-glyph">🍚</span>, n: allPlaces.filter((p) => p.friend).length },
    ...accounts.map((a) => ({
      id: String(a.id),
      name: a.name,
      sub: a.bio ?? "",
      icon: <Avatar user={a} size={30} />,
      n: allPlaces.filter((p) => String(a.id) in p.from).length,
    })),
    {
      id: ALL,
      name: t("全部"),
      sub: t("所有清单合在一起"),
      icon: <span className="ls-glyph">🌐</span>,
      n: allPlaces.filter((p) => p.friend || Object.keys(p.from).length > 0).length,
    },
  ];
  const pick = (id: Scope) => {
    setOpen(false);
    if (id !== scope) onScope(id);
  };

  return (
    <div className="list-switch" ref={root}>
      <button
        className={`ls-btn ${scope !== FRIENDS ? "other" : ""} ${open ? "open" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          const r = root.current!.getBoundingClientRect();
          const right = innerWidth - r.right;
          const up = innerHeight - r.bottom < 40 + 58 * (accounts.length + 2);
          setPos(up ? { right, bottom: innerHeight - r.top + 8 } : { right, top: r.bottom + 8 });
          setOpen((x) => !x);
        }}
        title={t("切换清单")}
      >
        {current ? <Avatar user={current} size={18} /> : <span aria-hidden>{scope === ALL ? "🌐" : "🍚"}</span>}
        <span className="ls-name">{current ? current.name : scope === ALL ? t("全部") : t("小众点评")}</span>
        <span className="ls-count">{count}</span>
        <svg className="ls-caret" width="10" height="10" viewBox="0 0 10 10" aria-hidden>
          <path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open &&
        createPortal(
        <div ref={menu} className={`ls-menu glass-strong ${pos.bottom !== undefined ? "ls-up" : ""}`} style={pos} role="menu">
          {options.map((o, i) => (
            <button
              key={o.id}
              role="menuitemradio"
              aria-checked={o.id === scope}
              className={`ls-item ${o.id === scope ? "on" : ""} ${i === 1 || (i === options.length - 1 && i > 0) ? "sep" : ""}`}
              style={{ "--i": i } as React.CSSProperties}
              onClick={() => pick(o.id)}
            >
              <span className="ls-icon">{o.icon}</span>
              <span className="ls-text">
                <span className="ls-title">{o.name}</span>
                {o.sub && <span className="ls-sub">{o.sub}</span>}
              </span>
              <span className="ls-n">{o.n}</span>
              <span className="ls-check" aria-hidden>
                {o.id === scope ? "✓" : ""}
              </span>
            </button>
          ))}
        </div>,
          document.body,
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
