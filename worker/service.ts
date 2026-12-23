import type { Env, User } from "./env";
import { altKey, needsAlt } from "./alt";
import {
  GOOGLE_SKIPPED,
  TABELOG_SPENT,
  classifyLink,
  distanceM,
  extractUrl,
  freshRatings,
  normalizeTabelog,
  readSupplied,
  reresolveGoogle,
  resolveLinks,
  type LinkInfo,
  type SuppliedTabelog,
} from "./links";
import { cacheGet, cachePut } from "./cache";
import { HttpError, newId, now, parseVerdict, randomToken, sha256, type Verdict } from "./util";
import { PREFECTURES, normalizeCity, normalizeText, parseJpAddress, regionOf } from "../shared/jp";
import { reverseGeocode } from "./geocode";
import { GoogleBudgetError, googleKeys } from "./google";

/* Business logic shared by the REST API and the MCP endpoint. */

export interface PlaceRow {
  id: string;
  name: string;
  address: string | null;
  prefecture: string | null;
  area: string | null;
  genre: string | null;
  /** Where genre came from: "user" (typed in), "tabelog", "google"; null = unknown (added before 0015) */
  genre_src?: string | null;
  lat: number;
  lng: number;
  google_url: string | null;
  google_place_id: string | null;
  google_rating: number | null;
  google_count: number | null;
  tabelog_url: string | null;
  tabelog_rating: number | null;
  tabelog_count: number | null;
  tabelog_image: string | null;
  ratings_updated_at: number | null;
  created_by: number | null;
  created_at: number;
  updated_at: number;
}

/** A virtual account listing the place: its latest verdict there and how many posts it made */
export interface ListMark {
  verdict: Verdict | null;
  reviews: number;
}

export interface PlaceSummary extends PlaceRow {
  /** Friends' verdicts only (real accounts): virtual accounts never count here */
  counts: Record<Verdict, number>;
  verdict: Verdict | null;
  /** Friends' posts */
  review_count: number;
  /** On the friends' own list (小众点评): a real person added it, posted there or wants it */
  friend: boolean;
  /** Virtual accounts listing it, by account id */
  from: Record<string, ListMark>;
  cover: string | null;
  /** WebP copy of an AVIF cover, for browsers without AVIF */
  cover_alt: string | null;
  last_activity: number;
  /** Who wants to eat here (想吃), oldest first */
  want_by: number[];
}

/** "?1,?2,…" for a list of values */
const marks = (n: number) => Array.from({ length: n }, (_, i) => `?${i + 1}`).join(",");

/**
 * Some places (?1, ?2 …) or, with 0, all of them. For some, the ids also have to filter the CTE:
 * SQLite materializes `latest`, so a filter outside it still reads every friend's review.
 */
const summarySql = (n: number) => `
WITH latest AS (
  SELECT r.place_id, r.verdict,
         ROW_NUMBER() OVER (PARTITION BY r.place_id, r.user_id ORDER BY r.created_at DESC, r.rowid DESC) AS rn
  FROM reviews r WHERE r.verdict IS NOT NULL AND r.user_id > 0${n ? ` AND r.place_id IN (${marks(n)})` : ""}
)
SELECT p.*,
  COALESCE(SUM(l.verdict = 'must'), 0)   AS c_must,
  COALESCE(SUM(l.verdict = 'ok'), 0)     AS c_ok,
  COALESCE(SUM(l.verdict = 'filler'), 0) AS c_filler,
  COALESCE(SUM(l.verdict = 'bad'), 0)    AS c_bad,
  (SELECT COUNT(*) FROM reviews rr WHERE rr.place_id = p.id AND rr.user_id > 0) AS review_count,
  (COALESCE(p.created_by, 0) >= 0
     OR EXISTS (SELECT 1 FROM reviews rr WHERE rr.place_id = p.id AND rr.user_id > 0)
     OR EXISTS (SELECT 1 FROM wants w WHERE w.place_id = p.id AND w.user_id > 0)) AS friend,
  (SELECT MAX(rr.created_at) FROM reviews rr WHERE rr.place_id = p.id) AS last_review_at,
  (SELECT ph.r2_key FROM photos ph JOIN reviews r2 ON r2.id = ph.review_id
     WHERE r2.place_id = p.id ORDER BY r2.created_at DESC, r2.rowid DESC, ph.position LIMIT 1) AS cover,
  (SELECT ph.alt_key FROM photos ph JOIN reviews r2 ON r2.id = ph.review_id
     WHERE r2.place_id = p.id ORDER BY r2.created_at DESC, r2.rowid DESC, ph.position LIMIT 1) AS cover_alt,
  (SELECT GROUP_CONCAT(w.user_id) FROM (SELECT user_id FROM wants WHERE place_id = p.id ORDER BY created_at) w) AS want_ids
FROM places p
LEFT JOIN latest l ON l.place_id = p.id AND l.rn = 1
${n ? `WHERE p.id IN (${marks(n)}) GROUP BY p.id` : "GROUP BY p.id ORDER BY COALESCE(last_review_at, p.created_at) DESC, p.id LIMIT 5000"}
`;

function overallVerdict(c: Record<Verdict, number>): Verdict | null {
  const n = c.must + c.ok + c.filler + c.bad;
  if (!n) return null;
  const score = (3 * c.must + 2 * c.ok + c.filler) / n;
  return score >= 2.5 ? "must" : score >= 1.5 ? "ok" : score >= 0.5 ? "filler" : "bad";
}

/**
 * Which virtual accounts list each place (all places, or some), with the account's verdict there.
 * `+r.user_id` keeps SQLite off the reviews_user index: through it, every listing would read all
 * of its account's reviews (listings × reviews rows) instead of the few at that place.
 */
const MARKS_SQL = `
SELECT l.place_id, l.user_id,
  (SELECT COUNT(*) FROM reviews r WHERE r.place_id = l.place_id AND +r.user_id = l.user_id) AS n,
  (SELECT r.verdict FROM reviews r WHERE r.place_id = l.place_id AND +r.user_id = l.user_id AND r.verdict IS NOT NULL
     ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1) AS verdict
FROM listings l
`;

async function listMarks(env: Env, ids?: string[]) {
  const stmt = ids ? env.DB.prepare(`${MARKS_SQL} WHERE l.place_id IN (${marks(ids.length)})`).bind(...ids) : env.DB.prepare(MARKS_SQL);
  const { results } = await stmt.all<{ place_id: string; user_id: number; n: number; verdict: Verdict | null }>();
  const out = new Map<string, Record<string, ListMark>>();
  for (const r of results) {
    const m = out.get(r.place_id) ?? {};
    m[String(r.user_id)] = { verdict: r.verdict ?? null, reviews: r.n };
    out.set(r.place_id, m);
  }
  return out;
}

function toSummary(row: any, from: Record<string, ListMark> = {}): PlaceSummary {
  const { c_must, c_ok, c_filler, c_bad, last_review_at, cover, cover_alt, want_ids, friend, ...rest } = row;
  const counts = { must: c_must, ok: c_ok, filler: c_filler, bad: c_bad };
  return {
    ...rest,
    counts,
    friend: !!friend,
    from,
    verdict: overallVerdict(counts),
    cover: cover ? `/photos/${cover}` : null,
    cover_alt: cover_alt ? `/photos/${cover_alt}` : null,
    last_activity: Math.max(last_review_at ?? 0, rest.created_at),
    want_by: want_ids ? String(want_ids).split(",").map(Number) : [],
  };
}

/*
 * The place list is the most expensive query (it reads every place, review and cover photo), and
 * both the map and MCP's search_places need it. So it is cached, in the isolate and in the data
 * centre's shared cache, together with how far in `changes` it goes: every write notes there which
 * place it changed (touch), and a cached list only re-reads the places noted since. That keeps
 * an agent that adds and searches in turns far away from D1's 5M rows/day.
 */
