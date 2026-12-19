import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, loginUrl, type Access, type PlaceDetail, type PlaceSummary, type User, type VirtualAccount } from "./api";
import { MapView, type MapApi, type ViewBounds } from "./MapView";
import { navigate, parsePath, usePath } from "./router";
import { VERDICT_META, NO_VERDICT } from "./verdict";
import { FRIENDS, applyFilters, inBounds, pickRandom, projectScope, sortPlaces, type Filters, type SortMode } from "./filtering";
import { TopBar } from "./components/TopBar";
import { PlaceList } from "./components/PlaceList";
import { PlacePanel } from "./components/PlacePanel";
import { ReviewComposer } from "./components/ReviewComposer";
import { AddPlace } from "./components/AddPlace";
import { Settings } from "./components/Settings";
import { Avatar } from "./components/Ratings";
import { LoginGate, PendingNotice } from "./components/Access";
import { t } from "./i18n";
import { LangSwitch } from "./components/LangSwitch";

function useMedia(q: string) {
  const [m, setM] = useState(() => matchMedia(q).matches);
  useEffect(() => {
    const mq = matchMedia(q);
    const on = () => setM(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [q]);
  return m;
}

type Sheet = "peek" | "half" | "full";

/* Desktop side panel: grows with the window, and can be dragged wider / narrower by its edge */
const PANEL_KEY = "gohan.panelW";
const autoPanelW = (win: number) => Math.round(Math.min(720, Math.max(400, win * 0.3)));
const clampPanelW = (w: number, win: number) => Math.round(Math.min(Math.max(340, w), Math.max(400, win * 0.65)));

function usePanelWidth() {
  const [win, setWin] = useState(() => innerWidth);
  const [saved, setSaved] = useState<number | null>(() => Number(localStorage.getItem(PANEL_KEY)) || null);
  const [drag, setDrag] = useState<number | null>(null);
  useEffect(() => {
    const on = () => setWin(innerWidth);
    addEventListener("resize", on);
    return () => removeEventListener("resize", on);
  }, []);
  const width = saved ? clampPanelW(saved, win) : autoPanelW(win);
  return {
    /** What the panel shows (follows the pointer while dragging) */
    live: drag ?? width,
    /** Settled width, for the map padding */
    width,
    resizing: drag !== null,
    handle: {
      onPointerDown(e: React.PointerEvent) {
        e.preventDefault();
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
        setDrag(width);
      },
      onPointerMove(e: React.PointerEvent) {
        if (drag !== null) setDrag(clampPanelW(e.clientX - 16, innerWidth));
      },
      onPointerUp() {
        if (drag === null) return;
        setSaved(drag);
        localStorage.setItem(PANEL_KEY, String(drag));
        setDrag(null);
      },
      onDoubleClick() {
        setSaved(null);
        localStorage.removeItem(PANEL_KEY);
      },
    },
  };
}

export function App() {
  const path = usePath();
  const route = parsePath(path);
  const mobile = useMedia("(max-width: 760px)");
  const panelW = usePanelWidth();

  const [me, setMe] = useState<User | null>(null);
  const [access, setAccess] = useState<Access | null>(null);
  const [requestNote, setRequestNote] = useState<string | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  const [canView, setCanView] = useState<boolean | null>(null);
  const [features, setFeatures] = useState({ google: false, devLogin: false, openMode: true });
  const [allPlaces, setPlaces] = useState<PlaceSummary[] | null>(null);
  const [accounts, setAccounts] = useState<VirtualAccount[]>([]);
  const [version, setVersion] = useState(0);
  // Opens on the friends' own list (小众点评); 网络来源 are one switch away
  const [filters, setFiltersState] = useState<Filters>({ scope: FRIENDS, query: "", verdict: null, area: null, genre: null, want: false });
  const [slot, setSlot] = useState<{ name: string; emoji: string; color: string; step: number; done: boolean } | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [picking, setPicking] = useState<((c: { lat: number; lng: number } | null) => void) | null>(null);
  const [sheet, setSheet] = useState<Sheet>("peek");
  const [panelOpen, setPanelOpen] = useState(true);
  const [placeName, setPlaceName] = useState<Record<string, string>>({});
  const mapApi = useRef<MapApi | null>(null);
  const fitted = useRef(false);

  const toast = useCallback((m: string) => {
    setToastMsg(m);
    clearTimeout((toast as any)._t);
    (toast as any)._t = setTimeout(() => setToastMsg(null), 2600);
  }, []);

  const loadPlaces = useCallback(
    () =>
      api.places().then((r) => {
        setPlaces(r.places);
        setAccounts(r.accounts ?? []);
      }),
    [],
  );
  const changed = useCallback(() => {
    loadPlaces();
    setVersion((v) => v + 1);
  }, [loadPlaces]);

  const refreshMe = useCallback(async () => {
    const r = await api.me();
    setMe(r.user);
    setAccess(r.access);
    setRequestNote(r.request?.note ?? null);
    setFeatures(r.features);
    setCanView(r.canView);
    if (r.access?.admin) {
      api.members().then(
        (m) => setPendingCount(m.members.filter((x) => x.approval === "pending" && !x.in_group && !x.whitelisted).length),
        () => {},
      );
    }
  }, []);
  const canPost = access?.status === "ok";

  useEffect(() => {
    refreshMe();
  }, [refreshMe]);

  // Only fetch data the viewer is allowed to see (members-only mode)
  useEffect(() => {
    if (canView === null) return;
    if (canView) loadPlaces().catch(() => setPlaces([]));
    else setPlaces([]);
  }, [canView, loadPlaces]);

  // Waiting for approval: pick it up as soon as the user comes back to the tab
  useEffect(() => {
    if (!me || canPost) return;
    const on = () => document.visibilityState === "visible" && refreshMe();
    document.addEventListener("visibilitychange", on);
    const timer = setInterval(on, 60000);
    return () => {
      document.removeEventListener("visibilitychange", on);
      clearInterval(timer);
    };
  }, [me, canPost, refreshMe]);

  // Keyboard: "/" to search, Esc to go back
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement).closest("input,textarea");
      if (e.key === "Escape" && !typing && !document.querySelector(".lightbox")) navigate("/");
    };
    addEventListener("keydown", on);
    return () => removeEventListener("keydown", on);
  }, []);

  const meId = me?.id ?? null;
  // An account that was deleted meanwhile falls back to the friends' list
  const scope = filters.scope === FRIENDS || filters.scope === "all" || accounts.some((a) => String(a.id) === filters.scope) ? filters.scope : FRIENDS;
  /** The current list (小众点评 / a virtual account's / all), with verdicts as that list sees them */
  const places = useMemo(() => (allPlaces ? projectScope(allPlaces, scope) : null), [allPlaces, scope]);
  const filtered = useMemo(() => (places ? applyFilters(places, filters, meId) : []), [places, filters, meId]);

  // Home list: 安利榜 (best rated first, the default) or 最新; optionally only what the map shows
  const [sort, setSortState] = useState<SortMode>(() => (localStorage.getItem("gohan.sort") === "recent" ? "recent" : "top"));
  const setSort = (s: SortMode) => {
    setSortState(s);
    localStorage.setItem("gohan.sort", s);
  };
  const [inView, setInView] = useState(false);
  const viewRef = useRef<ViewBounds | null>(null);
  const [view, setView] = useState<ViewBounds | null>(null);
  const inViewRef = useRef(inView);
  inViewRef.current = inView;
  // The map reports where it rests every time; React only re-renders for it while the toggle is on
  const onMapView = useCallback((b: ViewBounds) => {
    viewRef.current = b;
    if (inViewRef.current) setView(b);
  }, []);
  const toggleInView = () => {
    if (!inView) setView(viewRef.current);
    setInView(!inView);
  };
  const listed = useMemo(
    () => sortPlaces(inView && view ? filtered.filter((p) => inBounds(p, view)) : filtered, sort),
    [filtered, inView, view, sort],
  );

  const setFilters = useCallback((patch: Partial<Filters>) => {
    setFiltersState((f) => ({ ...f, ...patch }));
    if (parsePath(location.pathname).view !== "home" && patch.query !== undefined && patch.query !== "") navigate("/");
  }, []);

  // Picking an area / genre glides the map to what's left, then the pins filter in place
  const areaKey = JSON.stringify([filters.area, filters.genre, filters.want, scope]);
  const lastAreaKey = useRef(areaKey);
  useEffect(() => {
    if (lastAreaKey.current === areaKey) return;
    lastAreaKey.current = areaKey;
    if (filtered.length) mapApi.current?.fit(filtered, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [areaKey]);

  // 随便: a quick slot-machine shuffle through the current results, landing on a weighted pick
  const rolling = !!slot && !slot.done;
  const roll = () => {
    if (rolling) return;
    const pool = filtered.length ? filtered : places ?? [];
    const target = pickRandom(pool, route.id);
    if (!target) {
      toast(t("还没有店可以随便 🙃"));
      return;
    }
    const frames = Array.from({ length: Math.min(12, Math.max(6, pool.length * 2)) }, () => pool[Math.floor(Math.random() * pool.length)]);
    frames.push(target);
    let i = 0;
    const tick = () => {
      const p = frames[i];
      const m = p.verdict ? VERDICT_META[p.verdict] : NO_VERDICT;
      const done = i === frames.length - 1;
      setSlot({ name: p.name, emoji: m.emoji, color: m.color, step: i, done });
      if (done) {
        navigate(`/p/${target.id}`);
        setTimeout(() => setSlot((s) => (s?.done ? null : s)), 1600);
        return;
      }
      i++;
      setTimeout(tick, 55 + i * i * 2.2); // decelerate like a reel
    };
    tick();
  };

  // Fit the map to everything the first time (only when no remembered view / deep link)
  useEffect(() => {
    if (!places || fitted.current || !mapApi.current) return;
    fitted.current = true;
    if (route.id) {
      const p = allPlaces?.find((x) => x.id === route.id);
      if (p) mapApi.current.flyTo(p.lng, p.lat, 15.5);
    } else if (!localStorage.getItem("gohan:view")) mapApi.current.fit(places);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [places]);

  // Make sure people waiting for approval (or locked out) see the notice on phones
  useEffect(() => {
    if ((me && access && access.status !== "ok") || canView === false) setSheet((s) => (s === "peek" ? "half" : s));
  }, [me, access, canView]);

  // Mobile sheet follows the route
  useEffect(() => {
    if (route.view === "home") setSheet((s) => (s === "full" ? "half" : s));
    else if (route.view === "place") setSheet("half");
    else setSheet("full");
    if (route.view !== "home") setPanelOpen(true);
  }, [route.view, route.id]);

  const select = useCallback(
    (id: string | null) => {
      if (!id) {
        if (parsePath(location.pathname).view === "place") navigate("/");
        return;
      }
      navigate(`/p/${id}`);
    },
    [],
  );

  useEffect(() => {
    if (route.view !== "place" || !route.id || !allPlaces) return;
    const p = allPlaces.find((x) => x.id === route.id);
    if (p) mapApi.current?.flyTo(p.lng, p.lat);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route.id]);

  const pickLocation = () =>
    new Promise<{ lat: number; lng: number } | null>((resolve) => {
      setPicking(() => resolve);
    });
  const finishPick = (ok: boolean) => {
    picking?.(ok && mapApi.current ? mapApi.current.center() : null);
    setPicking(null);
  };

  const logout = async () => {
    await api.logout();
    setMe(null);
    navigate("/");
    toast(t("已退出"));
  };

  const requireLogin = (to: string) => {
    if (!me) location.href = `/auth/login?next=${encodeURIComponent(to)}`;
    else if (!canPost) toast(access?.status === "rejected" ? t("你的申请没有通过") : t("还在等待管理员审批"));
    else navigate(to);
  };
  const pendingNotice =
    me && access && !canPost ? (
      <PendingNotice access={access} note={requestNote} onRefresh={refreshMe} toast={toast} />
    ) : null;
  const pendingPage = (
    <div>
      <div className="detail-top">
        <button className="icon-btn" onClick={() => history.back()} aria-label={t("返回")}>
          ←
        </button>
      </div>
      {pendingNotice}
    </div>
  );

  const panelVisible = !picking && (mobile || panelOpen || route.view !== "home");
  const sheetHeights: Record<Sheet, string> = {
    peek: "132px",
    half: "56dvh",
    full: route.view === "home" ? "calc(100dvh - 80px - env(safe-area-inset-top))" : "calc(100dvh - 12px - env(safe-area-inset-top))",
  };
  const padding = useMemo(() => {
    if (picking) return { left: 0, bottom: 0 };
    if (mobile) return { left: 0, bottom: sheet === "peek" ? 132 : Math.round(innerHeight * 0.56) };
    return { left: panelVisible ? panelW.width + 32 : 0, bottom: 0 };
  }, [mobile, sheet, panelVisible, picking, panelW.width]);

  const gated = canView !== true && (route.view === "home" || route.view === "place");
  let content: React.ReactNode;
  if (gated && canView === null) content = <PanelLoading />;
  else if (gated) content = me ? pendingNotice : <LoginGate />;
  else switch (route.view) {
    case "place":
      content = (
        <PlacePanel
          id={route.id!}
          me={me}
          canPost={canPost}
          admin={!!access?.admin}
          accounts={accounts}
          version={version}
          onChanged={changed}
          toast={toast}
          onLoaded={(p: PlaceDetail) => setPlaceName((n) => ({ ...n, [p.id]: p.name }))}
        />
      );
      break;
    case "review":
      content = !me ? (
        <LoginPrompt />
      ) : !canPost ? (
        pendingPage
      ) : (
        <ReviewComposer
          key={route.reviewId ?? "new"}
          placeId={route.id!}
          reviewId={route.reviewId ?? undefined}
          placeName={placeName[route.id!] ?? allPlaces?.find((p) => p.id === route.id)?.name}
          accounts={access?.admin ? accounts : []}
          onPosted={changed}
          toast={toast}
        />
      );
      break;
    case "add":
      content = !me ? (
        <LoginPrompt />
      ) : !canPost ? (
        pendingPage
      ) : (
        <AddPlace
          googleEnabled={features.google}
          mapCenter={() => mapApi.current?.center() ?? { lat: 35.68, lng: 139.76 }}
          pickLocation={pickLocation}
          accounts={access?.admin ? accounts : []}
          defaultAccount={access?.admin && accounts.some((a) => String(a.id) === scope) ? Number(scope) : null}
          onCreated={changed}
          toast={toast}
        />
      );
      break;
    case "settings":
      content =
        me && access ? (
          <Settings me={me} access={access} note={requestNote} onRefresh={refreshMe} onLogout={logout} toast={toast} />
        ) : (
          <LoginPrompt />
        );
      break;
    default:
      content = places ? (
        <>
          {pendingNotice}
          <PlaceList
            places={listed}
            total={places.length}
            filtered={!!(filters.query || filters.verdict || filters.area || filters.genre || filters.want) || inView}
            allPlaces={allPlaces ?? []}
            accounts={accounts}
            scope={scope}
            onScope={(s) => setFilters({ scope: s, verdict: null })}
            wantOnly={filters.want}
            meId={meId}
            sort={sort}
            onSort={setSort}
            inView={inView}
            onInView={toggleInView}
          />
        </>
      ) : (
        <div className="list">
          <div className="sk sk-card" />
          <div className="sk sk-card" />
          <div className="sk sk-card" />
        </div>
      );
  }

  return (
    <div
      className={`app ${mobile ? "mobile" : "desktop"} ${picking ? "picking" : ""} sheet-${sheet} route-${route.view} ${canView === false ? "locked" : ""} ${panelW.resizing ? "resizing" : ""}`}
      style={mobile ? undefined : ({ "--panel-w": `${panelW.live}px` } as React.CSSProperties)}
    >
      <MapView
        places={filtered}
        meId={meId}
        selectedId={route.id}
        onSelect={select}
        padding={padding}
        onReady={(m) => (mapApi.current = m)}
        onView={onMapView}
      />

      <TopBar
        places={places ?? []}
        filters={filters}
        setFilters={setFilters}
        onRoll={roll}
        rolling={rolling}
        onOpenPlace={(id) => navigate(`/p/${id}`)}
        onHome={() => navigate("/")}
        locked={canView === false}
        meId={canPost ? meId : null}
      />

      {slot && (
        <div className={`slot ${slot.done ? "done" : ""}`} style={{ "--c": slot.color } as React.CSSProperties} aria-live="polite">
          <span className="slot-emoji" key={`e${slot.step}`}>
            {slot.emoji}
          </span>
          <span className="slot-name" key={`n${slot.step}`}>
            {slot.name}
          </span>
          {slot.done && <span className="slot-tag">{t("就它了！")}</span>}
        </div>
      )}

      <div className="account">
        {me ? (
          <button className="glass account-btn" onClick={() => navigate("/settings")} title={t("设置")}>
            <Avatar user={me} size={34} />
            {(pendingCount > 0 || (access && !canPost)) && <span className="pending-dot" />}
          </button>
        ) : (
          <a className="btn tg" href={loginUrl()} aria-label={t("Telegram 登录")}>
            <TelegramIcon /> <span className="label">{t("登录")}</span>
          </a>
        )}
      </div>

      {!mobile && route.view === "home" && !picking && (
        <button className="glass panel-toggle" onClick={() => setPanelOpen((x) => !x)} title={panelOpen ? t("收起列表") : t("展开列表")}>
          {panelOpen ? "‹" : "›"}
        </button>
      )}

      <aside
        className={`panel glass-strong ${panelVisible ? "" : "hidden"} view-${route.view}`}
        style={mobile ? ({ "--sheet-h": sheetHeights[sheet] } as React.CSSProperties) : undefined}
      >
        {mobile && (
          <SheetHandle
            onToggle={() => setSheet((s) => (s === "peek" ? "half" : s === "half" ? "full" : route.view === "home" ? "peek" : "half"))}
            onDrag={(dy) => {
              if (dy < -40) setSheet((s) => (s === "peek" ? "half" : "full"));
              if (dy > 40) setSheet((s) => (s === "full" ? "half" : route.view === "home" ? "peek" : "half"));
            }}
          />
        )}
        <div className="panel-scroll" key={route.view + (route.id ?? "")}>
          {content}
        </div>
        {!mobile && <div className="panel-resize" title={t("拖动调整宽度，双击恢复")} {...panelW.handle} />}
      </aside>

      {!picking && (
        <div className="fabs" style={mobile ? { bottom: `calc(${sheetHeights[sheet]} + 14px)` } : undefined}>
          <button className="glass fab-sm" onClick={() => mapApi.current?.locate()} title={t("我的位置")} aria-label={t("我的位置")}>
            <LocateIcon />
          </button>
          {route.view !== "add" && (
            <button className="fab" onClick={() => requireLogin("/add")} title={t("记一家")} aria-label={t("记一家")}>
              <PlusIcon />
            </button>
          )}
        </div>
      )}

      {picking && (
        <>
          <div className="crosshair" aria-hidden>
            <div className="cross-pin">📍</div>
            <div className="cross-shadow" />
          </div>
          <div className="pickbar glass-strong">
            <span>{t("拖动地图，把 📍 对准店门口")}</span>
            <div className="row-end">
              <button className="btn ghost" onClick={() => finishPick(false)}>
                {t("取消")}
              </button>
              <button className="btn primary" onClick={() => finishPick(true)}>
                {t("就是这里")}
              </button>
            </div>
          </div>
        </>
      )}

      {toastMsg && <div className="toast">{toastMsg}</div>}
    </div>
  );
}

function SheetHandle({ onToggle, onDrag }: { onToggle(): void; onDrag(dy: number): void }) {
  const start = useRef<number | null>(null);
  const moved = useRef(false);
  return (
    <div
      className="sheet-handle"
      onPointerDown={(e) => {
        start.current = e.clientY;
        moved.current = false;
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (start.current !== null && Math.abs(e.clientY - start.current) > 8) moved.current = true;
      }}
      onPointerUp={(e) => {
        if (start.current === null) return;
        const dy = e.clientY - start.current;
        start.current = null;
        if (moved.current) onDrag(dy);
        else onToggle();
      }}
    >
      <span />
    </div>
  );
}

function PanelLoading() {
  return (
    <div className="list">
      <div className="sk sk-card" />
      <div className="sk sk-card" />
      <div className="sk sk-card" />
    </div>
  );
}

function LoginPrompt() {
  return (
    <div className="empty">
      <div className="empty-emoji">🔐</div>
      <p>{t("这个操作需要先登录")}</p>
      <a className="btn tg" href={loginUrl()}>
        <TelegramIcon /> {t("用 Telegram 登录")}
      </a>
      <LangSwitch compact />
    </div>
  );
}

function TelegramIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <path d="M9.78 15.27 9.6 19.5c.4 0 .58-.17.8-.38l1.93-1.84 4 2.93c.73.4 1.25.19 1.45-.68l2.63-12.33c.24-1.08-.39-1.5-1.1-1.24L3.85 11.9c-1.05.41-1.04 1-.18 1.27l3.96 1.23 9.2-5.8c.43-.27.83-.12.5.17z" />
    </svg>
  );
}

function LocateIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v3M12 19v3M2 12h3M19 12h3" />
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden>
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}
