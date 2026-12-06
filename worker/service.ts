import type { Env, User } from "./env";
import { classifyLink, distanceM, freshRatings, resolveLinks, type LinkInfo } from "./links";
import { HttpError, newId, now, parseVerdict, type Verdict } from "./util";
import { PREFECTURES, normalizeCity, parseJpAddress } from "../shared/jp";
import { reverseGeocode } from "./geocode";

/* Business logic shared by the REST API and the MCP endpoint. */

export interface PlaceRow {
  id: string;
  name: string;
  address: string | null;
  prefecture: string | null;
  area: string | null;
  genre: string | null;
  lat: number;
  lng: number;
  google_url: string | null;
  google_place_id: string | null;
  google_rating: number | null;
  google_count: number | null;
  tabelog_url: string | null;
  tabelog_rating: number | null;
  tabelog_count: number | null;
  ratings_updated_at: number | null;
  created_by: number | null;
  created_at: number;
  updated_at: number;
}

export interface PlaceSummary extends PlaceRow {
  counts: Record<Verdict, number>;
  verdict: Verdict | null;
  review_count: number;
  cover: string | null;
  last_activity: number;
}

const SUMMARY_SQL = `
WITH latest AS (
  SELECT r.place_id, r.verdict,
         ROW_NUMBER() OVER (PARTITION BY r.place_id, r.user_id ORDER BY r.created_at DESC, r.rowid DESC) AS rn
  FROM reviews r
)
SELECT p.*,
  COALESCE(SUM(l.verdict = 'must'), 0)   AS c_must,
  COALESCE(SUM(l.verdict = 'ok'), 0)     AS c_ok,
  COALESCE(SUM(l.verdict = 'filler'), 0) AS c_filler,
  COALESCE(SUM(l.verdict = 'bad'), 0)    AS c_bad,
  (SELECT COUNT(*) FROM reviews rr WHERE rr.place_id = p.id) AS review_count,
  (SELECT MAX(rr.created_at) FROM reviews rr WHERE rr.place_id = p.id) AS last_review_at,
  (SELECT ph.r2_key FROM photos ph JOIN reviews r2 ON r2.id = ph.review_id
     WHERE r2.place_id = p.id ORDER BY r2.created_at DESC, r2.rowid DESC, ph.position LIMIT 1) AS cover
FROM places p
LEFT JOIN latest l ON l.place_id = p.id AND l.rn = 1
`;

function overallVerdict(c: Record<Verdict, number>): Verdict | null {
  const n = c.must + c.ok + c.filler + c.bad;
  if (!n) return null;
  const score = (3 * c.must + 2 * c.ok + c.filler) / n;
  return score >= 2.5 ? "must" : score >= 1.5 ? "ok" : score >= 0.5 ? "filler" : "bad";
}

function toSummary(row: any): PlaceSummary {
  const { c_must, c_ok, c_filler, c_bad, last_review_at, cover, ...rest } = row;
  const counts = { must: c_must, ok: c_ok, filler: c_filler, bad: c_bad };
  return {
    ...rest,
    counts,
    verdict: overallVerdict(counts),
    cover: cover ? `/photos/${cover}` : null,
    last_activity: Math.max(last_review_at ?? 0, rest.created_at),
  };
}

export async function listPlaces(env: Env, opts: { q?: string; verdict?: Verdict; limit?: number } = {}) {
  const where: string[] = [];
  const binds: unknown[] = [];
  if (opts.q) {
    binds.push(`%${opts.q}%`);
    const i = binds.length;
    where.push(
      `(p.name LIKE ?${i} OR p.area LIKE ?${i} OR p.prefecture LIKE ?${i} OR p.genre LIKE ?${i} OR p.address LIKE ?${i})`,
    );
  }
  const sql = `${SUMMARY_SQL} ${where.length ? "WHERE " + where.join(" AND ") : ""}
    GROUP BY p.id ORDER BY COALESCE(last_review_at, p.created_at) DESC LIMIT ${Math.min(opts.limit ?? 2000, 5000)}`;
  const { results } = await env.DB.prepare(sql).bind(...binds).all();
  let places = results.map(toSummary);
  if (opts.verdict) places = places.filter((p) => p.verdict === opts.verdict);
  return places;
}

