import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, loginUrl, type Access, type PlaceDetail, type PlaceSummary, type User } from "./api";
import { MapView, type MapApi } from "./MapView";
import { navigate, parsePath, usePath } from "./router";
import { VERDICT_META, VERDICTS, type Verdict } from "./verdict";
import { PlaceList } from "./components/PlaceList";
import { PlacePanel } from "./components/PlacePanel";
import { ReviewComposer } from "./components/ReviewComposer";
import { AddPlace } from "./components/AddPlace";
import { Settings } from "./components/Settings";
import { Avatar } from "./components/Ratings";
import { LoginGate, PendingNotice } from "./components/Access";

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

export function App() {
  const path = usePath();
  const route = parsePath(path);
  const mobile = useMedia("(max-width: 760px)");

  const [me, setMe] = useState<User | null>(null);
  const [access, setAccess] = useState<Access | null>(null);
  const [requestNote, setRequestNote] = useState<string | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  const [canView, setCanView] = useState<boolean | null>(null);
  const [features, setFeatures] = useState({ google: false, devLogin: false, openMode: true });
  const [places, setPlaces] = useState<PlaceSummary[] | null>(null);
  const [version, setVersion] = useState(0);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Verdict | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [picking, setPicking] = useState<((c: { lat: number; lng: number } | null) => void) | null>(null);
  const [sheet, setSheet] = useState<Sheet>("peek");
  const [panelOpen, setPanelOpen] = useState(true);
  const [placeName, setPlaceName] = useState<Record<string, string>>({});
  const mapApi = useRef<MapApi | null>(null);
  const fitted = useRef(false);
  const searchRef = useRef<HTMLInputElement>(null);

  const toast = useCallback((m: string) => {
    setToastMsg(m);
    clearTimeout((toast as any)._t);
    (toast as any)._t = setTimeout(() => setToastMsg(null), 2600);
  }, []);

  const loadPlaces = useCallback(() => api.places().then((r) => setPlaces(r.places)), []);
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
    const t = setInterval(on, 60000);
    return () => {
      document.removeEventListener("visibilitychange", on);
      clearInterval(t);
    };
  }, [me, canPost, refreshMe]);

  // Keyboard: "/" to search, Esc to go back
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement).closest("input,textarea");
      if (e.key === "/" && !typing) {
        e.preventDefault();
        searchRef.current?.focus();
      }
      if (e.key === "Escape" && !typing && !document.querySelector(".lightbox")) navigate("/");
    };
    addEventListener("keydown", on);
    return () => removeEventListener("keydown", on);
  }, []);

  const filtered = useMemo(() => {
    if (!places) return [];
    const q = query.trim().toLowerCase();
    return places.filter(
      (p) =>
        (!filter || p.verdict === filter) &&
        (!q || [p.name, p.genre, p.area, p.address].some((s) => s?.toLowerCase().includes(q))),
    );
  }, [places, query, filter]);

  // Fit the map to everything the first time (only when no remembered view / deep link)
  useEffect(() => {
    if (!places || fitted.current || !mapApi.current) return;
    fitted.current = true;
    if (route.id) {
      const p = places.find((x) => x.id === route.id);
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
    if (route.view !== "place" || !route.id || !places) return;
    const p = places.find((x) => x.id === route.id);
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
    toast("已退出");
  };

  const requireLogin = (to: string) => {
    if (!me) location.href = `/auth/login?next=${encodeURIComponent(to)}`;
    else if (!canPost) toast(access?.status === "rejected" ? "你的申请没有通过" : "还在等待管理员审批");
    else navigate(to);
  };
  const pendingNotice =
    me && access && !canPost ? (
      <PendingNotice access={access} note={requestNote} onRefresh={refreshMe} toast={toast} />
    ) : null;
  const pendingPage = (
    <div>
      <div className="detail-top">
        <button className="icon-btn" onClick={() => history.back()} aria-label="返回">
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
    return { left: panelVisible ? 432 : 0, bottom: 0 };
  }, [mobile, sheet, panelVisible, picking]);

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
          placeId={route.id!}
          placeName={placeName[route.id!] ?? places?.find((p) => p.id === route.id)?.name}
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
          onCreated={loadPlaces}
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
          <PlaceList places={filtered} total={places.length} filtered={!!query || !!filter} />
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
      className={`app ${mobile ? "mobile" : "desktop"} ${picking ? "picking" : ""} sheet-${sheet} route-${route.view} ${canView === false ? "locked" : ""}`}
    >
      <MapView
        places={filtered}
        selectedId={route.id}
        onSelect={select}
        padding={padding}
        onReady={(m) => (mapApi.current = m)}
      />

      <header className="topbar">
        <div className="searchbar glass">
          <button className="brand" onClick={() => navigate("/")} title="Gohan">
            <span className="brand-mark">飯</span>
          </button>
          <input
            ref={searchRef}
            type="search"
            placeholder="搜索店名、地区、类型…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              if (route.view !== "home") navigate("/");
            }}
            onFocus={() => mobile && setSheet("half")}
          />
          {query && (
            <button className="clear" onClick={() => setQuery("")} aria-label="清空">
              ✕
            </button>
          )}
        </div>
        <div className="chips">
          {VERDICTS.map((v) => {
            const m = VERDICT_META[v];
            const n = places?.filter((p) => p.verdict === v).length ?? 0;
            return (
              <button
                key={v}
                className={`chip glass ${filter === v ? "on" : ""}`}
                style={{ "--c": m.color } as React.CSSProperties}
                onClick={() => setFilter(filter === v ? null : v)}
              >
                <span>{m.emoji}</span>
                {m.label}
                {n > 0 && <small>{n}</small>}
              </button>
            );
          })}
        </div>
      </header>

      <div className="account">
        {me ? (
          <button className="glass account-btn" onClick={() => navigate("/settings")} title="设置">
            <Avatar user={me} size={34} />
            {(pendingCount > 0 || (access && !canPost)) && <span className="pending-dot" />}
          </button>
        ) : (
          <a className="btn tg" href={loginUrl()} aria-label="Telegram 登录">
            <TelegramIcon /> <span className="label">登录</span>
          </a>
        )}
      </div>

      {!mobile && route.view === "home" && !picking && (
        <button className="glass panel-toggle" onClick={() => setPanelOpen((x) => !x)} title={panelOpen ? "收起列表" : "展开列表"}>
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
      </aside>

      {!picking && (
        <div className="fabs" style={mobile ? { bottom: `calc(${sheetHeights[sheet]} + 14px)` } : undefined}>
          <button className="glass fab-sm" onClick={() => mapApi.current?.locate()} title="我的位置" aria-label="我的位置">
            <LocateIcon />
          </button>
          {route.view !== "add" && (
            <button className="fab" onClick={() => requireLogin("/add")}>
              <span className="plus">＋</span>
              <span>记一家</span>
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
            <span>拖动地图，把 📍 对准店门口</span>
            <div className="row-end">
              <button className="btn ghost" onClick={() => finishPick(false)}>
                取消
              </button>
              <button className="btn primary" onClick={() => finishPick(true)}>
                就是这里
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
      <p>这个操作需要先登录</p>
      <a className="btn tg" href={loginUrl()}>
        <TelegramIcon /> 用 Telegram 登录
      </a>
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