interface CachedList {
  /** The last row of `changes` it includes */
  seq: number;
  /** ms, when it was read in full */
  at: number;
  places: PlaceSummary[];
}
let listCache: CachedList | null = null;
/** seq of the copy in the shared cache, as far as this isolate knows */
let sharedSeq = -1;
const LIST_KEY = "places1";
/** Read in full again after a day (`changes` goes back 3 days, see cleanup) */
const LIST_TTL = 86400;
/** More changed places than this: reading the whole list is simpler */
const MAX_CHANGED = 50;
/** Renew the shared copy when it is this many changes behind */
const SHARE_EVERY = 25;

/** Notes that a place changed (no id: anything may have). Call after every write that affects it. */
export async function touch(env: Env, placeId = "") {
  await env.DB.prepare("INSERT INTO changes (place_id) VALUES (?1)").bind(placeId).run();
}

/** Brings a cached list up to date, or returns null when it has to be read in full. */
async function catchUp(env: Env, c: CachedList): Promise<CachedList | null> {
  if (Date.now() - c.at > LIST_TTL * 1000) return null;
  const LIMIT = 200;
  const { results } = await env.DB.prepare("SELECT seq, place_id FROM changes WHERE seq >= ?1 ORDER BY seq LIMIT ?2")
    .bind(c.seq, LIMIT)
    .all<{ seq: number; place_id: string }>();
  // Its own last change must still be there: otherwise we can't tell what is missing
  if (results[0]?.seq !== c.seq || results.length === LIMIT) return null;
  if (results.length === 1) return c;
  const ids = [...new Set(results.slice(1).map((r) => r.place_id))];
  if (ids.includes("") || ids.length > MAX_CHANGED) return null;
  const places = [...c.places.filter((p) => !ids.includes(p.id)), ...(await readSummaries(env, ids))];
  places.sort((a, b) => b.last_activity - a.last_activity || (a.id < b.id ? -1 : 1));
  return { seq: results[results.length - 1].seq, at: c.at, places };
}

async function allPlaces(env: Env): Promise<PlaceSummary[]> {
  let list = listCache && (await catchUp(env, listCache));
  if (!list) {
    const shared = await cacheGet<CachedList>(LIST_KEY);
    if (shared) {
      list = await catchUp(env, shared);
      sharedSeq = shared.seq;
    }
  }
  if (!list) {
    // seq first: a write in between is then read again, never missed
    const last = await env.DB.prepare("SELECT seq FROM changes ORDER BY seq DESC LIMIT 1").first<{ seq: number }>();
    const { results } = await env.DB.prepare(summarySql(0)).all();
    const from = await listMarks(env);
    list = { seq: last?.seq ?? 0, at: Date.now(), places: results.map((r: any) => toSummary(r, from.get(r.id))) };
    sharedSeq = -1;
  }
  listCache = list;
  if (sharedSeq < 0 || list.seq - sharedSeq >= SHARE_EVERY) {
    sharedSeq = list.seq;
    await cachePut(LIST_KEY, list, LIST_TTL);
  }
  return list.places;
}

/** scope: "friends" (小众点评), "all", or a virtual account id */
export async function listPlaces(
  env: Env,
  opts: { q?: string; verdict?: Verdict; wantedBy?: number; limit?: number; scope?: string } = {},
) {
  let places = await allPlaces(env);
  if (opts.scope === "friends") places = places.filter((p) => p.friend);
  else if (opts.scope && opts.scope !== "all") places = places.filter((p) => opts.scope! in p.from);
  if (opts.q) {
    const q = normalizeText(opts.q);
    places = places.filter((p) =>
      [p.name, p.area, p.prefecture, regionOf(p.prefecture)?.name, p.genre, p.address].some((f) => f && normalizeText(f).includes(q)),
    );
  }
  if (opts.verdict) places = places.filter((p) => p.verdict === opts.verdict);
  if (opts.wantedBy !== undefined) places = places.filter((p) => p.want_by.includes(opts.wantedBy!));
  return opts.limit ? places.slice(0, opts.limit) : places;
}

async function readSummaries(env: Env, ids: string[]): Promise<PlaceSummary[]> {
  const { results } = await env.DB.prepare(summarySql(ids.length)).bind(...ids).all();
  if (!results.length) return [];
  const from = await listMarks(env, ids);
  return results.map((r: any) => toSummary(r, from.get(r.id)));
}

/** One place as the list shows it, without its reviews: what MCP writes answer with. */
export async function getSummary(env: Env, id: string): Promise<PlaceSummary> {
  const [place] = await readSummaries(env, [id]);
  if (!place) throw new HttpError(404, "店铺不存在");
  return place;
}

/** How long a place page is kept while nothing on it changes (names and avatars may lag this much) */
const PLACE_TTL = 3600;

/** A place with its reviews and photos, from the shared cache unless it changed (see touch). */
export async function getPlace(env: Env, id: string): Promise<PlaceDetail> {
  const row = await env.DB.prepare("SELECT MAX(seq) AS seq FROM changes WHERE place_id IN (?1, '')").bind(id).first<{ seq: number | null }>();
  const key = `place1:${id}:${row?.seq ?? 0}`;
  const cached = await cacheGet<PlaceDetail>(key);
  if (cached) return cached;
  const place = await readPlace(env, id);
  await cachePut(key, place, PLACE_TTL);
  return place;
}

type PlaceDetail = Awaited<ReturnType<typeof readPlace>>;

async function readPlace(env: Env, id: string) {
  const place = await getSummary(env, id);
  const [{ results: reviews }, { results: photos }, { results: wanters }] = await env.DB.batch([
    env.DB.prepare(
      `SELECT r.id, r.verdict, r.body, r.created_at, r.updated_at,
              u.id AS user_id, u.name AS user_name, u.username AS user_username, u.avatar_url AS user_avatar
       FROM reviews r JOIN users u ON u.id = r.user_id
       WHERE r.place_id = ?1 ORDER BY r.created_at DESC, r.rowid DESC`,
    ).bind(id),
    env.DB.prepare(
      `SELECT ph.id, ph.review_id, ph.r2_key, ph.alt_key, ph.width, ph.height FROM photos ph
       JOIN reviews r ON r.id = ph.review_id WHERE r.place_id = ?1 ORDER BY ph.position`,
    ).bind(id),
    env.DB.prepare(
      `SELECT u.id, u.name, u.username, u.avatar_url, w.created_at FROM wants w JOIN users u ON u.id = w.user_id
       WHERE w.place_id = ?1 ORDER BY w.created_at`,
    ).bind(id),
  ]);
  const byReview = new Map<string, any[]>();
  for (const ph of photos as any[]) {
    const list = byReview.get(ph.review_id) ?? [];
    list.push({
      id: ph.id,
      url: `/photos/${ph.r2_key}`,
      ...(ph.alt_key ? { alt: `/photos/${ph.alt_key}` } : {}),
      width: ph.width,
      height: ph.height,
    });
    byReview.set(ph.review_id, list);
  }
  const creator = place.created_by
    ? await env.DB.prepare("SELECT id, name, username, avatar_url FROM users WHERE id = ?1").bind(place.created_by).first()
    : null;
  return {
    ...place,
    creator,
    /** 想吃: who saved this place to try it, oldest first */
    wanters: (wanters as any[]).map((u) => ({
      user: { id: u.id, name: u.name, username: u.username, avatar_url: u.avatar_url },
      created_at: u.created_at as number,
    })),
    reviews: (reviews as any[]).map((r) => ({
      id: r.id,
      verdict: (r.verdict ?? null) as Verdict | null,
      body: r.body,
      created_at: r.created_at,
      updated_at: r.updated_at,
      user: { id: r.user_id, name: r.user_name, username: r.user_username, avatar_url: r.user_avatar },
      photos: byReview.get(r.id) ?? [],
    })),
  };
}