export async function getPlace(env: Env, id: string) {
  const row = await env.DB.prepare(`${SUMMARY_SQL} WHERE p.id = ?1 GROUP BY p.id`).bind(id).first();
  if (!row) throw new HttpError(404, "店铺不存在");
  const place = toSummary(row);
  const [{ results: reviews }, { results: photos }] = await env.DB.batch([
    env.DB.prepare(
      `SELECT r.id, r.verdict, r.body, r.created_at, r.updated_at,
              u.id AS user_id, u.name AS user_name, u.username AS user_username, u.avatar_url AS user_avatar
       FROM reviews r JOIN users u ON u.id = r.user_id
       WHERE r.place_id = ?1 ORDER BY r.created_at DESC, r.rowid DESC`,
    ).bind(id),
    env.DB.prepare(
      `SELECT ph.id, ph.review_id, ph.r2_key, ph.width, ph.height FROM photos ph
       JOIN reviews r ON r.id = ph.review_id WHERE r.place_id = ?1 ORDER BY ph.position`,
    ).bind(id),
  ]);
  const byReview = new Map<string, any[]>();
  for (const ph of photos as any[]) {
    const list = byReview.get(ph.review_id) ?? [];
    list.push({ id: ph.id, url: `/photos/${ph.r2_key}`, width: ph.width, height: ph.height });
    byReview.set(ph.review_id, list);
  }
  const creator = place.created_by
    ? await env.DB.prepare("SELECT id, name, username, avatar_url FROM users WHERE id = ?1").bind(place.created_by).first()
    : null;
  return {
    ...place,
    creator,
    reviews: (reviews as any[]).map((r) => ({
      id: r.id,
      verdict: r.verdict as Verdict,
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
  lat?: number;
  lng?: number;
  address?: string;
  area?: string;
  genre?: string;
  google_url?: string;
  google_place_id?: string;
  tabelog_url?: string;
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

/** Creates a place (resolving links for ratings). Returns the existing one when it's a duplicate. */
export async function createPlace(env: Env, user: User, input: PlaceInput) {
  const google_url = clean(input.google_url, 2000);
  const tabelog_url = clean(input.tabelog_url, 2000);
  const google_place_id = clean(input.google_place_id, 300);
  checkLinks(google_url, tabelog_url);
  const info: LinkInfo =
    google_url || tabelog_url || google_place_id
      ? await resolveLinks(env, { google_url, tabelog_url, google_place_id })
      : { warnings: [] };

  // Explicit user input wins over scraped values (except coordinates from Google which are precise)
  const name = clean(input.name, 120) ?? info.name;
  const lat = typeof input.lat === "number" ? input.lat : info.lat;
  const lng = typeof input.lng === "number" ? input.lng : info.lng;
  if (!name) throw new HttpError(400, "缺少店名（或链接无法识别）");
  if (lat === undefined || lng === undefined || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    throw new HttpError(400, "缺少坐标：请附上 Google Maps 链接，或在地图上选点");
  }

  const dup = await findDuplicate(env, { google_place_id: info.google_place_id, tabelog_url: info.tabelog_url, name, lat, lng });
  if (dup) return { place: await getPlace(env, dup), created: false, warnings: info.warnings };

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
  await env.DB.prepare(
    `INSERT INTO places (id, name, address, area, genre, lat, lng, google_url, google_place_id, google_rating, google_count,
       tabelog_url, tabelog_rating, tabelog_count, ratings_updated_at, created_by, prefecture)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)`,
  )
    .bind(
      id,
      name,
      address ?? null,
      area ?? null,
      clean(input.genre, 60) ?? info.genre ?? null,
      lat,
      lng,
      info.google_url ?? google_url ?? null,
      info.google_place_id ?? null,
      info.google_rating ?? null,
      info.google_count ?? null,
      info.tabelog_url ?? null,
      info.tabelog_rating ?? null,
      info.tabelog_count ?? null,
      hasRatings ? now() : null,
      user.id,
      prefecture ?? null,
    )
    .run();
  return { place: await getPlace(env, id), created: true, warnings: info.warnings };
}

export async function updatePlace(env: Env, _user: User, id: string, input: PlaceInput) {
  const cur = await env.DB.prepare("SELECT * FROM places WHERE id = ?1").bind(id).first<PlaceRow>();
  if (!cur) throw new HttpError(404, "店铺不存在");
  const sets: string[] = [];
  const binds: unknown[] = [];
  const set = (col: string, v: unknown) => {
    binds.push(v);
    sets.push(`${col} = ?${binds.length}`);
  };
  for (const k of ["name", "address", "genre"] as const) {
    if (input[k] !== undefined) set(k, clean(input[k]) ?? null);
  }
  if (input.area !== undefined) set("area", normalizeCity(clean(input.area, 60)) ?? null);
  if (input.prefecture !== undefined) set("prefecture", validPrefecture(input.prefecture) ?? null);
  else if (input.address !== undefined && clean(input.address) !== (cur.address ?? undefined)) {
    // Address edited without an explicit prefecture: re-derive the area
    const parsed = parseJpAddress(clean(input.address));
    if (parsed.prefecture) set("prefecture", parsed.prefecture);
    if (parsed.city && input.area === undefined) set("area", parsed.city);
  }
  if (typeof input.lat === "number" && typeof input.lng === "number") {
    set("lat", input.lat);
    set("lng", input.lng);
  }
  const g = input.google_url !== undefined ? clean(input.google_url, 2000) ?? null : undefined;
  const t = input.tabelog_url !== undefined ? clean(input.tabelog_url, 2000) ?? null : undefined;
  checkLinks(g, t);
  if ((g !== undefined && g !== cur.google_url) || (t !== undefined && t !== cur.tabelog_url)) {
    const info = await resolveLinks(env, {
      google_url: g !== undefined && g !== cur.google_url ? g : null,
      tabelog_url: t !== undefined && t !== cur.tabelog_url ? t : null,
    });
    if (g !== undefined && g !== cur.google_url) {
      set("google_url", g ? info.google_url ?? g : null);
      set("google_place_id", g ? info.google_place_id ?? null : null);
      set("google_rating", g ? info.google_rating ?? null : null);
      set("google_count", g ? info.google_count ?? null : null);
    } else if (!cur.google_place_id && info.google_place_id) {
      set("google_url", info.google_url ?? null);
      set("google_place_id", info.google_place_id);
      set("google_rating", info.google_rating ?? null);
      set("google_count", info.google_count ?? null);
    }
    if (t !== undefined && t !== cur.tabelog_url) {
      set("tabelog_url", t ? info.tabelog_url ?? null : null);
      set("tabelog_rating", t ? info.tabelog_rating ?? null : null);
      set("tabelog_count", t ? info.tabelog_count ?? null : null);
    }
    set("ratings_updated_at", now());
  }
  if (sets.length) {
    set("updated_at", now());
    binds.push(id);
    try {
      await env.DB.prepare(`UPDATE places SET ${sets.join(", ")} WHERE id = ?${binds.length}`).bind(...binds).run();
    } catch (e) {
      if (String(e).includes("UNIQUE")) throw new HttpError(409, "这个链接已经属于另一家店了");
      throw e;
    }
  }
  return getPlace(env, id);
}

export async function refreshPlace(env: Env, id: string, opts: { strict?: boolean } = {}) {
  const p = await env.DB.prepare("SELECT id, google_place_id, tabelog_url FROM places WHERE id = ?1")
    .bind(id)
    .first<{ id: string; google_place_id: string | null; tabelog_url: string | null }>();
  if (!p) throw new HttpError(404, "店铺不存在");
  const r = await freshRatings(env, p);
  const cols = Object.keys(r);
  if (!cols.length && opts.strict) throw new HttpError(502, "评分抓取失败，稍后再试");
  await env.DB.prepare(
    `UPDATE places SET ${[...cols.map((c, i) => `${c} = ?${i + 1}`), `ratings_updated_at = ?${cols.length + 1}`].join(", ")}
     WHERE id = ?${cols.length + 2}`,
  )
    .bind(...cols.map((c) => (r as any)[c]), now(), id)
    .run();
}

/** Cron: refresh the stalest ratings (Tabelog is polite-rate-limited by keeping batches small). */
export async function refreshStaleRatings(env: Env, batch = 25) {
  const { results } = await env.DB.prepare(
    `SELECT id FROM places WHERE (google_place_id IS NOT NULL OR tabelog_url IS NOT NULL)
       AND COALESCE(ratings_updated_at, 0) < ?1 ORDER BY COALESCE(ratings_updated_at, 0) LIMIT ?2`,
  )
    .bind(now() - 6 * 86400, batch)
    .all<{ id: string }>();
  for (const { id } of results) {
    try {
      await refreshPlace(env, id);
    } catch (e) {
      console.warn("refresh failed", id, e);
    }
  }
}

// ---------- reviews & photos ----------

const MAX_PHOTO_BYTES = 12 * 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/gif": "gif",
  "image/heic": "heic",
};

export async function storePhoto(
  env: Env,
  user: User,
  data: ArrayBuffer,
  contentType: string,
  dims?: { width?: number; height?: number },
) {
  const type = contentType.split(";")[0].trim().toLowerCase();
  const ext = IMAGE_TYPES[type];
  if (!ext) throw new HttpError(415, `不支持的图片格式：${type}`);
  if (data.byteLength > MAX_PHOTO_BYTES) throw new HttpError(413, "图片太大了（上限 12MB）");
  const id = newId(16);
  const key = `${user.id}/${id}.${ext}`;
  await env.PHOTOS.put(key, data, { httpMetadata: { contentType: type, cacheControl: "public, max-age=31536000, immutable" } });
  await env.DB.prepare("INSERT INTO photos (id, user_id, r2_key, width, height) VALUES (?1, ?2, ?3, ?4, ?5)")
    .bind(id, user.id, key, dims?.width ?? null, dims?.height ?? null)
    .run();
  return { id, url: `/photos/${key}` };
}

export async function storePhotoFromUrl(env: Env, user: User, url: string) {
  const u = new URL(url);
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new HttpError(400, "图片链接必须是 http(s)");
  const res = await fetch(u, { headers: { "user-agent": "gohan-bot/1.0" } });
  if (!res.ok) throw new HttpError(400, `图片下载失败：${res.status}`);
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > MAX_PHOTO_BYTES) throw new HttpError(413, "图片太大了（上限 12MB）");
  return storePhoto(env, user, await res.arrayBuffer(), res.headers.get("content-type") ?? "");
}

export async function createReview(
  env: Env,
  user: User,
  placeId: string,
  input: { verdict: unknown; body?: unknown; photo_ids?: unknown },
) {
  const verdict = parseVerdict(input.verdict);
  if (!verdict) throw new HttpError(400, "评价必须是 必吃 / 可吃 / 果腹 / 拉完了 之一");
  const place = await env.DB.prepare("SELECT id FROM places WHERE id = ?1").bind(placeId).first();
  if (!place) throw new HttpError(404, "店铺不存在");
  const body = typeof input.body === "string" ? input.body.trim().slice(0, 5000) : "";
  const photoIds = Array.isArray(input.photo_ids) ? input.photo_ids.filter((x): x is string => typeof x === "string").slice(0, 12) : [];

  const id = newId(12);
  const stmts = [
    env.DB.prepare("INSERT INTO reviews (id, place_id, user_id, verdict, body) VALUES (?1, ?2, ?3, ?4, ?5)").bind(
      id,
      placeId,
      user.id,
      verdict,
      body,
    ),
    ...photoIds.map((pid, i) =>
      env.DB.prepare("UPDATE photos SET review_id = ?1, position = ?2 WHERE id = ?3 AND user_id = ?4 AND review_id IS NULL").bind(
        id,
        i,
        pid,
        user.id,
      ),
    ),
  ];
  await env.DB.batch(stmts);
  return id;
}

export async function updateReview(env: Env, user: User, id: string, input: { verdict?: unknown; body?: unknown }) {
  const r = await env.DB.prepare("SELECT user_id FROM reviews WHERE id = ?1").bind(id).first<{ user_id: number }>();
  if (!r) throw new HttpError(404, "点评不存在");
  if (r.user_id !== user.id) throw new HttpError(403, "只能修改自己的点评");
  const verdict = input.verdict !== undefined ? parseVerdict(input.verdict) : undefined;
  if (verdict === null) throw new HttpError(400, "评价必须是 必吃 / 可吃 / 果腹 / 拉完了 之一");
  await env.DB.prepare(
    "UPDATE reviews SET verdict = COALESCE(?1, verdict), body = COALESCE(?2, body), updated_at = ?3 WHERE id = ?4",
  )
    .bind(verdict ?? null, typeof input.body === "string" ? input.body.trim().slice(0, 5000) : null, now(), id)
    .run();
}

export async function deleteReview(env: Env, user: User, id: string) {
  const r = await env.DB.prepare("SELECT user_id FROM reviews WHERE id = ?1").bind(id).first<{ user_id: number }>();
  if (!r) throw new HttpError(404, "点评不存在");
  if (r.user_id !== user.id) throw new HttpError(403, "只能删除自己的点评");
  const { results } = await env.DB.prepare("SELECT r2_key FROM photos WHERE review_id = ?1").bind(id).all<{ r2_key: string }>();
  if (results.length) await env.PHOTOS.delete(results.map((p) => p.r2_key));
  await env.DB.batch([
    env.DB.prepare("DELETE FROM photos WHERE review_id = ?1").bind(id),
    env.DB.prepare("DELETE FROM reviews WHERE id = ?1").bind(id),
  ]);
}

/** Deletes a place only when nobody has reviewed it yet (avoid wiping friends' reviews). */
export async function deletePlace(env: Env, user: User, id: string) {
  const p = await env.DB.prepare(
    "SELECT created_by, (SELECT COUNT(*) FROM reviews WHERE place_id = places.id) AS n FROM places WHERE id = ?1",
  )
    .bind(id)
    .first<{ created_by: number; n: number }>();
  if (!p) throw new HttpError(404, "店铺不存在");
  if (p.created_by !== user.id) throw new HttpError(403, "只有添加者可以删除");
  if (p.n > 0) throw new HttpError(409, "已经有点评了，不能删除");
  await env.DB.prepare("DELETE FROM places WHERE id = ?1").bind(id).run();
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
  }
  return results.length;
}
