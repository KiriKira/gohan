import { useEffect, useMemo, useRef, useState } from "react";
import type { PlaceSummary } from "../api";
import { PREFECTURES, REGIONS, normalizeText } from "../../shared/jp";
import { GENRE_GROUPS } from "../genres";
import {
  areaChildren,
  areaLabel,
  genreChildren,
  genreLabel,
  searchText,
  type AreaSel,
  type Filters,
  type GenreSel,
  type Node as DrillNode,
  type SortMode,
} from "../filtering";
import { VERDICT_META, VERDICTS, NO_VERDICT, WANT, type Verdict } from "../verdict";
import { areaName, t } from "../i18n";

interface Props {
  places: PlaceSummary[];
  /** List order: 安利 (best rated) or 最新; picked in the 评价 menu */
  sort: SortMode;
  onSort(s: SortMode): void;
  filters: Filters;
  setFilters(f: Partial<Filters>): void;
  onRoll(): void;
  rolling: boolean;
  onOpenPlace(id: string): void;
  onHome(): void;
  locked: boolean;
  /** Logged in and allowed to post: shows the 想吃 filter */
  meId: number | null;
}

type Suggestion =
  | { kind: "area"; sel: AreaSel; label: string; sub: string }
  | { kind: "genre"; sel: GenreSel; label: string; sub: string; emoji: string }
  | { kind: "place"; place: PlaceSummary };