export interface PlaceInput {
  name?: string;
  prefecture?: string;
  /** Numbers, or numbers as text (see readPosition) */
  lat?: number;
  lng?: number;
  address?: string;
  area?: string;
  genre?: string;
  google_url?: string;
  google_place_id?: string;
  tabelog_url?: string;
  /** What the caller read on the Tabelog page (see readSupplied): it isn't loaded here then */
  tabelog?: unknown;
  /** Also save it to your 想吃 list (createPlace only) */
  want?: boolean;
}

const virtual = (u: { id: number }) => u.id < 0;

/** A virtual account lists a place (no-op when it already does). */
export async function addListing(env: Env, accountId: number, placeId: string) {
  const res = await env.DB.prepare("INSERT OR IGNORE INTO listings (user_id, place_id) VALUES (?1, ?2)").bind(accountId, placeId).run();
  if (res.meta.changes) await touch(env, placeId);
}

/**
 * Takes a place off a virtual account's list, with the account's posts there. A place that then
 * belongs to nobody (no friend activity, no other list) is deleted. Returns its Telegraph page when deleted.
 */
export async function removeListing(env: Env, accountId: number, placeId: string) {
  if (!virtual({ id: accountId })) throw new HttpError(404, "虚拟账号不存在");
  const s = { user_id: accountId };
  const { results: photos } = await env.DB.prepare(
    "SELECT ph.r2_key FROM photos ph JOIN reviews r ON r.id = ph.review_id WHERE r.place_id = ?1 AND r.user_id = ?2",
  )
    .bind(placeId, s.user_id)
    .all<{ r2_key: string }>();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM photos WHERE review_id IN (SELECT id FROM reviews WHERE place_id = ?1 AND user_id = ?2)").bind(placeId, s.user_id),
    env.DB.prepare("DELETE FROM reviews WHERE place_id = ?1 AND user_id = ?2").bind(placeId, s.user_id),
    env.DB.prepare("DELETE FROM listings WHERE user_id = ?1 AND place_id = ?2").bind(accountId, placeId),
  ]);
  if (photos.length) await env.PHOTOS.delete(photos.flatMap((p) => [p.r2_key, altKey(p.r2_key)]));
  await touch(env, placeId);
  const orphan = await env.DB.prepare(
    `SELECT telegraph_path FROM places p WHERE p.id = ?1 AND p.created_by < 0
       AND NOT EXISTS (SELECT 1 FROM reviews WHERE place_id = p.id)
       AND NOT EXISTS (SELECT 1 FROM wants WHERE place_id = p.id)
       AND NOT EXISTS (SELECT 1 FROM listings WHERE place_id = p.id)`,
  )
    .bind(placeId)
    .first<{ telegraph_path: string | null }>();
  if (!orphan) return { deleted: false, page: null };
  await env.DB.prepare("DELETE FROM places WHERE id = ?1").bind(placeId).run();
  await touch(env, placeId);
  return { deleted: true, page: orphan.telegraph_path };
}

function validPrefecture(p: unknown): string | undefined {
  return typeof p === "string" && PREFECTURES.some((x) => x.name === p) ? p : undefined;
}

function checkLinks(google?: string | null, tabelog?: string | null) {
  if (google && classifyLink(google) !== "google") throw new HttpError(400, "Google Maps 链接格式不对");
  if (tabelog && classifyLink(tabelog) !== "tabelog") throw new HttpError(400, "食べログ 链接格式不对");
}

function clean(s: unknown, max = 300): string | undefined {
  if (typeof s !== "string") return undefined;
  const t = s.trim();
  return t ? t.slice(0, max) : undefined;
}

/** lat / lng as given: null and "" count as left out, "35.66" as a number, anything else is an error. */
function readPosition(input: PlaceInput): { lat?: number; lng?: number } {
  const read = (k: "lat" | "lng", max: number) => {
    const v: unknown = input[k];
    if (v === undefined || v === null || (typeof v === "string" && !v.trim())) return undefined;
    const n = typeof v === "string" ? Number(v) : v;
    if (typeof n !== "number" || !Number.isFinite(n) || Math.abs(n) > max) throw new HttpError(400, `坐标 ${k} 不对，要填数字（如 ${k === "lat" ? "35.6812" : "139.7671"}）`);
    return n;
  };
  const lat = read("lat", 90);
  const lng = read("lng", 180);
  if ((lat === undefined) !== (lng === undefined)) throw new HttpError(400, `坐标缺少 ${lat === undefined ? "lat" : "lng"}，lat 和 lng 要一起传`);
  return { lat, lng };
}

const noGenre = (now: string | null) => `没有传食べログ 的类型（tabelog.genre），${now ? `暂时用了 Google 的「${now}」` : "现在是空的"}，请用 update_place 补上页面上的日语类型`;

async function findDuplicate(env: Env, info: { google_place_id?: string; tabelog_url?: string; name?: string; lat?: number; lng?: number }) {
  if (info.google_place_id) {
    const p = await env.DB.prepare("SELECT id FROM places WHERE google_place_id = ?1").bind(info.google_place_id).first<{ id: string }>();
    if (p) return p.id;
  }
  if (info.tabelog_url) {
    const p = await env.DB.prepare("SELECT id FROM places WHERE tabelog_url = ?1").bind(info.tabelog_url).first<{ id: string }>();
    if (p) return p.id;
  }
  if (info.name && info.lat !== undefined && info.lng !== undefined) {
    const { results } = await env.DB.prepare(
      "SELECT id, lat, lng FROM places WHERE name = ?1",
    ).bind(info.name).all<{ id: string; lat: number; lng: number }>();
    const near = results.find((p) => distanceM(p, info) < 80);
    if (near) return near.id;
  }
  return null;
}

/** Creates a place (resolving links for ratings). Returns the existing one's id when it's a duplicate. */
export async function createPlace(env: Env, user: User, input: PlaceInput) {
  const google_url = extractUrl(clean(input.google_url, 2000));
  const tabelog_url = extractUrl(clean(input.tabelog_url, 2000));
  const google_place_id = clean(input.google_place_id, 300);
  checkLinks(google_url, tabelog_url);
  input = { ...input, ...readPosition(input) };
  const supplied = readSupplied(input.tabelog);
  if (supplied && (!tabelog_url || !normalizeTabelog(tabelog_url))) throw new HttpError(400, "tabelog 参数要和店铺页面的 tabelog_url 一起传");
  const info: LinkInfo =
    google_url || tabelog_url || google_place_id
      ? await resolveLinks(env, { google_url, tabelog_url, google_place_id }, {
          hint: { name: clean(input.name, 120), lat: input.lat, lng: input.lng },
          supplied,
        })
      : { warnings: [] };

  // Explicit user input wins over scraped values (except coordinates from Google which are precise)
  const name = clean(input.name, 120) ?? info.name;
  const lat = input.lat ?? info.lat;
  const lng = input.lng ?? info.lng;
  if ((!name || lat === undefined) && info.warnings.includes(TABELOG_SPENT)) {
    throw new HttpError(400, "今天的食べログ 抓取额度用完了：请一起传店名和坐标（或 Google Maps 链接），评分之后会自动补上");
  }
  if (!name) throw new HttpError(400, "缺少店名（或链接无法识别）");
  if (lat === undefined || lng === undefined || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    throw new HttpError(400, "缺少坐标：请附上 Google Maps 链接，或在地图上选点");
  }

  const dup = await findDuplicate(env, { google_place_id: info.google_place_id, tabelog_url: info.tabelog_url, name, lat, lng });
  if (dup) {
    // Only a link the caller gave, not a Tabelog page matched by name
    if (tabelog_url) await attachTabelog(env, dup, info, supplied);
    if (input.want === true && !virtual(user)) await setWant(env, user, dup, true);
    if (virtual(user)) await addListing(env, user.id, dup);
    return { id: dup, created: false, warnings: info.warnings };
  }

  // Prefecture / municipality for the area filter: explicit input › links › address › reverse geocode
  let address = clean(input.address) ?? info.address;
  const fromAddress = parseJpAddress(address);
  let prefecture = validPrefecture(input.prefecture) ?? info.prefecture ?? fromAddress.prefecture;
  let area = normalizeCity(clean(input.area, 60)) ?? info.area ?? fromAddress.city;
  if (!prefecture || !area) {
    const geo = await reverseGeocode(lat, lng);
    prefecture ??= geo.prefecture;
    area ??= geo.city;
    address ??= geo.address;
  }

  const id = newId(10);
  const hasRatings = info.google_rating !== undefined || info.tabelog_rating !== undefined;
  const genre = pickGenre(clean(input.genre, 60), info);
  if (supplied && !supplied.genre && (!genre.genre || genre.src === "google")) info.warnings.push(noGenre(genre.genre));
  await env.DB.prepare(
    `INSERT INTO places (id, name, address, area, genre, lat, lng, google_url, google_place_id, google_rating, google_count,
       tabelog_url, tabelog_rating, tabelog_count, ratings_updated_at, created_by, prefecture, tabelog_image, google_rated_at, genre_src)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)`,
  )
    .bind(
      id,
      name,
      address ?? null,
      area ?? null,
      genre.genre,
      lat,
      lng,
      info.google_url ?? (info.google_rejected ? null : google_url) ?? null,
      info.google_place_id ?? null,
      info.google_rating ?? null,
      info.google_count ?? null,
      info.tabelog_url ?? null,
      info.tabelog_rating ?? null,
      info.tabelog_count ?? null,
      hasRatings && !tabelogPending(info) ? now() : null,
      user.id,
      prefecture ?? null,
      info.tabelog_image ?? null,
      info.google_place_id && info.google_rating !== undefined ? now() : null,
      genre.src,
    )
    .run();
  if (virtual(user)) await addListing(env, user.id, id);
  if (input.want === true && !virtual(user)) await env.DB.prepare("INSERT OR IGNORE INTO wants (user_id, place_id) VALUES (?1, ?2)").bind(user.id, id).run();
  await touch(env, id);
  return { id, created: true, warnings: info.warnings };
}

