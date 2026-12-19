import type { PlaceSummary } from "./api";
import { PREFECTURES, REGIONS, normalizeText, regionOf } from "../shared/jp";
import { GENRE_GROUPS, genresOf, groupOfGenre } from "./genres";
import { areaName, t } from "./i18n";
import type { Verdict } from "./verdict";

export interface AreaSel {
  region: string;
  prefecture?: string;
  city?: string;
}
export interface GenreSel {
  group: string;
  genre?: string;
}

/** Which list the map shows: "friends" (小众点评, the default), "all", or a virtual account id */
export type Scope = string;
export const FRIENDS: Scope = "friends";
export const ALL: Scope = "all";

export interface Filters {
  scope: Scope;
  query: string;
  verdict: Verdict | null;
  area: AreaSel | null;
  genre: GenreSel | null;
  /** Only places on my 想吃 list */
  want: boolean;
}

const EMPTY_COUNTS = (): Record<Verdict, number> => ({ must: 0, ok: 0, filler: 0, bad: 0 });

function overallVerdict(c: Record<Verdict, number>): Verdict | null {
  const n = c.must + c.ok + c.filler + c.bad;
  if (!n) return null;
  const score = (3 * c.must + 2 * c.ok + c.filler) / n;
  return score >= 2.5 ? "must" : score >= 1.5 ? "ok" : score >= 0.5 ? "filler" : "bad";
}

/**
 * The places of one list, with counts / verdict / review_count as that list sees them, so the
 * map colours, 安利榜, the 评价 filter and 🎲 all follow the list:
 *   friends – friends' places, friends' verdicts (as the server sends them)
 *   account – that virtual account's places, its verdict
 *   all     – every place, friends' and every account's verdicts together
 */
export function projectScope(places: PlaceSummary[], scope: Scope): PlaceSummary[] {
  if (scope === FRIENDS) return places.filter((p) => p.friend);
  if (scope === ALL) {
    return places.map((p) => {
      const marks = Object.values(p.from);
      if (!marks.length) return p;
      const counts = { ...p.counts };
      for (const m of marks) if (m.verdict) counts[m.verdict]++;
      return { ...p, counts, verdict: overallVerdict(counts), review_count: p.review_count + marks.reduce((s, m) => s + m.reviews, 0) };
    });
  }
  return places
    .filter((p) => scope in p.from)
    .map((p) => {
      const m = p.from[scope];
      const counts = EMPTY_COUNTS();
      if (m.verdict) counts[m.verdict] = 1;
      return { ...p, counts, verdict: m.verdict, review_count: m.reviews };
    });
}

export function regionKeyOf(p: PlaceSummary) {
  return regionOf(p.prefecture)?.key;
}

export function matchArea(p: PlaceSummary, a: AreaSel | null) {
  if (!a) return true;
  if (regionKeyOf(p) !== a.region) return false;
  if (a.prefecture && p.prefecture !== a.prefecture) return false;
  if (a.city && p.area !== a.city) return false;
  return true;
}

export function matchGenre(p: PlaceSummary, sel: GenreSel | null) {
  if (!sel) return true;
  const keys = genresOf(p.genre);
  if (sel.genre) return keys.has(sel.genre);
  const grp = GENRE_GROUPS.find((x) => x.key === sel.group);
  return !!grp?.genres.some((x) => keys.has(x.key));
}

const textCache = new WeakMap<PlaceSummary, string>();
/** Everything a free-text query can hit, normalised (Japanese kanji ≈ simplified Chinese). */
export function searchText(p: PlaceSummary) {
  let t = textCache.get(p);
  if (t) return t;
  const region = regionOf(p.prefecture);
  const pref = PREFECTURES.find((x) => x.name === p.prefecture);
  const genreWords = [...genresOf(p.genre)].flatMap((k) => {
    const grp = groupOfGenre(k);
    const gen = grp.genres.find((x) => x.key === k)!;
    return [gen.name, ...(gen.aliases ?? []), grp.name, ...(grp.aliases ?? [])];
  });
  t = normalizeText(
    [p.name, p.genre, p.area, p.prefecture, p.address, region?.name, ...(region?.aliases ?? []), ...(pref?.aliases ?? []), ...genreWords]
      .filter(Boolean)
      .join("|"),
  );
  textCache.set(p, t);
  return t;
}

export function applyFilters(places: PlaceSummary[], f: Filters, me?: number | null) {
  const q = normalizeText(f.query.trim());
  return places.filter(
    (p) =>
      (!f.verdict || p.verdict === f.verdict) &&
      (!f.want || (me != null && p.want_by.includes(me))) &&
      matchArea(p, f.area) &&
      matchGenre(p, f.genre) &&
      (!q || searchText(p).includes(q)),
  );
}

/* ---------- trees for the drill-down pickers ---------- */

export interface Node {
  id: string;
  label: string;
  count: number;
  emoji?: string;
}

