import type { Env } from "./env";
import { normalizeCity, parseJpAddress } from "../shared/jp";

/*
 * Turns Google Maps / Tabelog links into place info + public ratings.
 *  - Google: needs GOOGLE_MAPS_API_KEY (Places API "New") for rating; without it we still
 *    extract name & coordinates from the URL itself.
 *  - Tabelog: parsed from the restaurant page (JSON-LD + markup fallbacks).
 */

export interface LinkInfo {
  name?: string;
  address?: string;
  prefecture?: string;
  area?: string;
  genre?: string;
  lat?: number;
  lng?: number;
  google_url?: string;
  google_place_id?: string;
  google_rating?: number | null;
  google_count?: number | null;
  tabelog_url?: string;
  tabelog_rating?: number | null;
  tabelog_count?: number | null;
  warnings: string[];
}

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export type LinkKind = "google" | "tabelog";

export function classifyLink(raw: string): LinkKind | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  const h = u.hostname.toLowerCase();
  if (h === "tabelog.com" || h.endsWith(".tabelog.com")) return "tabelog";
  if (h === "maps.app.goo.gl" || h === "goo.gl" || h.startsWith("maps.google.")) return "google";
  if (/(^|\.)google\.[a-z.]+$/.test(h) && (u.pathname.startsWith("/maps") || u.searchParams.has("cid"))) return "google";
  if (h === "g.co" && u.pathname.startsWith("/kgs")) return "google";
  return null;
}

/** Canonical restaurant URL: https://tabelog.com/tokyo/A1303/A130301/13012345/ */
export function normalizeTabelog(raw: string): string | null {
  const m = raw.match(/tabelog\.com\/(?:(?:en|cn|tw|kr)\/)?([a-z]+\/A\d{4}\/A\d{6}\/\d+)/i);
  return m ? `https://tabelog.com/${m[1].toLowerCase().replace(/\/a(\d)/g, "/A$1")}/` : null;
}

async function expandRedirects(url: string): Promise<string> {
  let current = url;
  for (let i = 0; i < 6; i++) {
    const res = await fetch(current, { redirect: "manual", headers: { "user-agent": BROWSER_UA } });
    const loc = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && loc) {
      current = new URL(loc, current).toString();
      continue;
    }
    break;
  }
  return current;
}

export function parseGoogleUrl(url: string) {
  const u = new URL(url);
  const path = decodeURIComponent(u.pathname);
  let name: string | undefined;
  const pm = path.match(/\/maps\/place\/([^/]+)/);
  if (pm) name = pm[1].replace(/\+/g, " ").trim();
  const q = u.searchParams.get("q") ?? u.searchParams.get("query");
  let lat: number | undefined;
  let lng: number | undefined;
  const precise = url.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/);
  const at = path.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
  const qcoord = q?.match(/^\s*(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)\s*$/);
  const c = precise ?? at ?? qcoord;
  if (c) {
    lat = Number(c[1]);
    lng = Number(c[2]);
  }
  if (!name && q && !qcoord && !q.startsWith("place_id:")) name = q.replace(/\+/g, " ").trim();
  const placeId =
    u.searchParams.get("query_place_id") ??
    u.searchParams.get("place_id") ??
    q?.match(/place_id:([\w-]+)/)?.[1] ??
    url.match(/!1s(ChIJ[\w-]+)/)?.[1] ??
    undefined;
  return { name, lat, lng, placeId };
}

// ---------- Google Places API (New) ----------

const PLACE_FIELDS = [
  "id",
  "displayName",
  "formattedAddress",
  "location",
  "rating",
  "userRatingCount",
  "googleMapsUri",
  "primaryTypeDisplayName",
  "addressComponents",
];

interface GPlace {
  id: string;
  displayName?: { text: string };
  formattedAddress?: string;
  location?: { latitude: number; longitude: number };
  rating?: number;
  userRatingCount?: number;
  googleMapsUri?: string;
  primaryTypeDisplayName?: { text: string };
  addressComponents?: { longText: string; types: string[] }[];
}

export interface PlaceCandidate {
  google_place_id: string;
  name: string;
  address?: string;
  prefecture?: string;
  area?: string;
  genre?: string;
  lat?: number;
  lng?: number;
  google_url?: string;
  google_rating: number | null;
  google_count: number | null;
}

function fromGPlace(p: GPlace): PlaceCandidate {
  const comp = (t: string) => p.addressComponents?.find((c) => c.types.includes(t))?.longText;
  const address = p.formattedAddress?.replace(/^日本、\s*(〒\d{3}-\d{4}\s*)?/, "");
  const parsed = parseJpAddress(address);
  return {
    google_place_id: p.id,
    name: p.displayName?.text ?? "",
    address,
    prefecture: comp("administrative_area_level_1") ?? parsed.prefecture,
    area: parsed.city ?? normalizeCity(comp("locality")),
    genre: p.primaryTypeDisplayName?.text,
    lat: p.location?.latitude,
    lng: p.location?.longitude,
    google_url: p.googleMapsUri,
    google_rating: p.rating ?? null,
    google_count: p.userRatingCount ?? null,
  };
}