/**
 * The genre to save and where it came from. A Tabelog page's genre wins, as its ratings do. A
 * genre given when adding (the website sends back what the preview showed, an agent guesses
 * one) only stands in until a Tabelog page is read, now or when a link is attached later; only
 * a genre changed by editing the place is kept ("user").
 */
function pickGenre(given: string | undefined, info: LinkInfo): { genre: string | null; src: string | null } {
  if (info.genre_src === "tabelog") return { genre: info.genre!, src: "tabelog" };
  if (given) return { genre: given, src: given === info.google_genre ? "google" : null };
  return { genre: info.genre ?? null, src: info.genre_src ?? null };
}

/** A Tabelog page whose rating could not be read yet: leave the place due for the cron (hourly). */
const tabelogPending = (info: LinkInfo) => !!info.tabelog_url && info.tabelog_rating === undefined;

/**
 * Adding a place that is already on the list, with a Tabelog link it lacks: attach the link
 * (ratings, photo and genre with it) rather than drop it. With the page's data supplied, a
 * place that has this link but no rating yet gets it too (changing a rating is updatePlace's job).
 */
async function attachTabelog(env: Env, id: string, info: LinkInfo, supplied?: SuppliedTabelog) {
  const cur = await env.DB.prepare("SELECT tabelog_url, tabelog_rating, genre_src FROM places WHERE id = ?1")
    .bind(id)
    .first<{ tabelog_url: string | null; tabelog_rating: number | null; genre_src: string | null }>();
  if (!cur || !info.tabelog_url) return;
  const fill = !!supplied && cur.tabelog_url === info.tabelog_url && cur.tabelog_rating === null;
  if (cur.tabelog_url && !fill) return;
  const genre = info.genre_src === "tabelog" && cur.genre_src !== "user";
  try {
    await env.DB.prepare(
      `UPDATE places SET tabelog_url = ?1, tabelog_rating = ?2, tabelog_count = ?3, tabelog_image = COALESCE(?4, tabelog_image),
         ratings_updated_at = ?5, genre = CASE WHEN ?6 THEN ?7 ELSE genre END, genre_src = CASE WHEN ?6 THEN 'tabelog' ELSE genre_src END,
         updated_at = unixepoch()
       WHERE id = ?8 AND (tabelog_url IS NULL OR (tabelog_url = ?1 AND tabelog_rating IS NULL))`,
    )
      .bind(
        info.tabelog_url,
        info.tabelog_rating ?? null,
        info.tabelog_count ?? null,
        info.tabelog_image ?? null,
        tabelogPending(info) ? null : now(),
        genre ? 1 : 0,
        info.genre ?? null,
        id,
      )
      .run();
    await touch(env, id);
  } catch (e) {
    // The page already belongs to another entry (UNIQUE): leave both as they are
    console.warn("tabelog not attached", id, e);
  }
}

export function canEditPlace(place: { created_by: number | null }, user: User, admin: boolean) {
  return admin || place.created_by === user.id;
}