export function TopBar({ places, sort, onSort, filters, setFilters, onRoll, rolling, onOpenPlace, onHome, locked, meId }: Props) {
  const [focused, setFocused] = useState(false);
  const [open, setOpen] = useState<"area" | "genre" | "verdict" | null>(null);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLElement>(null);

  // "/" focuses search
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.key === "/" && !(e.target as HTMLElement).closest("input,textarea")) {
        e.preventDefault();
        inputRef.current?.focus();
      }
    };
    addEventListener("keydown", on);
    return () => removeEventListener("keydown", on);
  }, []);

  // Close popovers on outside click
  useEffect(() => {
    if (!open) return;
    const on = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(null);
    };
    addEventListener("pointerdown", on);
    return () => removeEventListener("pointerdown", on);
  }, [open]);

  const suggestions = useMemo<Suggestion[]>(() => {
    const q = normalizeText(filters.query.trim());
    if (!q) return [];
    const out: Suggestion[] = [];
    const hit = (...words: (string | undefined)[]) => words.some((w) => w && normalizeText(w).includes(q));
    // Areas that actually have places
    for (const r of REGIONS) {
      const n = places.filter((p) => PREFECTURES.find((x) => x.name === p.prefecture)?.region === r.key).length;
      if (n && hit(r.name, areaName(r.name), ...r.aliases)) out.push({ kind: "area", sel: { region: r.key }, label: areaName(r.name), sub: t("{n} 家", { n }) });
    }
    for (const pref of PREFECTURES) {
      const n = places.filter((p) => p.prefecture === pref.name).length;
      if (n && hit(pref.name, ...pref.aliases))
        out.push({ kind: "area", sel: { region: pref.region, prefecture: pref.name }, label: areaName(pref.name), sub: t("{n} 家", { n }) });
    }
    const cities = new Map<string, { pref: string; n: number }>();
    for (const p of places) {
      if (p.area && p.prefecture) {
        const k = `${p.prefecture}|${p.area}`;
        cities.set(k, { pref: p.prefecture, n: (cities.get(k)?.n ?? 0) + 1 });
      }
    }
    for (const [k, { pref, n }] of cities) {
      const city = k.split("|")[1];
      const region = PREFECTURES.find((x) => x.name === pref)?.region;
      if (region && hit(city)) out.push({ kind: "area", sel: { region, prefecture: pref, city }, label: city, sub: `${areaName(pref)} · ${t("{n} 家", { n })}` });
    }
    const areas = out.splice(0).slice(0, 4);
    const genres: Suggestion[] = [];
    for (const grp of GENRE_GROUPS) {
      if (hit(grp.name, t(grp.name), ...(grp.aliases ?? []))) genres.push({ kind: "genre", sel: { group: grp.key }, label: t(grp.name), sub: t("大类"), emoji: grp.emoji });
      for (const gen of grp.genres) {
        if (hit(gen.name, t(gen.name), ...gen.keywords, ...(gen.aliases ?? [])))
          genres.push({ kind: "genre", sel: { group: grp.key, genre: gen.key }, label: t(gen.name), sub: t(grp.name), emoji: grp.emoji });
      }
    }
    const shops: Suggestion[] = places
      .filter((p) => searchText(p).includes(q))
      .slice(0, 5)
      .map((place) => ({ kind: "place", place }));
    return [...areas, ...genres.slice(0, 4), ...shops];
  }, [filters.query, places]);

  useEffect(() => setActive(0), [filters.query]);

  const choose = (s: Suggestion) => {
    if (s.kind === "area") setFilters({ area: s.sel, query: "" });
    else if (s.kind === "genre") setFilters({ genre: s.sel, query: "" });
    else {
      setFilters({ query: "" });
      onOpenPlace(s.place.id);
    }
    inputRef.current?.blur();
  };

  const searching = focused && !locked;
  const showSuggest = searching && suggestions.length > 0;

  return (
    <header className={`topbar ${searching ? "searching" : ""}`} ref={rootRef}>
      <div className="searchbar glass">
        <button className="brand" onClick={onHome} title="Go飯" aria-label="Go飯">
          <span className="brand-mark">飯</span>
        </button>
        <input
          ref={inputRef}
          type="search"
          enterKeyHint="search"
          placeholder={locked ? "Go飯" : t("搜店名、地区、类型…")}
          disabled={locked}
          value={filters.query}
          onFocus={() => {
            setFocused(true);
            setOpen(null);
          }}
          onBlur={() => setTimeout(() => setFocused(false), 120)}
          onChange={(e) => setFilters({ query: e.target.value })}
          onKeyDown={(e) => {
            if (!showSuggest) {
              if (e.key === "Escape") inputRef.current?.blur();
              return;
            }
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setActive((a) => Math.min(suggestions.length - 1, a + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActive((a) => Math.max(0, a - 1));
            } else if (e.key === "Enter") {
              e.preventDefault();
              choose(suggestions[active]);
            } else if (e.key === "Escape") inputRef.current?.blur();
          }}
        />
        {filters.query && (
          <button className="clear" onMouseDown={(e) => e.preventDefault()} onClick={() => setFilters({ query: "" })} aria-label={t("清空")}>
            ✕
          </button>
        )}
        {!locked && (
          <button
            className={`dice ${searching ? "wide" : ""} ${rolling ? "rolling" : ""}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              inputRef.current?.blur();
              onRoll();
            }}
            title={t("随便来一家")}
            aria-label={t("随便来一家")}
          >
            <ShuffleIcon />
            <span className="dice-label">Go飯食べた？</span>
          </button>
        )}
      </div>

      {showSuggest && (
        <ul className="suggest glass-strong" role="listbox">
          {suggestions.map((s, i) => (
            <li key={i} role="option" aria-selected={i === active}>
              <button
                className={i === active ? "on" : ""}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActive(i)}
                onClick={() => choose(s)}
              >
                {s.kind === "place" ? (
                  <>
                    <span className="sg-icon">{(s.place.verdict ? VERDICT_META[s.place.verdict] : NO_VERDICT).emoji}</span>
                    <span className="sg-main">{s.place.name}</span>
                    <span className="sg-sub">{[s.place.genre, s.place.area].filter(Boolean).join(" · ")}</span>
                  </>
                ) : s.kind === "area" ? (
                  <>
                    <span className="sg-icon">📍</span>
                    <span className="sg-main">{s.label}</span>
                    <span className="sg-sub">{s.sub}</span>
                  </>
                ) : (
                  <>
                    <span className="sg-icon">{s.emoji}</span>
                    <span className="sg-main">{s.label}</span>
                    <span className="sg-sub">{s.sub}</span>
                  </>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}

      {!locked && (
        <div className="chips">
          <FilterChip
            icon="📍"
            placeholder={t("地区")}
            value={filters.area ? areaLabel(filters.area) : null}
            open={open === "area"}
            onClick={() => setOpen(open === "area" ? null : "area")}
            onClear={() => setFilters({ area: null })}
          />
          <FilterChip
            icon="🍽️"
            placeholder={t("类型")}
            value={filters.genre ? genreLabel(filters.genre) : null}
            open={open === "genre"}
            onClick={() => setOpen(open === "genre" ? null : "genre")}
            onClear={() => setFilters({ genre: null })}
          />
          <FilterChip
            icon={filters.verdict ? VERDICT_META[filters.verdict].emoji : "⭐"}
            placeholder={sort === "recent" ? `${t("评价")} · ${t("最新")}` : t("评价")}
            value={filters.verdict ? VERDICT_META[filters.verdict].label : null}
            open={open === "verdict"}
            onClick={() => setOpen(open === "verdict" ? null : "verdict")}
            onClear={() => setFilters({ verdict: null })}
          />
          {/* Only for people who have something on their list (kept while the filter is on, so it can be turned off) */}
          {meId != null && (filters.want || places.some((p) => p.want_by.includes(meId))) && (
            <button
              className={`chip glass filter-chip want-chip ${filters.want ? "set" : ""}`}
              aria-pressed={filters.want}
              onClick={() => {
                setOpen(null);
                setFilters({ want: !filters.want });
              }}
              title={t("只看我想吃的店")}
              aria-label={t("只看我想吃的店")}
            >
              <span className="want-emoji">{WANT.emoji}</span>
            </button>
          )}
        </div>
      )}

      {open === "area" && (
        <AreaPicker
          places={places}
          sel={filters.area}
          onChange={(area) => setFilters({ area })}
          onDone={() => setOpen(null)}
        />
      )}
      {open === "verdict" && (
        <Drill
          crumbs={[{ label: t("全部评价"), onClick: () => setFilters({ verdict: null }) }]}
          nodes={VERDICTS.map((v) => ({
            id: v,
            label: VERDICT_META[v].label,
            emoji: VERDICT_META[v].emoji,
            count: places.filter((p) => p.verdict === v).length,
          }))}
          selected={filters.verdict ?? undefined}
          footer={
            <div className="drill-sort">
              <span className="muted small">{t("排序")}</span>
              <div className={`sort-seg ${sort}`} role="tablist" aria-label={t("排序")}>
                <i className="sort-thumb" aria-hidden />
                <button role="tab" aria-selected={sort === "top"} onClick={() => onSort("top")}>
                  {t("🔥 安利")}
                </button>
                <button role="tab" aria-selected={sort === "recent"} onClick={() => onSort("recent")}>
                  {t("🕒 最新")}
                </button>
              </div>
            </div>
          }
          depthKey="v"
          direction="down"
          leaf
          onPick={(n) => {
            if (filters.verdict === n.id) setFilters({ verdict: null });
            else {
              setFilters({ verdict: n.id as Verdict });
              setTimeout(() => setOpen(null), 420);
            }
          }}
        />
      )}
      {open === "genre" && (
        <GenrePicker
          places={places}
          sel={filters.genre}
          onChange={(genre) => setFilters({ genre })}
          onDone={() => setOpen(null)}
        />
      )}
    </header>
  );
}

function FilterChip(props: { icon: string; placeholder: string; value: string | null; open: boolean; onClick(): void; onClear(): void }) {
  return (
    <button className={`chip glass filter-chip ${props.value ? "set" : ""} ${props.open ? "open" : ""}`} onClick={props.onClick}>
      <span>{props.icon}</span>
      <span className="fc-label">{props.value ?? props.placeholder}</span>
      {props.value ? (
        <span
          className="fc-x"
          role="button"
          aria-label={t("清除")}
          onClick={(e) => {
            e.stopPropagation();
            props.onClear();
          }}
        >
          ✕
        </span>
      ) : (
        <span className="fc-caret">▾</span>
      )}
    </button>
  );
}

/* ---------- drill-down pickers ---------- */

interface Crumb {
  label: string;
  onClick(): void;
}

function Drill({
  crumbs,
  nodes,
  selected,
  depthKey,
  direction,
  onPick,
  leaf,
  footer,
}: {
  crumbs: Crumb[];
  nodes: DrillNode[];
  selected?: string;
  depthKey: string;
  direction: "down" | "up";
  onPick(n: DrillNode): void;
  leaf: boolean;
  footer?: React.ReactNode;
}) {
  return (
    <div className="drill glass-strong" role="dialog">
      <nav className="crumbs">
        {crumbs.map((c, i) => (
          <span key={i} className="crumb-wrap">
            {i > 0 && <span className="crumb-sep">›</span>}
            <button className={`crumb ${i === crumbs.length - 1 ? "current" : ""}`} onClick={c.onClick}>
              {c.label}
            </button>
          </span>
        ))}
      </nav>
      <div className={`drill-grid dir-${direction} ${leaf ? "leaf" : ""}`} key={depthKey}>
        {nodes.length === 0 && <span className="muted small">{t("这一层还没有店")}</span>}
        {nodes.map((n, i) => (
          <button
            key={n.id}
            className={`node ${selected === n.id ? "on" : ""}`}
            disabled={n.count === 0}
            style={{ "--i": i } as React.CSSProperties}
            onClick={() => onPick(n)}
          >
            {n.emoji && <span className="node-emoji">{n.emoji}</span>}
            <span className="node-label">{n.label}</span>
            <span className="node-count">{n.count}</span>
          </button>
        ))}
      </div>
      {footer}
    </div>
  );
}

function useDirection(depth: number) {
  const prev = useRef(depth);
  const dir = depth >= prev.current ? "down" : "up";
  useEffect(() => {
    prev.current = depth;
  }, [depth]);
  return dir;
}

function AreaPicker({ places, sel, onChange, onDone }: { places: PlaceSummary[]; sel: AreaSel | null; onChange(a: AreaSel | null): void; onDone(): void }) {
  // The grid shows the children of the deepest *non-leaf* selection; a chosen city stays highlighted among its siblings
  const parent: AreaSel | null = sel?.city ? { region: sel.region, prefecture: sel.prefecture } : sel;
  const { level, nodes } = areaChildren(places, parent);
  const dir = useDirection(level);
  const regionName = areaName(REGIONS.find((r) => r.key === sel?.region)?.name);
  const crumbs: Crumb[] = [{ label: t("全日本"), onClick: () => onChange(null) }];
  if (sel) crumbs.push({ label: regionName!, onClick: () => onChange({ region: sel.region }) });
  if (sel?.prefecture) crumbs.push({ label: areaName(sel.prefecture), onClick: () => onChange({ region: sel.region, prefecture: sel.prefecture }) });
  if (sel?.city) crumbs.push({ label: sel.city, onClick: () => {} });
  const selected = level === 0 ? undefined : level === 1 ? undefined : sel?.city;
  return (
    <Drill
      crumbs={crumbs}
      nodes={nodes}
      selected={selected}
      depthKey={`a${level}-${parent?.region ?? ""}-${parent?.prefecture ?? ""}`}
      direction={dir}
      leaf={level === 2}
      onPick={(n) => {
        if (level === 0) onChange({ region: n.id });
        else if (level === 1) onChange({ region: sel!.region, prefecture: n.id });
        else if (sel?.city === n.id) onChange({ region: sel.region, prefecture: sel.prefecture });
        else {
          onChange({ region: sel!.region, prefecture: sel!.prefecture, city: n.id });
          setTimeout(onDone, 420); // deepest level: close after the map starts moving
        }
      }}
    />
  );
}

function GenrePicker({ places, sel, onChange, onDone }: { places: PlaceSummary[]; sel: GenreSel | null; onChange(g: GenreSel | null): void; onDone(): void }) {
  const parent: GenreSel | null = sel ? { group: sel.group } : null;
  const { level, nodes } = genreChildren(places, parent);
  const dir = useDirection(level);
  const grp = GENRE_GROUPS.find((x) => x.key === sel?.group);
  const crumbs: Crumb[] = [{ label: t("全部类型"), onClick: () => onChange(null) }];
  if (sel && grp) crumbs.push({ label: `${grp.emoji} ${t(grp.name)}`, onClick: () => onChange({ group: sel.group }) });
  if (sel?.genre) crumbs.push({ label: genreLabel(sel), onClick: () => {} });
  return (
    <Drill
      crumbs={crumbs}
      nodes={nodes}
      selected={sel?.genre}
      depthKey={`g${level}-${parent?.group ?? ""}`}
      direction={dir}
      leaf={level === 1}
      onPick={(n) => {
        if (level === 0) onChange({ group: n.id });
        else if (sel?.genre === n.id) onChange({ group: sel.group });
        else {
          onChange({ group: sel!.group, genre: n.id });
          setTimeout(onDone, 420);
        }
      }}
    />
  );
}

function ShuffleIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M16 3h5v5" />
      <path d="M4 20 21 3" />
      <path d="M21 16v5h-5" />
      <path d="M15 15l6 6" />
      <path d="M4 4l5 5" />
    </svg>
  );
}
