import { useEffect, useRef, useState } from "react";
import { api, fmtCount, type Candidate, type LinkInfo, type VirtualAccount } from "../api";
import { Avatar } from "./Ratings";
import { navigate } from "../router";
import { GENRE_NAMES } from "../genres";
import { t } from "../i18n";
import { ExtImg } from "./ExtImg";

type Mode = "link" | "search" | "manual";

interface Props {
  googleEnabled: boolean;
  mapCenter(): { lat: number; lng: number };
  pickLocation(): Promise<{ lat: number; lng: number } | null>;
  /** Admins: the virtual accounts they can add places as (empty for everyone else) */
  accounts: VirtualAccount[];
  /** Preselected account (the list the map is showing) */
  defaultAccount: number | null;
  onCreated(): void;
  toast(m: string): void;
}

const isGoogle = (s: string) => /(google\.[a-z.]+\/maps|maps\.app\.goo\.gl|goo\.gl\/maps|maps\.google\.)/i.test(s);
const isTabelog = (s: string) => /tabelog\.com/i.test(s);
const tabelogSearchUrl = (name: string) => {
  const kw = encodeURIComponent(name);
  return `https://tabelog.com/rstLst/?vs=1&sa=&sk=${kw}&sw=${kw}`;
};

export function AddPlace({ googleEnabled, mapCenter, pickLocation, accounts, defaultAccount, onCreated, toast }: Props) {
  const [mode, setMode] = useState<Mode>("link");
  const [asId, setAsId] = useState<number | null>(defaultAccount);
  const account = accounts.find((a) => a.id === asId) ?? null;
  const [google, setGoogle] = useState("");
  const [tabelog, setTabelog] = useState("");
  const [info, setInfo] = useState<LinkInfo | null>(null);
  const [resolving, setResolving] = useState(false);
  const [placeId, setPlaceId] = useState<string | null>(null);
  /** The Google link `info` was resolved from: its place id is passed on when saving */
  const [resolvedGoogle, setResolvedGoogle] = useState("");
  const [form, setForm] = useState({ name: "", genre: "", area: "", address: "" });
  const [coords, setCoords] = useState<{ lat: number; lng: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);

  // Smart paste: put each link in the right box, whichever box it was pasted into
  const onLinkInput = (value: string) => {
    const urls = value.match(/https?:\/\/\S+/g) ?? [];
    let g = google;
    let tb = tabelog;
    for (const u of urls) {
      if (isGoogle(u)) g = u;
      else if (isTabelog(u)) tb = u;
    }
    if (!urls.length) return false;
    setGoogle(g);
    setTabelog(tb);
    return true;
  };

  useEffect(() => {
    if (mode !== "link") return;
    const g = isGoogle(google) ? google.trim() : "";
    const tb = isTabelog(tabelog) ? tabelog.trim() : "";
    if (!g && !tb) {
      setInfo(null);
      return;
    }
    const my = ++seq.current;
    setResolving(true);
    const timer = setTimeout(async () => {
      try {
        const res = await api.resolve({ google_url: g || undefined, tabelog_url: tb || undefined });
        if (my !== seq.current) return;
        setInfo(res);
        setResolvedGoogle(g);
        setPlaceId(null);
        setForm({ name: res.name ?? "", genre: res.genre ?? "", area: res.area ?? "", address: res.address ?? "" });
        setCoords(res.lat != null && res.lng != null ? { lat: res.lat, lng: res.lng } : null);
      } catch (e) {
        if (my === seq.current) toast((e as Error).message);
      } finally {
        if (my === seq.current) setResolving(false);
      }
    }, 450);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [google, tabelog, mode]);

  const pickCandidate = (c: Candidate) => {
    setPlaceId(c.google_place_id);
    setInfo({
      warnings: [],
      name: c.name,
      address: c.address,
      area: c.area,
      genre: c.genre,
      lat: c.lat,
      lng: c.lng,
      google_url: c.google_url,
      google_rating: c.google_rating,
      google_count: c.google_count,
    });
    setForm({ name: c.name, genre: c.genre ?? "", area: c.area ?? "", address: c.address ?? "" });
    setCoords(c.lat != null && c.lng != null ? { lat: c.lat, lng: c.lng } : null);
  };

  const pick = async () => {
    const c = await pickLocation();
    if (c) setCoords(c);
  };

  const canSubmit = !!form.name.trim() && !!coords && !busy;

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    try {
      const res = await api.createPlace({
        name: form.name,
        genre: form.genre,
        area: form.area,
        address: form.address,
        lat: coords!.lat,
        lng: coords!.lng,
        google_url: mode === "link" && isGoogle(google) ? google.trim() : undefined,
        tabelog_url: isTabelog(tabelog) ? tabelog.trim() : undefined,
        // Link mode: the place id from the preview, so saving looks the place up by id (and the
        // server's cache from the preview answers it) instead of resolving the link again
        google_place_id:
          placeId ??
          (mode === "link" && isGoogle(google) && resolvedGoogle === google.trim() ? info?.google_place_id : undefined) ??
          undefined,
        ...(account ? { as: account.id } : {}),
      });
      onCreated();
      if (account) {
        toast(res.created ? t("已加到「{name}」", { name: account.name }) : t("这家店已经在地图上了，已加到「{name}」", { name: account.name }));
        navigate(`/p/${res.place.id}/review?as=${account.id}`, true);
      } else if (res.created) {
        toast(t("已添加，顺手写个点评吧"));
        navigate(`/p/${res.place.id}/review`, true);
      } else {
        toast(t("这家店已经有人记过了"));
        navigate(`/p/${res.place.id}`, true);
      }
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="add">
      <div className="detail-top">
        <button className="icon-btn" onClick={() => navigate("/")} aria-label={t("返回")}>
          ←
        </button>
        <h2 className="grow">{t("记一家店")}</h2>
      </div>

      {/* Admins: add it as a virtual account (goes on that account's list, not the friends') */}
      {accounts.length > 0 && (
        <div className="as-account" role="radiogroup" aria-label={t("记到哪里")}>
          <span className="muted small">{t("记到")}</span>
          <button role="radio" aria-checked={!account} className={`chip ${!account ? "on" : ""}`} onClick={() => setAsId(null)}>
            🍚 {t("小众点评")}
          </button>
          {accounts.map((a) => (
            <button key={a.id} role="radio" aria-checked={account?.id === a.id} className={`chip ${account?.id === a.id ? "on" : ""}`} onClick={() => setAsId(a.id)}>
              <Avatar user={a} size={20} /> {a.name}
            </button>
          ))}
        </div>
      )}

      <div className="seg">
        {(
          [
            ["link", t("🔗 粘贴链接")],
            ...(googleEnabled ? [["search", t("🔍 搜索")]] : []),
            ["manual", t("📍 手动")],
          ] as [Mode, string][]
        ).map(([m, label]) => (
          <button
            key={m}
            className={mode === m ? "on" : ""}
            onClick={() => {
              setMode(m);
              setInfo(null);
              setPlaceId(null);
              if (m === "manual") setCoords(null);
            }}
          >
            {label}
          </button>
        ))}
      </div>

      {mode === "link" && (
        <div className="stack">
          <p className="muted small">{t("贴上 Google Maps 或 食べログ 的店铺链接（两个都贴最好），会自动识别店名、位置和评分。")}</p>
          <label className="field">
            <span>Google Maps</span>
            <input
              inputMode="url"
              placeholder="https://maps.app.goo.gl/…"
              value={google}
              onPaste={(e) => onLinkInput(e.clipboardData.getData("text")) && e.preventDefault()}
              onChange={(e) => setGoogle(e.target.value)}
            />
          </label>
          <label className="field">
            <span>食べログ</span>
            <input
              inputMode="url"
              placeholder="https://tabelog.com/tokyo/A1303/…"
              value={tabelog}
              onPaste={(e) => onLinkInput(e.clipboardData.getData("text")) && e.preventDefault()}
              onChange={(e) => setTabelog(e.target.value)}
            />
          </label>
          {resolving && <div className="resolving">{t("识别中…")}</div>}
        </div>
      )}

      {mode === "search" && <GoogleSearch center={mapCenter} onPick={pickCandidate} selected={placeId} />}

      {(info || mode === "manual") && (
        <div className="preview">
          {info?.existing_id && (
            <button className="notice" onClick={() => navigate(`/p/${info.existing_id}`)}>
              {t("这家店已经在地图上了 → 去看看")}
            </button>
          )}
          {info && (info.google_rating != null || info.tabelog_rating != null) && (
            <div className="preview-ratings">
              {info.google_rating != null && (
                <span className="ext-g">
                  <b>Google</b> ★{info.google_rating.toFixed(1)} <small>{fmtCount(info.google_count ?? null)}</small>
                </span>
              )}
              {info.tabelog_rating != null && (
                <span className="ext-t">
                  <b>食べログ</b> {info.tabelog_rating.toFixed(2)} <small>{fmtCount(info.tabelog_count ?? null)}</small>
                </span>
              )}
            </div>
          )}
          {info?.warnings.map((w) => (
            <p key={w} className="warn">
              {w}
            </p>
          ))}
          {mode === "link" && !isTabelog(tabelog) && info?.tabelog_url && (
            <p className="muted small">
              {t("已自动关联食べログ：")}
              <a href={info.tabelog_url} target="_blank" rel="noreferrer">
                {t("打开看看 ↗")}
              </a>
              {t("（不对的话把正确的链接贴到上面）")}
            </p>
          )}
          {mode === "link" && !isTabelog(tabelog) && !info?.tabelog_url && !!info?.name && (
            <p className="muted small">
              <a href={tabelogSearchUrl(info.name)} target="_blank" rel="noreferrer">
                {t("去食べログ 搜「{name}」↗", { name: info.name })}
              </a>
              {t("，找到后把店铺链接贴到上面")}
            </p>
          )}
          {mode === "link" && !isTabelog(tabelog) && !!info?.tabelog_candidates?.length && (
            <div className="tabelog-cands">
              {info.tabelog_candidates.map((c) => (
                <div key={c.tabelog_url} className="tabelog-cand">
                  <button className="grow" onClick={() => setTabelog(c.tabelog_url)}>
                    <ExtImg src={c.image} className="cand-thumb" />
                    <span className="cand-text">
                      <b>{c.name}</b>
                      <small>
                        {[c.station, c.tabelog_rating != null ? `★${c.tabelog_rating.toFixed(2)}` : null].filter(Boolean).join(" · ")}
                      </small>
                    </span>
                  </button>
                  <a href={c.tabelog_url} target="_blank" rel="noreferrer" aria-label={t("在食べログ 打开")}>
                    ↗
                  </a>
                </div>
              ))}
            </div>
          )}
          <label className="field">
            <span>{t("店名")}</span>
            <input value={form.name} placeholder="一蘭 渋谷店" onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </label>
          <div className="row2">
            <label className="field">
              <span>{t("类型")}</span>
              <input list="genre-list" value={form.genre} placeholder="ラーメン" onChange={(e) => setForm({ ...form, genre: e.target.value })} />
              <datalist id="genre-list">
                {GENRE_NAMES.map((g) => (
                  <option key={g} value={g} />
                ))}
              </datalist>
            </label>
            <label className="field">
              <span>{t("市区町村")}</span>
              <input value={form.area} placeholder={t("留空自动识别")} onChange={(e) => setForm({ ...form, area: e.target.value })} />
            </label>
          </div>
          <div className="loc">
            {coords ? (
              <span className="muted small">
                📍 {coords.lat.toFixed(5)}, {coords.lng.toFixed(5)}
              </span>
            ) : (
              <span className="warn small">{t("还没有位置")}</span>
            )}
            <button className="btn sm" onClick={pick}>
              {coords ? t("调整位置") : t("在地图上选点")}
            </button>
          </div>
          {mode !== "link" && (
            <label className="field">
              <span>{t("食べログ 链接（可选）")}</span>
              <input value={tabelog} placeholder="https://tabelog.com/…" onChange={(e) => setTabelog(e.target.value)} />
            </label>
          )}
          <button className="btn primary block lg" disabled={!canSubmit} onClick={submit}>
            {busy ? t("添加中…") : t("添加到地图")}
          </button>
        </div>
      )}
    </div>
  );
}

function GoogleSearch({ center, onPick, selected }: { center(): { lat: number; lng: number }; onPick(c: Candidate): void; selected: string | null }) {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<Candidate[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  // Every search is a paid Google call: search what was typed once it rests (not every pause in
  // the middle of a word), ignore spacing-only changes, and remember answers for this visit
  const key = q.normalize("NFKC").replace(/\s+/g, " ").trim();
  const seen = useRef(new Map<string, Candidate[]>());
  useEffect(() => {
    if (key.length < 2) {
      setResults([]);
      return;
    }
    const hit = seen.current.get(key);
    if (hit) {
      setResults(hit);
      setLoading(false);
      return;
    }
    let live = true;
    setLoading(true);
    setErr("");
    const timer = setTimeout(async () => {
      try {
        const r = await api.search(key, center());
        seen.current.set(key, r.results);
        if (live) setResults(r.results);
      } catch (e) {
        // e.g. today's Google budget is used up: say so instead of showing nothing
        if (live) setErr((e as Error).message);
      } finally {
        if (live) setLoading(false);
      }
    }, 800);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return (
    <div className="stack">
      <input className="search-input" autoFocus placeholder={t("店名 + 地区，例如「すしざんまい 築地」")} value={q} onChange={(e) => setQ(e.target.value)} />
      {loading && <div className="resolving">{t("搜索中…")}</div>}
      {err && <p className="warn">{err}</p>}
      <ul className="candidates">
        {results.map((c) => (
          <li key={c.google_place_id}>
            <button className={selected === c.google_place_id ? "on" : ""} onClick={() => onPick(c)}>
              <div className="name">{c.name}</div>
              <div className="muted small">
                {c.google_rating != null && <span className="ext-g">★{c.google_rating.toFixed(1)} </span>}
                {[c.genre, c.address].filter(Boolean).join(" · ")}
              </div>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