/** Only the person who added the place and admins can change it. */
/** Returns warnings about what was given (wrong or missing data the caller should look at). */
export async function updatePlace(env: Env, user: User, id: string, input: PlaceInput, admin = false): Promise<string[]> {
  const cur = await env.DB.prepare("SELECT * FROM places WHERE id = ?1").bind(id).first<PlaceRow>();
  if (!cur) throw new HttpError(404, "店铺不存在");
  if (!canEditPlace(cur, user, admin)) throw new HttpError(403, "只有添加这家店的人和管理员可以修改店铺信息");
  input = { ...input, ...readPosition(input) };
  const warnings: string[] = [];
  const sets: string[] = [];
  const binds: unknown[] = [];
  const set = (col: string, v: unknown) => {
    binds.push(v);
    sets.push(`${col} = ?${binds.length}`);
  };
  for (const k of ["name", "address"] as const) {
    if (input[k] !== undefined) set(k, clean(input[k]) ?? null);
  }
  // A genre typed in is kept from then on; cleared, Tabelog's fills it again
  const genreEdited = input.genre !== undefined && (clean(input.genre) ?? null) !== cur.genre;
  if (genreEdited) {
    const g = clean(input.genre) ?? null;
    set("genre", g);
    set("genre_src", g ? "user" : null);
  }
  if (input.area !== undefined) set("area", normalizeCity(clean(input.area, 60)) ?? null);
  if (input.prefecture !== undefined) set("prefecture", validPrefecture(input.prefecture) ?? null);
  else if (input.address !== undefined && clean(input.address) !== (cur.address ?? undefined)) {
    // Address edited without an explicit prefecture: re-derive the area
    const parsed = parseJpAddress(clean(input.address));
    if (parsed.prefecture) set("prefecture", parsed.prefecture);
    if (parsed.city && input.area === undefined) set("area", parsed.city);
  }
  if (input.lat !== undefined && input.lng !== undefined) {
    set("lat", input.lat);
    set("lng", input.lng);
  }
  const g = input.google_url !== undefined ? extractUrl(clean(input.google_url, 2000)) ?? null : undefined;
  const tRaw = input.tabelog_url !== undefined ? extractUrl(clean(input.tabelog_url, 2000)) ?? null : undefined;
  const pid = clean(input.google_place_id, 300);
  checkLinks(g, tRaw);
  // The same page under another address (…/dtlrvwlst/, the English site) is not a new link
  const t = tRaw ? normalizeTabelog(tRaw) ?? tRaw : tRaw;
  const supplied = readSupplied(input.tabelog);
  if (supplied && !normalizeTabelog((t === undefined ? cur.tabelog_url : t) ?? "")) {
    throw new HttpError(400, "tabelog 参数要和店铺页面的 tabelog_url 一起传");
  }
  const tChanged = t !== undefined && t !== cur.tabelog_url;
  // A new place id counts as a Google change even when the link stays the same
  const newPid = !!pid && pid !== cur.google_place_id;
  const gChanged = (g !== undefined && g !== cur.google_url) || newPid;
  if (gChanged || tChanged) {
    const info = await resolveLinks(
      env,
      {
        google_url: gChanged ? (g === undefined ? cur.google_url : g) : null,
        google_place_id: newPid ? pid : null,
        tabelog_url: tChanged ? t : null,
      },
      // Editing links is explicit: don't attach a Tabelog page the editor didn't ask for, and
      // only look for the Google match when the place has no Google link yet
      {
        autoTabelog: false,
        findGoogle: !cur.google_place_id,
        fresh: true,
        supplied: tChanged ? supplied : undefined,
        strictGoogle: true,
        hint: { name: clean(input.name, 120) ?? cur.name, lat: input.lat ?? cur.lat, lng: input.lng ?? cur.lng },
      },
    );
    warnings.push(...info.warnings);
    if (gChanged && (g !== null || newPid)) {
      // newPid with no link given: resolveLinks built one from the id, and the API gives googleMapsUri
      set("google_url", info.google_url ?? g ?? null);
      set("google_place_id", info.google_place_id ?? (newPid ? pid : null));
      set("google_rating", info.google_rating ?? null);
      set("google_count", info.google_count ?? null);
      // Only when Google was actually asked: a place id kept while out of budget stays due
      set("google_rated_at", info.google_place_id && info.google_rating !== undefined ? now() : null);
    } else if (gChanged) {
      set("google_url", null);
      set("google_place_id", null);
      set("google_rating", null);
      set("google_count", null);
      set("google_rated_at", null);
    } else if (!cur.google_place_id && info.google_place_id) {
      set("google_url", info.google_url ?? null);
      set("google_place_id", info.google_place_id);
      set("google_rating", info.google_rating ?? null);
      set("google_count", info.google_count ?? null);
      set("google_rated_at", info.google_rating !== undefined ? now() : null);
    }
    if (tChanged) {
      set("tabelog_url", t ? info.tabelog_url ?? null : null);
      set("tabelog_rating", t ? info.tabelog_rating ?? null : null);
      set("tabelog_count", t ? info.tabelog_count ?? null : null);
      set("tabelog_image", t ? info.tabelog_image ?? null : null);
      if (t && info.genre_src === "tabelog" && !genreEdited && cur.genre_src !== "user") {
        set("genre", info.genre);
        set("genre_src", "tabelog");
      }
    }
    // A new Tabelog page that could not be read yet stays due: the cron fetches it within the hour
    if (tChanged) set("ratings_updated_at", t && tabelogPending(info) ? null : now());
  }
  if (supplied && !tChanged) {
    set("tabelog_rating", supplied.rating);
    set("tabelog_count", supplied.count);
    if (supplied.image) set("tabelog_image", supplied.image);
    if (supplied.genre && !genreEdited && cur.genre_src !== "user") {
      set("genre", supplied.genre);
      set("genre_src", "tabelog");
    }
    set("ratings_updated_at", now());
  }
  if (supplied && !supplied.genre && !genreEdited && (!cur.genre || cur.genre_src === "google")) warnings.push(noGenre(cur.genre));
  if (sets.length) {
    set("updated_at", now());
    binds.push(id);
    try {
      await env.DB.prepare(`UPDATE places SET ${sets.join(", ")} WHERE id = ?${binds.length}`).bind(...binds).run();
    } catch (e) {
      if (String(e).includes("UNIQUE")) throw new HttpError(409, "这个链接已经属于另一家店了");
      throw e;
    }
    await touch(env, id);
  }
  return warnings;
}

/** 想吃: save a place you haven't eaten at yet, or take it off your list. */
export async function setWant(env: Env, user: User, placeId: string, want: boolean) {
  if (want) {
    const place = await env.DB.prepare("SELECT id FROM places WHERE id = ?1").bind(placeId).first();
    if (!place) throw new HttpError(404, "店铺不存在");
    const res = await env.DB.prepare("INSERT OR IGNORE INTO wants (user_id, place_id) VALUES (?1, ?2)").bind(user.id, placeId).run();
    if (res.meta.changes) await touch(env, placeId);
  } else {
    const res = await env.DB.prepare("DELETE FROM wants WHERE user_id = ?1 AND place_id = ?2").bind(user.id, placeId).run();
    if (res.meta.changes) await touch(env, placeId);
  }
}

/**
 * Re-fetch a place's ratings. The cron calls it for one side at a time (google: false for the
 * Tabelog round, tabelog: false for the Google one); a manual refresh asks both, but skips
 * Google when its rating is less than a day old. Returns googleSkipped when the Google budget
 * stopped it: the place then stays due.
 */
export async function refreshPlace(
  env: Env,
  id: string,
  opts: { strict?: boolean; cron?: boolean; google?: boolean; tabelog?: boolean } = {},
) {
  const p = await env.DB.prepare(
    "SELECT id, name, lat, lng, google_url, google_place_id, tabelog_url, google_rated_at, genre, genre_src FROM places WHERE id = ?1",
  )
    .bind(id)
    .first<{
      id: string;
      name: string;
      lat: number;
      lng: number;
      google_url: string | null;
      google_place_id: string | null;
      tabelog_url: string | null;
      google_rated_at: number | null;
      genre: string | null;
      genre_src: string | null;
    }>();
  if (!p) throw new HttpError(404, "店铺不存在");
  let google = opts.google !== false;
  if (google && !opts.cron && p.google_place_id && p.google_rated_at && now() - p.google_rated_at < 86400) google = false;
  const tabelog = opts.tabelog !== false && !!p.tabelog_url;
  const { ratings: r, googleSkipped, googleTried, tabelogGenre, tabelogPage } = await freshRatings(env, p, { cron: opts.cron, google, tabelog });
  await dropTakenGoogle(env, id, r);
  const cols: string[] = Object.keys(r);
  const values: unknown[] = cols.map((c) => (r as any)[c]);
  // With a Tabelog page, its genre is the one to show, unless someone typed their own
  const newGenre = !!tabelogGenre && p.genre_src !== "user" && (tabelogGenre !== p.genre || p.genre_src !== "tabelog");
  if (newGenre) {
    cols.push("genre", "genre_src");
    values.push(tabelogGenre, "tabelog");
  }
  if (!cols.length && opts.strict && (googleTried || googleSkipped || tabelog)) {
    throw googleSkipped && !tabelog ? new GoogleBudgetError(GOOGLE_SKIPPED) : new HttpError(502, "评分抓取失败，稍后再试");
  }
  // Each side has its own clock: a Google attempt that was made (even a failed one) waits 30
  // days, a skipped one stays due. ratings_updated_at is the Tabelog clock / last refresh: it
  // moves when the page was read. A page the cron asked for in vain is tried again in a day.
  if (googleTried) {
    cols.push("google_rated_at");
    values.push(now());
  }
  if (tabelogPage === "read" || (googleTried && !p.tabelog_url)) {
    cols.push("ratings_updated_at");
    values.push(now());
  } else if (tabelogPage === "failed" && opts.cron) {
    cols.push("ratings_updated_at");
    values.push(now() - (TABELOG_REFRESH_DAYS - 1) * 86400);
  }
  if (cols.length) {
    await env.DB.prepare(`UPDATE places SET ${cols.map((c, i) => `${c} = ?${i + 1}`).join(", ")} WHERE id = ?${cols.length + 1}`)
      .bind(...values, id)
      .run();
  }
  if (Object.keys(r).length || newGenre) await touch(env, id);
  return { googleSkipped, tabelogSkipped: tabelogPage === "skipped" };
}