async function googleDetails(env: Env, placeId: string, fields = PLACE_FIELDS): Promise<GPlace | null> {
  if (!env.GOOGLE_MAPS_API_KEY) return null;
  const res = await fetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}?languageCode=ja`, {
    headers: { "X-Goog-Api-Key": env.GOOGLE_MAPS_API_KEY, "X-Goog-FieldMask": fields.join(",") },
  });
  if (!res.ok) {
    console.warn("places details", res.status, await res.text());
    return null;
  }
  return res.json();
}

export async function googleSearch(
  env: Env,
  query: string,
  near?: { lat: number; lng: number; radius?: number },
  limit = 5,
): Promise<PlaceCandidate[]> {
  if (!env.GOOGLE_MAPS_API_KEY) return [];
  const body: Record<string, unknown> = { textQuery: query, languageCode: "ja", regionCode: "JP", pageSize: limit };
  if (near) {
    body.locationBias = {
      circle: { center: { latitude: near.lat, longitude: near.lng }, radius: near.radius ?? 500 },
    };
  }
  const res = await fetch("https://places.googleapis.com/v1/places:searchText", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "X-Goog-Api-Key": env.GOOGLE_MAPS_API_KEY,
      "X-Goog-FieldMask": PLACE_FIELDS.map((f) => `places.${f}`).join(","),
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    console.warn("places search", res.status, await res.text());
    return [];
  }
  const data = (await res.json()) as { places?: GPlace[] };
  return (data.places ?? []).map(fromGPlace);
}

async function resolveGoogle(env: Env, raw: string, info: LinkInfo, knownPlaceId?: string) {
  const expanded = knownPlaceId ? raw : await expandRedirects(raw);
  const parsed = parseGoogleUrl(expanded);
  if (knownPlaceId) parsed.placeId = knownPlaceId;
  info.google_url = raw.trim();
  info.name ??= parsed.name;
  if (parsed.lat !== undefined) {
    info.lat ??= parsed.lat;
    info.lng ??= parsed.lng;
  }
  if (!env.GOOGLE_MAPS_API_KEY) {
    info.warnings.push("未配置 GOOGLE_MAPS_API_KEY，无法获取 Google 评分");
    return;
  }
  let cand: PlaceCandidate | undefined;
  if (parsed.placeId) {
    const d = await googleDetails(env, parsed.placeId);
    if (d) cand = fromGPlace(d);
  }
  if (!cand && parsed.name) {
    const near = parsed.lat !== undefined ? { lat: parsed.lat, lng: parsed.lng!, radius: 200 } : undefined;
    cand = (await googleSearch(env, parsed.name, near, 1))[0];
  }
  if (!cand) {
    info.warnings.push("Google 上没找到这家店");
    return;
  }
  applyCandidate(info, cand);
}

export function applyCandidate(info: LinkInfo, cand: PlaceCandidate) {
  info.google_place_id = cand.google_place_id;
  info.google_rating = cand.google_rating;
  info.google_count = cand.google_count;
  if (cand.google_url) info.google_url = cand.google_url;
  info.name ??= cand.name;
  info.address ??= cand.address;
  info.prefecture ??= cand.prefecture;
  info.area ??= cand.area;
  info.genre ??= cand.genre;
  if (cand.lat !== undefined && cand.lng !== undefined) {
    // Places API coordinates are more trustworthy than URL viewport centres
    info.lat = cand.lat;
    info.lng = cand.lng;
  }
}

// ---------- Tabelog ----------

export interface TabelogData {
  name?: string;
  address?: string;
  prefecture?: string;
  area?: string;
  genre?: string;
  lat?: number;
  lng?: number;
  rating: number | null;
  count: number | null;
}

function decodeEntities(s: string) {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

export function parseTabelogHtml(html: string): TabelogData {
  const out: TabelogData = { rating: null, count: null };
  for (const m of html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    let data: any;
    try {
      data = JSON.parse(m[1]);
    } catch {
      continue;
    }
    const items = Array.isArray(data) ? data : data["@graph"] ?? [data];
    for (const ld of items) {
      if (!ld || typeof ld !== "object") continue;
      if (ld.aggregateRating || ld["@type"] === "Restaurant" || ld["@type"] === "FoodEstablishment") {
        out.name ??= ld.name;
        const a = ld.address;
        if (a && typeof a === "object") {
          out.address ??= [a.addressRegion, a.addressLocality, a.streetAddress].filter(Boolean).join("");
          out.area ??= a.addressLocality;
        }
        if (ld.geo?.latitude) {
          out.lat = Number(ld.geo.latitude);
          out.lng = Number(ld.geo.longitude);
        }
        if (ld.servesCuisine) out.genre ??= Array.isArray(ld.servesCuisine) ? ld.servesCuisine.join("、") : ld.servesCuisine;
        const r = Number(ld.aggregateRating?.ratingValue);
        if (r > 0) out.rating = r;
        const n = Number(ld.aggregateRating?.ratingCount ?? ld.aggregateRating?.reviewCount);
        if (n > 0) out.count = n;
      }
    }
  }
  if (out.rating === null) {
    const r = html.match(/rdheader-rating__score-val-dtl[^>]*>\s*([\d.]+)\s*</);
    if (r && Number(r[1]) > 0) out.rating = Number(r[1]);
  }
  if (out.count === null) {
    const n = html.match(/rdheader-rating__review-target[\s\S]{0,200}?<em class="num">\s*([\d,]+)/);
    if (n) out.count = Number(n[1].replace(/,/g, ""));
  }
  if (!out.name) {
    const t = html.match(/<meta property="og:title" content="([^"]+)"/);
    if (t) out.name = decodeEntities(t[1]).split(/\s*[(（-]/)[0].trim();
  } else {
    out.name = decodeEntities(out.name);
  }
  if (out.address) {
    const parsed = parseJpAddress(out.address);
    out.prefecture = parsed.prefecture;
    out.area = parsed.city ?? normalizeCity(out.area);
  }
  if (out.lat === undefined) {
    const c =
      html.match(/[?&;]center=(-?\d+\.\d+),(-?\d+\.\d+)/) ??
      html.match(/data-lat="(-?\d+\.\d+)"[^>]*data-lng="(-?\d+\.\d+)"/);
    if (c) {
      out.lat = Number(c[1]);
      out.lng = Number(c[2]);
    }
  }
  return out;
}

export async function fetchTabelog(url: string): Promise<TabelogData | null> {
  const res = await fetch(url, {
    headers: {
      "user-agent": BROWSER_UA,
      "accept-language": "ja,en;q=0.8",
      accept: "text/html,application/xhtml+xml",
    },
    cf: { cacheTtl: 3600 },
  } as RequestInit);
  if (!res.ok) {
    console.warn("tabelog", res.status, url);
    return null;
  }
  return parseTabelogHtml(await res.text());
}

async function resolveTabelog(env: Env, raw: string, info: LinkInfo) {
  const url = normalizeTabelog(raw);
  if (!url) {
    info.warnings.push("看不懂这个食べログ链接，需要是店铺页面");
    return;
  }
  info.tabelog_url = url;
  const t = await fetchTabelog(url);
  if (!t) {
    info.warnings.push("食べログ页面抓取失败（可能被限流），稍后会自动重试");
    return;
  }
  info.tabelog_rating = t.rating;
  info.tabelog_count = t.count;
  info.name ??= t.name;
  info.address ??= t.address;
  info.prefecture ??= t.prefecture;
  info.area ??= t.area;
  info.genre ??= t.genre;
  if (t.lat !== undefined && info.lat === undefined) {
    info.lat = t.lat;
    info.lng = t.lng;
  }
}

/** Resolve any combination of links into one merged LinkInfo. Google wins for location. */
export async function resolveLinks(
  env: Env,
  links: { google_url?: string | null; tabelog_url?: string | null; google_place_id?: string | null },
) {
  const info: LinkInfo = { warnings: [] };
  const placeId = links.google_place_id?.trim() || undefined;
  const google =
    links.google_url?.trim() || (placeId ? `https://www.google.com/maps/place/?q=place_id:${placeId}` : undefined);
  const tabelog = links.tabelog_url?.trim();
  if (google) {
    try {
      await resolveGoogle(env, google, info, placeId);
    } catch (e) {
      console.warn(e);
      info.warnings.push("Google 链接解析失败");
    }
  }
  if (tabelog) {
    try {
      await resolveTabelog(env, tabelog, info);
    } catch (e) {
      console.warn(e);
      info.warnings.push("食べログ链接解析失败");
    }
  }
  // Only a Tabelog link: try to find the same shop on Google for the second rating
  if (!google && info.name && !info.google_place_id && env.GOOGLE_MAPS_API_KEY) {
    const near = info.lat !== undefined ? { lat: info.lat, lng: info.lng!, radius: 150 } : undefined;
    const cand = (await googleSearch(env, info.name, near, 1))[0];
    if (cand && (!near || distanceM(near, cand) < 300)) applyCandidate(info, cand);
  }
  return info;
}

export function distanceM(a: { lat: number; lng: number }, b: { lat?: number; lng?: number }) {
  if (b.lat === undefined || b.lng === undefined) return Infinity;
  const R = 6371000;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

/** Re-fetch public ratings for an existing place. */
export async function freshRatings(
  env: Env,
  place: { google_place_id: string | null; tabelog_url: string | null },
) {
  const out: { google_rating?: number | null; google_count?: number | null; tabelog_rating?: number | null; tabelog_count?: number | null } = {};
  if (place.google_place_id) {
    const d = await googleDetails(env, place.google_place_id, ["rating", "userRatingCount"]).catch((e) => {
      console.warn("google refresh", e);
      return null;
    });
    if (d) {
      out.google_rating = d.rating ?? null;
      out.google_count = d.userRatingCount ?? null;
    }
  }
  if (place.tabelog_url) {
    const t = await fetchTabelog(place.tabelog_url).catch((e) => {
      console.warn("tabelog refresh", e);
      return null;
    });
    // Keep the last known rating when the page could not be parsed
    if (t && t.rating !== null) {
      out.tabelog_rating = t.rating;
      out.tabelog_count = t.count;
    }
  }
  return out;
}
