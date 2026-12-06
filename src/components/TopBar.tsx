import { useEffect, useMemo, useRef, useState } from "react";
import type { PlaceSummary } from "../api";
import { PREFECTURES, REGIONS, normalizeText } from "../../shared/jp";
import { GENRE_GROUPS } from "../genres";
import {
  areaChildren,
  areaLabel,
  genreChildren,
  genreLabel,
  matchArea,
  matchGenre,
  searchText,
  type AreaSel,
  type Filters,
  type GenreSel,
  type Node as DrillNode,
} from "../filtering";
import { VERDICT_META, VERDICTS, NO_VERDICT } from "../verdict";

interface Props {
  places: PlaceSummary[];
  filters: Filters;
  setFilters(f: Partial<Filters>): void;
  onRoll(): void;
  rolling: boolean;
  onOpenPlace(id: string): void;
  onHome(): void;
  locked: boolean;
}

type Suggestion =
  | { kind: "area"; sel: AreaSel; label: string; sub: string }
  | { kind: "genre"; sel: GenreSel; label: string; sub: string; emoji: string }
  | { kind: "place"; place: PlaceSummary };

export function TopBar({ places, filters, setFilters, onRoll, rolling, onOpenPlace, onHome, locked }: Props) {
  const [focused, setFocused] = useState(false);
  const [open, setOpen] = useState<"area" | "genre" | null>(null);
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
      if (n && hit(r.name, ...r.aliases)) out.push({ kind: "area", sel: { region: r.key }, label: r.name, sub: `${n} 家` });
    }
    for (const pref of PREFECTURES) {
      const n = places.filter((p) => p.prefecture === pref.name).length;
      if (n && hit(pref.name, ...pref.aliases))
        out.push({ kind: "area", sel: { region: pref.region, prefecture: pref.name }, label: pref.name, sub: `${n} 家` });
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
      if (region && hit(city)) out.push({ kind: "area", sel: { region, prefecture: pref, city }, label: city, sub: `${pref} · ${n} 家` });
    }
    const areas = out.splice(0).slice(0, 4);
    const genres: Suggestion[] = [];
    for (const grp of GENRE_GROUPS) {
      if (hit(grp.name, ...(grp.aliases ?? []))) genres.push({ kind: "genre", sel: { group: grp.key }, label: grp.name, sub: "大类", emoji: grp.emoji });
      for (const gen of grp.genres) {
        if (hit(gen.name, ...gen.keywords, ...(gen.aliases ?? [])))
          genres.push({ kind: "genre", sel: { group: grp.key, genre: gen.key }, label: gen.name, sub: grp.name, emoji: grp.emoji });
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
          placeholder={locked ? "Go飯" : "搜店名、地区、类型…"}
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
          <button className="clear" onMouseDown={(e) => e.preventDefault()} onClick={() => setFilters({ query: "" })} aria-label="清空">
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
            title="随便来一家"
            aria-label="随便来一家"
          >
            <DiceIcon />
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
            placeholder="地区"
            value={filters.area ? areaLabel(filters.area) : null}
            open={open === "area"}
            onClick={() => setOpen(open === "area" ? null : "area")}
            onClear={() => setFilters({ area: null })}
          />
          <FilterChip
            icon="🍽️"
            placeholder="类型"
            value={filters.genre ? genreLabel(filters.genre) : null}
            open={open === "genre"}
            onClick={() => setOpen(open === "genre" ? null : "genre")}
            onClear={() => setFilters({ genre: null })}
          />
          <span className="chip-sep" />
          {VERDICTS.map((v) => {
            const m = VERDICT_META[v];
            const n = places.filter((p) => p.verdict === v).length;
            return (
              <button
                key={v}
                className={`chip glass ${filters.verdict === v ? "on" : ""}`}
                style={{ "--c": m.color } as React.CSSProperties}
                onClick={() => setFilters({ verdict: filters.verdict === v ? null : v })}
              >
                <span>{m.emoji}</span>
                {m.label}
                {n > 0 && <small>{n}</small>}
              </button>
            );
          })}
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
          aria-label="清除"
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
  onDone,
  total,
  leaf,
}: {
  crumbs: Crumb[];
  nodes: DrillNode[];
  selected?: string;
  depthKey: string;
  direction: "down" | "up";
  onPick(n: DrillNode): void;
  onDone(): void;
  total: number;
  leaf: boolean;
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
      <div className={`drill-grid ${direction} ${leaf ? "leaf" : ""}`} key={depthKey}>
        {nodes.length === 0 && <span className="muted small">这一层还没有店</span>}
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
      <div className="drill-foot">
        <span className="muted small">随时可以停下 · 当前 {total} 家</span>
        <button className="btn sm primary" onClick={onDone}>
          好
        </button>
      </div>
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
  const regionName = REGIONS.find((r) => r.key === sel?.region)?.name;
  const crumbs: Crumb[] = [{ label: "全日本", onClick: () => onChange(null) }];
  if (sel) crumbs.push({ label: regionName!, onClick: () => onChange({ region: sel.region }) });
  if (sel?.prefecture) crumbs.push({ label: sel.prefecture, onClick: () => onChange({ region: sel.region, prefecture: sel.prefecture }) });
  if (sel?.city) crumbs.push({ label: sel.city, onClick: () => {} });
  const selected = level === 0 ? undefined : level === 1 ? undefined : sel?.city;
  const total = places.filter((p) => matchArea(p, sel)).length;
  return (
    <Drill
      crumbs={crumbs}
      nodes={nodes}
      selected={selected}
      depthKey={`a${level}-${parent?.region ?? ""}-${parent?.prefecture ?? ""}`}
      direction={dir}
      leaf={level === 2}
      total={total}
      onDone={onDone}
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
  const crumbs: Crumb[] = [{ label: "全部类型", onClick: () => onChange(null) }];
  if (sel && grp) crumbs.push({ label: `${grp.emoji} ${grp.name}`, onClick: () => onChange({ group: sel.group }) });
  if (sel?.genre) crumbs.push({ label: genreLabel(sel), onClick: () => {} });
  const total = places.filter((p) => matchGenre(p, sel)).length;
  return (
    <Drill
      crumbs={crumbs}
      nodes={nodes}
      selected={sel?.genre}
      depthKey={`g${level}-${parent?.group ?? ""}`}
      direction={dir}
      leaf={level === 1}
      total={total}
      onDone={onDone}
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

function DiceIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
      <rect x="3.5" y="3.5" width="17" height="17" rx="4.5" />
      <circle cx="8.5" cy="8.5" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="15.5" cy="8.5" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="8.5" cy="15.5" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="15.5" cy="15.5" r="1.3" fill="currentColor" stroke="none" />
    </svg>
  );
}