/** The re-resolved Google place may already belong to another entry (a duplicate): keep it apart. */
async function dropTakenGoogle(env: Env, id: string, r: { google_place_id?: string; google_url?: string; google_rating?: number | null; google_count?: number | null }) {
  if (!r.google_place_id) return;
  const other = await env.DB.prepare("SELECT id FROM places WHERE google_place_id = ?1 AND id != ?2")
    .bind(r.google_place_id, id)
    .first();
  if (other) {
    delete r.google_place_id;
    delete r.google_url;
    delete r.google_rating;
    delete r.google_count;
  }
}

/**
 * Cron: places with a Google link but no place id (pasted ?cid= / search links, or Google was
 * rate-limited / out of budget when they were added). Google calls only, no Browser Run; one
 * Google did not find is retried after a week. Stops at the cron's share of the Google budget,
 * or at a call that failed, leaving the rest due for the next run. Kept small per run: the
 * run's subrequests are shared with the other cron jobs.
 */
export async function backfillGooglePlaceIds(env: Env, batch = 20) {
  if (!googleKeys(env).length) return;
  const { results } = await env.DB.prepare(
    `SELECT id, name, lat, lng, google_url FROM places
      WHERE google_url IS NOT NULL AND google_place_id IS NULL AND COALESCE(google_checked_at, 0) < ?1
      ORDER BY COALESCE(google_checked_at, 0), created_at DESC LIMIT ?2`,
  )
    .bind(now() - 7 * 86400, batch)
    .all<{ id: string; name: string; lat: number; lng: number; google_url: string }>();
  let fixed = 0;
  let tried = 0;
  for (const p of results) {
    let r: Awaited<ReturnType<typeof reresolveGoogle>>;
    try {
      r = await reresolveGoogle(env, p);
    } catch (e) {
      // Out of budget or a failed call: not checked, the next run tries again (and the rest of
      // this run would most likely fail the same way)
      if (!(e instanceof GoogleBudgetError)) console.warn("google backfill stopped", p.id, String(e));
      break;
    }
    tried++;
    await dropTakenGoogle(env, p.id, r);
    const cols = Object.keys(r) as (keyof typeof r)[];
    const sets = [...cols.map((c, i) => `${c} = ?${i + 1}`), `google_checked_at = ?${cols.length + 1}`];
    if (r.google_place_id && r.google_rating !== undefined) sets.push(`google_rated_at = ?${cols.length + 1}`);
    await env.DB.prepare(`UPDATE places SET ${sets.join(", ")} WHERE id = ?${cols.length + 2}`)
      .bind(...cols.map((c) => r[c] ?? null), now(), p.id)
      .run();
    if (r.google_place_id) {
      fixed++;
      await touch(env, p.id);
    }
  }
  if (results.length) console.log("google backfill", fixed, "of", tried, tried < results.length ? "(budget)" : "");
}

/** Google ratings barely move: refreshed monthly, a few a day (each one is an Enterprise call). */
export const GOOGLE_REFRESH_DAYS = 30;
/** Places still without a first Google rating: more at a time, they were added while the budget was used up. */
const NEVER_RATED_BATCH = 6;
/**
 * Tabelog pages come through Browser Run, ~96 a day (4 an hour): two weeks leaves room for places
 * still without a rating, which go first.
 */
export const TABELOG_REFRESH_DAYS = 14;

/**
 * Cron: refresh the stalest ratings, each side on its own schedule. Google: at most
 * `googleBatch` per run (24 a day at 1), and never past the cron's share of the Google budget.
 * Tabelog: small batches to stay polite and inside the Browser Run budget.
 */
export async function refreshStaleRatings(env: Env, tabelogBatch = 4, googleBatch = 1) {
  const run = async (sql: string, days: number, batch: number, opts: { google: boolean; tabelog: boolean }) => {
    const { results } = await env.DB.prepare(sql).bind(now() - days * 86400, batch).all<{ id: string }>();
    for (const { id } of results) {
      try {
        const { googleSkipped, tabelogSkipped } = await refreshPlace(env, id, { cron: true, ...opts });
        if (googleSkipped || tabelogSkipped) break;
      } catch (e) {
        console.warn("refresh failed", id, e);
      }
    }
  };
  if (googleKeys(env).length && googleBatch > 0) {
    // Saved while no key could fetch a rating (refreshPlace stamps google_rated_at once Google was asked)
    await run(
      `SELECT id FROM places WHERE google_place_id IS NOT NULL AND google_rated_at IS NULL AND COALESCE(google_rated_at, 0) < ?1
        ORDER BY created_at LIMIT ?2`,
      GOOGLE_REFRESH_DAYS,
      NEVER_RATED_BATCH,
      { google: true, tabelog: false },
    );
    await run(
      `SELECT id FROM places WHERE google_place_id IS NOT NULL AND COALESCE(google_rated_at, 0) < ?1
        ORDER BY COALESCE(google_rated_at, 0) LIMIT ?2`,
      GOOGLE_REFRESH_DAYS,
      googleBatch,
      { google: true, tabelog: false },
    );
  }
  await run(
    `SELECT id FROM places WHERE tabelog_url IS NOT NULL AND COALESCE(ratings_updated_at, 0) < ?1
      ORDER BY COALESCE(ratings_updated_at, 0) LIMIT ?2`,
    TABELOG_REFRESH_DAYS,
    tabelogBatch,
    { google: false, tabelog: true },
  );
}

// ---------- reviews & photos ----------

/** Website uploads: already downscaled and AVIF-encoded in the browser, this only guards the fallback. */
export const MAX_PHOTO_BYTES = 12 * 1024 * 1024;
/** Agent / script uploads arrive as they are (nothing re-encodes them on the server): keep them small. */
export const MAX_AGENT_PHOTO_BYTES = 2 * 1024 * 1024;
const TOO_BIG_AGENT = "图片太大了（上限 2MB）：请先把长边缩到 2000px 左右并转成 AVIF 再传（如 magick a.jpg -resize '2000x2000>' -quality 60 a.avif）";

export function checkSize(bytes: number, agent: boolean) {
  if (agent && bytes > MAX_AGENT_PHOTO_BYTES) throw new HttpError(413, TOO_BIG_AGENT);
  if (bytes > MAX_PHOTO_BYTES) throw new HttpError(413, "图片太大了（上限 12MB）");
}
export const MAX_REVIEW_PHOTOS = 20;
const IMAGE_EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/gif": "gif",
  "image/heic": "heic",
};

/** Detects the image type from its first bytes (curl often sends application/octet-stream). */
function sniffImage(data: ArrayBuffer): string | null {
  const b = new Uint8Array(data, 0, Math.min(16, data.byteLength));
  const ascii = (from: number, to: number) => String.fromCharCode(...b.slice(from, to));
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x89 && ascii(1, 4) === "PNG") return "image/png";
  if (ascii(0, 4) === "GIF8") return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (ascii(4, 8) === "ftyp") {
    const brand = ascii(8, 12);
    if (brand === "avif" || brand === "avis") return "image/avif";
    if (["heic", "heix", "hevc", "mif1", "msf1"].includes(brand)) return "image/heic";
  }
  return null;
}