/** Children of the current area selection, with counts (respecting the other filters). */
export function areaChildren(places: PlaceSummary[], sel: AreaSel | null): { level: 0 | 1 | 2; nodes: Node[] } {
  if (!sel) {
    return {
      level: 0,
      nodes: REGIONS.map((r) => ({ id: r.key, label: areaName(r.name), count: places.filter((p) => regionKeyOf(p) === r.key).length })),
    };
  }
  const inRegion = places.filter((p) => regionKeyOf(p) === sel.region);
  if (!sel.prefecture) {
    return {
      level: 1,
      nodes: PREFECTURES.filter((x) => x.region === sel.region)
        .map((x) => ({ id: x.name, label: areaName(x.name), count: inRegion.filter((p) => p.prefecture === x.name).length }))
        .filter((n) => n.count > 0),
    };
  }
  const counts = new Map<string, number>();
  for (const p of inRegion) if (p.prefecture === sel.prefecture && p.area) counts.set(p.area, (counts.get(p.area) ?? 0) + 1);
  return {
    level: 2,
    nodes: [...counts].sort((a, b) => b[1] - a[1]).map(([id, count]) => ({ id, label: id, count })),
  };
}

export function genreChildren(places: PlaceSummary[], sel: GenreSel | null): { level: 0 | 1; nodes: Node[] } {
  if (!sel) {
    return {
      level: 0,
      nodes: GENRE_GROUPS.map((grp) => ({
        id: grp.key,
        label: t(grp.name),
        emoji: grp.emoji,
        count: places.filter((p) => matchGenre(p, { group: grp.key })).length,
      })),
    };
  }
  const grp = GENRE_GROUPS.find((x) => x.key === sel.group)!;
  return {
    level: 1,
    nodes: grp.genres.map((x) => ({ id: x.key, label: t(x.name), count: places.filter((p) => genresOf(p.genre).has(x.key)).length })),
  };
}

export function areaLabel(a: AreaSel) {
  return a.city ?? areaName(a.prefecture) ?? areaName(REGIONS.find((r) => r.key === a.region)?.name) ?? "";
}

export function genreLabel(sel: GenreSel) {
  const grp = GENRE_GROUPS.find((x) => x.key === sel.group);
  return t(sel.genre ? grp?.genres.find((x) => x.key === sel.genre)?.name ?? "" : grp?.name ?? "");
}

/* ---------- 随便: weighted random pick ---------- */

const WEIGHT: Record<string, number> = { must: 5, ok: 3, none: 2, filler: 1.5, bad: 0 };
export function pickRandom(pool: PlaceSummary[], avoid?: string | null) {
  let cands = pool.filter((p) => p.id !== avoid && WEIGHT[p.verdict ?? "none"] > 0);
  if (!cands.length) cands = pool.filter((p) => p.id !== avoid);
  if (!cands.length) cands = pool;
  if (!cands.length) return null;
  const total = cands.reduce((s, p) => s + WEIGHT[p.verdict ?? "none"] || 1, 0);
  let r = Math.random() * total;
  for (const p of cands) {
    r -= WEIGHT[p.verdict ?? "none"] || 1;
    if (r <= 0) return p;
  }
  return cands[cands.length - 1];
}

/* ---------- list order ---------- */

export type SortMode = "top" | "recent";

/**
 * 安利榜 score: the friends' average verdict (必吃 3 … 拉完了 0), pulled towards "so-so" (1.5)
 * by one imaginary vote, so three 必吃 outrank a single one. Places nobody has rated yet
 * score -1 and sink to the bottom; ties go to more votes, then Tabelog, then Google.
 */
function score(p: PlaceSummary) {
  const c = p.counts;
  const n = c.must + c.ok + c.filler + c.bad;
  return n ? (3 * c.must + 2 * c.ok + c.filler + 1.5) / (n + 1) : -1;
}

export function sortPlaces(places: PlaceSummary[], mode: SortMode): PlaceSummary[] {
  if (mode === "recent") return [...places].sort((a, b) => b.last_activity - a.last_activity);
  const keyed = places.map((p) => {
    const c = p.counts;
    return { p, s: score(p), n: c.must + c.ok + c.filler + c.bad };
  });
  keyed.sort(
    (a, b) =>
      b.s - a.s ||
      b.n - a.n ||
      (b.p.tabelog_rating ?? 0) - (a.p.tabelog_rating ?? 0) ||
      (b.p.google_rating ?? 0) - (a.p.google_rating ?? 0) ||
      b.p.last_activity - a.p.last_activity,
  );
  return keyed.map((k) => k.p);
}

export function inBounds(p: { lat: number; lng: number }, b: { w: number; s: number; e: number; n: number }) {
  return p.lat >= b.s && p.lat <= b.n && p.lng >= b.w && p.lng <= b.e;
}