export async function storePhoto(
  env: Env,
  user: User,
  data: ArrayBuffer,
  contentType: string,
  dims?: { width?: number; height?: number },
  /** Uploaded by an agent or script (MCP, upload link, access token): the lower size limit applies */
  agent = false,
  /** WebP copy of an AVIF photo, made by the web app for browsers without AVIF */
  alt?: ArrayBuffer,
) {
  checkSize(data.byteLength, agent);
  const declared = contentType.split(";")[0].trim().toLowerCase();
  const type = sniffImage(data) ?? (IMAGE_EXT[declared] ? declared : null);
  if (!type) throw new HttpError(415, "不是支持的图片格式（JPEG / PNG / WebP / AVIF / GIF / HEIC）");
  const id = newId(16);
  const key = `${user.id}/${id}.${IMAGE_EXT[type]}`;
  const meta = (t: string) => ({ httpMetadata: { contentType: t, cacheControl: "public, max-age=31536000, immutable" } });
  // Copy: only for AVIF, only WebP, and no bigger than the photo itself would be allowed
  const alt_key = alt && needsAlt(key) && sniffImage(alt) === "image/webp" && alt.byteLength <= MAX_PHOTO_BYTES ? altKey(key) : null;
  await Promise.all([env.PHOTOS.put(key, data, meta(type)), alt_key ? env.PHOTOS.put(alt_key, alt!, meta("image/webp")) : null]);
  await env.DB.prepare("INSERT INTO photos (id, user_id, r2_key, alt_key, width, height) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
    .bind(id, user.id, key, alt_key, dims?.width ?? null, dims?.height ?? null)
    .run();
  return { id, url: `/photos/${key}` };
}

/** Only agents add photos by URL. */
export async function storePhotoFromUrl(env: Env, user: User, url: string) {
  const u = new URL(url);
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new HttpError(400, "图片链接必须是 http(s)");
  const res = await fetch(u, { headers: { "user-agent": "gohan-bot/1.0" } });
  if (!res.ok) throw new HttpError(400, `图片下载失败：${res.status}`);
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len) checkSize(len, true);
  return storePhoto(env, user, await res.arrayBuffer(), res.headers.get("content-type") ?? "", undefined, true);
}

export function decodeBase64(s: string): ArrayBuffer {
  const clean = s.replace(/^data:[^,]+,/, "").replace(/\s/g, "");
  // Native decoder where available: the free plan only allows 10 ms of CPU per request
  const native = (Uint8Array as any).fromBase64 as ((s: string) => Uint8Array) | undefined;
  if (native) return native(clean).buffer as ArrayBuffer;
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

/** verdict: undefined = not given, null = no verdict (photo-only post) */
function readVerdict(v: unknown): Verdict | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  const parsed = parseVerdict(v);
  if (!parsed) throw new HttpError(400, "评价必须是 必吃 / 可吃 / 果腹 / 拉完了 之一（或留空）");
  return parsed;
}

function readBody(v: unknown): string | undefined {
  return typeof v === "string" ? v.trim().slice(0, 5000) : undefined;
}

function readIds(v: unknown): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw new HttpError(400, "photo_ids 必须是数组");
  return [...new Set(v.filter((x): x is string => typeof x === "string" && x.length > 0))];
}

/**
 * Who a review write is made as, and whose uploads it may use. An admin posting as a virtual
 * account attaches photos they uploaded themselves (they move to the virtual account).
 */
export interface Author {
  author: User;
  uploader: User;
}
const self = (u: User | Author): Author => ("author" in u ? u : { author: u, uploader: u });

/** Photos the user uploaded and hasn't used in a review yet. */
async function checkUnattached(env: Env, user: User, ids: string[]) {
  if (!ids.length) return;
  const { results } = await env.DB.prepare(
    `SELECT id FROM photos WHERE user_id = ?1 AND review_id IS NULL AND id IN (${ids.map((_, i) => `?${i + 2}`).join(",")})`,
  )
    .bind(user.id, ...ids)
    .all<{ id: string }>();
  if (results.length !== ids.length) {
    const ok = new Set(results.map((r) => r.id));
    throw new HttpError(400, `这些照片不存在、不是你上传的或已经用在别的点评里：${ids.filter((x) => !ok.has(x)).join(", ")}`);
  }
}

const EMPTY_REVIEW = "点评至少要有评价、文字或照片中的一样";

/**
 * Posts a review. Everything is optional except that it can't be completely empty, so an agent
 * can drop photos first and the verdict / text can be added later with updateReview.
 */
export async function createReview(
  env: Env,
  who: User | Author,
  placeId: string,
  input: { verdict?: unknown; body?: unknown; photo_ids?: unknown },
) {
  const { author, uploader } = self(who);
  const verdict = readVerdict(input.verdict) ?? null;
  const body = readBody(input.body) ?? "";
  const photoIds = readIds(input.photo_ids) ?? [];
  if (photoIds.length > MAX_REVIEW_PHOTOS) throw new HttpError(400, `一条点评最多 ${MAX_REVIEW_PHOTOS} 张照片`);
  if (!verdict && !body && !photoIds.length) throw new HttpError(400, EMPTY_REVIEW);
  const place = await env.DB.prepare("SELECT id FROM places WHERE id = ?1").bind(placeId).first();
  if (!place) throw new HttpError(404, "店铺不存在");
  await checkUnattached(env, uploader, photoIds);

  const id = newId(12);
  const asVirtual = virtual(author);
  await env.DB.batch([
    // Posting means you've been: the place comes off your 想吃 list
    env.DB.prepare("DELETE FROM wants WHERE user_id = ?1 AND place_id = ?2").bind(author.id, placeId),
    // A virtual account's notes are never announced in the Telegram feed (a bulk import would flood it)
    env.DB.prepare("INSERT INTO reviews (id, place_id, user_id, verdict, body, announced_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)").bind(
      id,
      placeId,
      author.id,
      verdict,
      body,
      asVirtual ? now() : null,
    ),
    // …and posting as one lists the place under it
    ...(asVirtual ? [env.DB.prepare("INSERT OR IGNORE INTO listings (user_id, place_id) VALUES (?1, ?2)").bind(author.id, placeId)] : []),
    ...photoIds.map((pid, i) =>
      env.DB.prepare("UPDATE photos SET review_id = ?1, position = ?2, user_id = ?3 WHERE id = ?4 AND user_id = ?5 AND review_id IS NULL").bind(
        id,
        i,
        author.id,
        pid,
        uploader.id,
      ),
    ),
  ]);
  await touch(env, placeId);
  return id;
}

/**
 * Edits your own review. Photos:
 *   photo_ids         – the complete new list, in order (what the web editor sends)
 *   add_photo_ids     – append newly uploaded photos
 *   remove_photo_ids  – drop photos (deleted from storage too)
 */
export async function updateReview(
  env: Env,
  user: User,
  id: string,
  input: { verdict?: unknown; body?: unknown; photo_ids?: unknown; add_photo_ids?: unknown; remove_photo_ids?: unknown },
  admin = false,
) {
  const r = await env.DB.prepare("SELECT user_id, place_id, verdict, body FROM reviews WHERE id = ?1")
    .bind(id)
    .first<{ user_id: number; place_id: string; verdict: Verdict | null; body: string }>();
  if (!r) throw new HttpError(404, "点评不存在");
  const author = reviewAuthor(r.user_id, user, admin, "只能修改自己的点评");

  const verdictIn = readVerdict(input.verdict);
  const bodyIn = readBody(input.body);
  const verdict = verdictIn === undefined ? r.verdict : verdictIn;
  const body = bodyIn ?? r.body;

  const { results: current } = await env.DB.prepare("SELECT id, r2_key FROM photos WHERE review_id = ?1 ORDER BY position")
    .bind(id)
    .all<{ id: string; r2_key: string }>();
  const currentIds = current.map((p) => p.id);
  const full = readIds(input.photo_ids);
  const add = readIds(input.add_photo_ids) ?? [];
  const remove = new Set(readIds(input.remove_photo_ids) ?? []);
  const next = full ?? [...currentIds.filter((x) => !remove.has(x)), ...add.filter((x) => !currentIds.includes(x))];
  if (next.length > MAX_REVIEW_PHOTOS) throw new HttpError(400, `一条点评最多 ${MAX_REVIEW_PHOTOS} 张照片`);
  if (!verdict && !body && !next.length) throw new HttpError(400, `${EMPTY_REVIEW}；不要了就直接删除`);

  const added = next.filter((x) => !currentIds.includes(x));
  await checkUnattached(env, user, added);
  const removed = current.filter((p) => !next.includes(p.id));

  await env.DB.batch([
    env.DB.prepare("UPDATE reviews SET verdict = ?1, body = ?2, updated_at = ?3 WHERE id = ?4").bind(verdict, body, now(), id),
    ...removed.map((p) => env.DB.prepare("DELETE FROM photos WHERE id = ?1").bind(p.id)),
    ...next.map((pid, i) =>
      env.DB.prepare("UPDATE photos SET review_id = ?1, position = ?2, user_id = ?3 WHERE id = ?4 AND user_id IN (?3, ?5)").bind(
        id,
        i,
        author,
        pid,
        user.id,
      ),
    ),
  ]);
  if (removed.length) await env.PHOTOS.delete(removed.flatMap((p) => [p.r2_key, altKey(p.r2_key)]));
  await touch(env, r.place_id);
  return r.place_id;
}

/** Your own review, or (admins) a virtual account's: returns the account it belongs to. */
function reviewAuthor(owner: number, user: User, admin: boolean, denied: string) {
  if (owner === user.id || (admin && owner < 0)) return owner;
  throw new HttpError(403, denied);
}

export async function deleteReview(env: Env, user: User, id: string, admin = false) {
  const r = await env.DB.prepare("SELECT user_id, place_id FROM reviews WHERE id = ?1").bind(id).first<{ user_id: number; place_id: string }>();
  if (!r) throw new HttpError(404, "点评不存在");
  reviewAuthor(r.user_id, user, admin, "只能删除自己的点评");
  const { results } = await env.DB.prepare("SELECT r2_key FROM photos WHERE review_id = ?1").bind(id).all<{ r2_key: string }>();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM photos WHERE review_id = ?1").bind(id),
    env.DB.prepare("DELETE FROM reviews WHERE id = ?1").bind(id),
  ]);
  if (results.length) await env.PHOTOS.delete(results.flatMap((p) => [p.r2_key, altKey(p.r2_key)]));
  await touch(env, r.place_id);
  return r.place_id;
}

/**
 * Admins can delete any place. The person who added it can delete it while nobody else has
 * posted there (their own photo-only post doesn't block it), so friends' reviews are never wiped.
 */
export async function deletePlace(env: Env, user: User, id: string, admin = false) {
  const p = await env.DB.prepare(
    "SELECT created_by, telegraph_path, (SELECT COUNT(*) FROM reviews WHERE place_id = places.id AND user_id != ?2) AS others FROM places WHERE id = ?1",
  )
    .bind(id, user.id)
    .first<{ created_by: number | null; telegraph_path: string | null; others: number }>();
  if (!p) throw new HttpError(404, "店铺不存在");
  if (!admin) {
    if (p.created_by !== user.id) throw new HttpError(403, "只有添加者和管理员可以删除");
    if (p.others > 0) throw new HttpError(409, "已经有朋友点评了，不能删除（可以找管理员）");
  }
  const { results } = await env.DB.prepare(
    "SELECT ph.r2_key FROM photos ph JOIN reviews r ON r.id = ph.review_id WHERE r.place_id = ?1",
  )
    .bind(id)
    .all<{ r2_key: string }>();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM photos WHERE review_id IN (SELECT id FROM reviews WHERE place_id = ?1)").bind(id),
    env.DB.prepare("DELETE FROM reviews WHERE place_id = ?1").bind(id),
    env.DB.prepare("DELETE FROM wants WHERE place_id = ?1").bind(id),
    env.DB.prepare("DELETE FROM listings WHERE place_id = ?1").bind(id),
    env.DB.prepare("DELETE FROM places WHERE id = ?1").bind(id),
  ]);
  for (let i = 0; i < results.length; i += 500) await env.PHOTOS.delete(results.slice(i, i + 500).flatMap((p) => [p.r2_key, altKey(p.r2_key)]));
  await touch(env, id);
  /** Its Telegraph page, to blank */
  return p.telegraph_path;
}

// ---------- one-time upload links (for agents: curl a file without knowing the token) ----------

export const TICKET_TTL = 30 * 60;

export async function createUploadTicket(env: Env, user: User, count: number) {
  const secret = randomToken(18);
  const remaining = Math.min(Math.max(Math.floor(count) || 1, 1), MAX_REVIEW_PHOTOS);
  const expires_at = now() + TICKET_TTL;
  await env.DB.prepare("INSERT INTO upload_tickets (id, user_id, remaining, expires_at) VALUES (?1, ?2, ?3, ?4)")
    .bind(await sha256(secret), user.id, remaining, expires_at)
    .run();
  return { path: `/api/upload/${secret}`, remaining, expires_at };
}

/** Uses up one upload of the ticket and returns its owner. */
export async function redeemUploadTicket(env: Env, secret: string): Promise<User> {
  const row = await env.DB.prepare(
    `UPDATE upload_tickets SET remaining = remaining - 1 WHERE id = ?1 AND remaining > 0 AND expires_at > ?2
     RETURNING user_id`,
  )
    .bind(await sha256(secret), now())
    .first<{ user_id: number }>();
  if (!row) throw new HttpError(403, "上传链接无效、已过期或次数用完了，请重新获取");
  const user = await env.DB.prepare("SELECT id, name, username, avatar_url FROM users WHERE id = ?1").bind(row.user_id).first<User>();
  if (!user) throw new HttpError(403, "用户不存在");
  return user;
}

/** Cron housekeeping: unused uploads, expired upload links, old usage counters. */
export async function cleanup(env: Env) {
  const { results } = await env.DB.prepare(
    "SELECT id, r2_key FROM photos WHERE review_id IS NULL AND created_at < ?1 ORDER BY created_at LIMIT 200",
  )
    .bind(now() - 3 * 86400)
    .all<{ id: string; r2_key: string }>();
  if (results.length) {
    await env.PHOTOS.delete(results.flatMap((p) => [p.r2_key, altKey(p.r2_key)]));
    await env.DB.prepare(`DELETE FROM photos WHERE id IN (${results.map((_, i) => `?${i + 1}`).join(",")})`)
      .bind(...results.map((p) => p.id))
      .run();
  }
  const cutoff = new Date(Date.now() - 31 * 86400_000).toISOString().slice(0, 10);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM upload_tickets WHERE expires_at < ?1").bind(now()),
    env.DB.prepare("DELETE FROM usage WHERE day < ?1").bind(cutoff),
    env.DB.prepare("DELETE FROM google_matches WHERE created_at < ?1").bind(now() - 180 * 86400),
    env.DB.prepare("DELETE FROM d1_usage WHERE day < ?1").bind(cutoff),
  ]);
  // Once a day (it reads the whole table). Cached lists are at most a day old, and need the last row.
  if (new Date().getUTCHours() === 3) {
    await env.DB.prepare("DELETE FROM changes WHERE created_at < ?1 AND seq < (SELECT MAX(seq) FROM changes)").bind(now() - 3 * 86400).run();
  }
}

/** Fills prefecture / municipality for places added before the area filter existed. */
export async function backfillAreas(env: Env, limit = 5, allowGeocode = true) {
  const { results } = await env.DB.prepare(
    "SELECT id, address, area, lat, lng FROM places WHERE prefecture IS NULL ORDER BY created_at LIMIT ?1",
  )
    .bind(limit)
    .all<{ id: string; address: string | null; area: string | null; lat: number; lng: number }>();
  let geocoded = 0;
  for (const p of results) {
    let { prefecture, city } = parseJpAddress(p.address);
    let address = p.address;
    if (!prefecture && allowGeocode) {
      if (geocoded++) await new Promise((r) => setTimeout(r, 1100)); // Nominatim: max 1 req/s
      const geo = await reverseGeocode(p.lat, p.lng);
      prefecture = geo.prefecture;
      city ??= geo.city;
      address ??= geo.address ?? null;
    }
    if (!prefecture) continue;
    await env.DB.prepare("UPDATE places SET prefecture = ?1, area = ?2, address = ?3 WHERE id = ?4")
      .bind(prefecture, city ?? normalizeCity(p.area) ?? null, address, p.id)
      .run();
    await touch(env, p.id);
  }
  return results.length;
}
