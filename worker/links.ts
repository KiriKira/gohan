import type { Env } from "./env";
import { normalizeCity, parseJpAddress } from "../shared/jp";
import { GoogleBudgetError, currentSource, isDailyRefusal, openGate, pauseKey, recordCall, slotOrder, type Gate, type Method, type Slot } from "./google";

/*
 * Turns Google Maps / Tabelog links into place info + public ratings.
 *  - Google: needs GOOGLE_MAPS_API_KEY (Places API "New") for rating; without it we still
 *    extract name & coordinates from the URL itself.
 *  - Tabelog: parsed from the restaurant page (JSON-LD + markup fallbacks), loaded through
 *    Browser Run because Tabelog refuses plain fetches from Cloudflare. A Google link alone is
 *    matched to its Tabelog page through Tabelog's keyword search.
 */

export interface LinkInfo {
  name?: string;
  address?: string;
  prefecture?: string;
  area?: string;
  genre?: string;
  /** Where genre came from: Tabelog's beats Google's place type */
  genre_src?: "tabelog" | "google";
  /** Google's place type (e.g. ラーメン屋), also when Tabelog's genre won */
  google_genre?: string;
  lat?: number;
  lng?: number;
  google_url?: string;
  google_place_id?: string;
  google_rating?: number | null;
  google_count?: number | null;
  tabelog_url?: string;
  tabelog_rating?: number | null;
  tabelog_count?: number | null;
  /** A photo of the shop from Tabelog (tblg.k-img.com) */
  tabelog_image?: string;
  /** Google link without a Tabelog link: same-name shops found on Tabelog when no single one fits */
  tabelog_candidates?: TabelogCandidate[];
  warnings: string[];
}

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export type LinkKind = "google" | "tabelog";

/**
 * The link inside whatever was pasted: share sheets add the shop name ("ラーメン海鳴 … https://…"),
 * and people drop the scheme ("tabelog.com/fukuoka/…").
 */
export function extractUrl(raw: string | null | undefined): string | undefined {
  const s = raw?.trim();
  if (!s) return undefined;
  const withScheme = s.match(/https?:\/\/[^\s"'<>（）「」、]+/i)?.[0];
  if (withScheme) return withScheme;
  const bare = s.match(/(?:^|\s)((?:[\w-]+\.)*(?:tabelog\.com|goo\.gl|g\.co|google\.[a-z.]+)\/[^\s"'<>（）「」、]*)/i)?.[1];
  return bare ? `https://${bare}` : s;
}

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

const SHORT_HOSTS = new Set(["maps.app.goo.gl", "goo.gl", "g.co"]);

function isGoogleHost(h: string) {
  return /(^|\.)google\.[a-z.]+$/.test(h);
}

/** A URL we can read place info from without loading it (Google itself blocks datacenter fetches). */
function isMapsUrl(u: URL) {
  const h = u.hostname.toLowerCase();
  return h.startsWith("maps.google.") || (isGoogleHost(h) && (u.pathname.startsWith("/maps") || u.searchParams.has("cid")));
}

const NAV_HEADERS = {
  "user-agent": BROWSER_UA,
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "accept-language": "ja,en;q=0.8",
  // Without these Google answers a short link with an HTML page instead of the 302
  "sec-fetch-dest": "document",
  "sec-fetch-mode": "navigate",
  "sec-fetch-site": "none",
  "sec-fetch-user": "?1",
  "upgrade-insecure-requests": "1",
};

function mapsUrlIn(text: string): string | undefined {
  const t = text.replace(/\\\//g, "/").replace(/\\u0026|&amp;/g, "&").replace(/\\u003d/g, "=");
  return t.match(/https:\/\/(?:www\.google\.[a-z.]+\/maps\/(?:place|search)|maps\.google\.[a-z.]+\/maps\?)[^"'<>\s\\]*/)?.[0];
}

/**
 * Follows a share link (maps.app.goo.gl/…) only until it reaches a Google Maps URL. Loading the
 * Maps page itself from a Worker lands on consent.google.com or /sorry/, which carries nothing.
 * When Google will not redirect a Worker at all, a real browser (Browser Run) does it.
 */
export async function expandRedirects(url: string, env?: Env): Promise<string> {
  const start = new URL(url);
  if (!SHORT_HOSTS.has(start.hostname.toLowerCase())) return unwrapConsent(url);
  const cached = await cacheGet<string>(`expand:${url}`);
  if (cached) return cached;
  let current = url;
  for (let i = 0; i < 6; i++) {
    current = unwrapConsent(current);
    const u = new URL(current);
    if (isMapsUrl(u) || !SHORT_HOSTS.has(u.hostname.toLowerCase())) break;
    const res = await fetch(current, { redirect: "manual", headers: NAV_HEADERS });
    const loc = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && loc) {
      await res.body?.cancel();
      current = new URL(loc, current).toString();
      continue;
    }
    // Some share pages answer 200 with the target inside the page
    const found = mapsUrlIn(await res.text());
    if (found) current = found;
    else console.warn("short link not redirected", res.status, current);
    break;
  }
  if (env && SHORT_HOSTS.has(new URL(current).hostname.toLowerCase())) {
    const page = await browserContent(env, current, BROWSER_DAILY_MS, ["document"]).catch((e) => {
      console.warn("browser expand", e);
      return null;
    });
    if (page?.finalUrl) current = unwrapConsent(page.finalUrl);
  }
  if (current !== url) await cachePut(`expand:${url}`, current, 7 * 86400);
  return current;
}

/** Consent / bot-check pages keep the real target in ?continue= */
function unwrapConsent(url: string): string {
  let current = url;
  for (let i = 0; i < 3; i++) {
    const u = new URL(current);
    if (!(u.hostname.toLowerCase().startsWith("consent.") || u.pathname.startsWith("/sorry"))) break;
    const next = u.searchParams.get("continue");
    if (!next) break;
    current = next;
  }
  return current;
}

export function parseGoogleUrl(url: string) {
  const u = new URL(url);
  let path = u.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {}
  const clean = (s: string) => s.replace(/\+/g, " ").replace(/\s+/g, " ").trim();
  // /maps/place/NAME/…, /maps/search/NAME/…
  const pm = path.match(/\/maps\/(?:place|search)\/([^/@]+)/);
  let name = pm ? clean(pm[1]) : undefined;
  const q = u.searchParams.get("q") ?? u.searchParams.get("query") ?? u.searchParams.get("destination") ?? undefined;
  let lat: number | undefined;
  let lng: number | undefined;
  const precise = url.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/);
  const at = path.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
  const coordRe = /^\s*(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)\s*$/;
  const qcoord = q?.match(coordRe) ?? (u.searchParams.get("ll") ?? "").match(coordRe);
  const c = precise ?? at ?? qcoord;
  if (c) {
    lat = Number(c[1]);
    lng = Number(c[2]);
  }
  // ?q= from app share links is often "店名, 住所" or "店名 住所": good as a search query,
  // too long as a display name (the Places API result supplies that).
  let query = name;
  if (q && !q.match(coordRe) && !q.startsWith("place_id:")) {
    query ??= clean(q);
    name ??= clean(q.split(/[,，、]/)[0]);
  }
  const placeId =
    u.searchParams.get("query_place_id") ??
    u.searchParams.get("place_id") ??
    q?.match(/place_id:([\w-]+)/)?.[1] ??
    url.match(/!1s(ChIJ[\w-]+)/)?.[1] ??
    undefined;
  // Feature id "0x…:0x…" (data=…!1s0x…:0x… or ftid=) — the second half is the CID
  const fid = u.searchParams.get("ftid") ?? url.match(/!1s(0x[0-9a-f]+:0x[0-9a-f]+)/i)?.[1];
  const cid = u.searchParams.get("cid") ?? (fid ? BigInt(fid.split(":")[1]).toString() : undefined);
  return { name, query, lat, lng, placeId, cid };
}

// ---------- Google Places API (New) ----------

/*
 * The field mask decides the SKU a call is billed as, by its most expensive field:
 *   ids         the place id alone. Text Search for ids is free without limit at Google.
 *   pro         name, address, location …: enough to list and preview places.
 *   enterprise  the same plus rating / userRatingCount: for saving a place and refreshing it.
 *
 * Place Details and Text Search are separate SKUs with free usage of their own, and either can
 * answer with ratings. So a lookup first finds the place id (from the link, an earlier match, or
 * a free ids search), then asks whichever of the two has more left on the first key that can take
 * it, and moves on to the other SKU and the next key when one is used up or refused: see
 * matchPlace() and placeById(). What each key may take comes from its budgets (google.ts).
 */
type Tier = "pro" | "enterprise";
const PRO_FIELDS = ["id", "displayName", "formattedAddress", "location", "googleMapsUri", "primaryTypeDisplayName", "addressComponents"];
const FIELDS: Record<Tier | "ids", string[]> = {
  ids: ["id"],
  pro: PRO_FIELDS,
  enterprise: [...PRO_FIELDS, "rating", "userRatingCount"],
};

/** Places results are kept this long (Cache API, per data centre): a preview and the save that follows share them. */
const GOOGLE_TTL = 3600;

interface GPlace {
  id: string;
  displayName?: { text: string };
  formattedAddress?: string;
  location?: { latitude: number; longitude: number };
  rating?: number;
  userRatingCount?: number;
  googleMapsUri?: string;
  primaryTypeDisplayName?: { text: string };
  addressComponents?: { longText?: string; types?: string[] }[];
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
  /** From the API's googleMapsUri; matches maps.google.com/?cid=… links */
  cid?: string;
  /** undefined: not asked for (a "pro" lookup); null: Google has none */
  google_rating?: number | null;
  google_count?: number | null;
}

/**
 * The one form we store for a Google place, whatever link was pasted (share links, ?cid=,
 * /maps/search/?query=, /maps/place/…): Google's documented Maps URL, which opens the exact
 * place on the web and in the app. https://developers.google.com/maps/documentation/urls/get-started
 */
export function googlePlaceUrl(name: string | undefined, placeId: string) {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(name || "place")}&query_place_id=${encodeURIComponent(placeId)}`;
}

function fromGPlace(p: GPlace, tier: Tier): PlaceCandidate {
  // Some components come without `types`
  const comp = (t: string) => p.addressComponents?.find((c) => c.types?.includes(t))?.longText;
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
    google_url: googlePlaceUrl(p.displayName?.text, p.id),
    cid: cidOf(p.googleMapsUri),
    ...(tier === "enterprise" ? { google_rating: p.rating ?? null, google_count: p.userRatingCount ?? null } : {}),
  };
}

/** Primary key first, then the fallback (GOOGLE_MAPS_API_KEY_FALLBACK). */
export function googleKeys(env: Env): string[] {
  return [env.GOOGLE_MAPS_API_KEY, env.GOOGLE_MAPS_API_KEY_FALLBACK].filter((k): k is string => !!k?.trim()).map((k) => k.trim());
}

/**
 * One Places API call on one key: counted and logged. Returns null when Google refused the key
 * (rate-limited, out of quota, not allowed), which is then paused: the caller tries the next slot.
 */
async function placesCall(env: Env, gate: Gate, slot: Slot, path: string, body?: unknown): Promise<Response | null> {
  if (gate.shut(slot)) return null;
  const [method, tier] = slot.op.split(".") as [Method, Tier | "ids"];
  const t0 = Date.now();
  const res = await fetch(`https://places.googleapis.com/v1/${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      "X-Goog-Api-Key": googleKeys(env)[slot.key],
      "X-Goog-FieldMask": FIELDS[tier].map((f) => (body ? `places.${f}` : f)).join(","),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  await recordCall(env, slot.op, slot.key, res.status, Date.now() - t0);
  // 429 = rate limit / quota, which Google keeps per method; 403 = key disabled or restricted
  if (res.status !== 429 && res.status !== 403) return res;
  const text = await res.text();
  console.warn("places key", slot.key, slot.op, res.status, text.slice(0, 1500));
  const what = res.status === 403 ? null : method;
  const wholeDay = isDailyRefusal(res.status, text);
  gate.refused(slot.key, what, wholeDay);
  await pauseKey(env, slot.key, what, wholeDay);
  return null;
}

interface Near {
  lat: number;
  lng: number;
  radius?: number;
}

const cleanQuery = (q: string) => q.normalize("NFKC").replace(/\s+/g, " ").trim();
// ~100 m grid: a map nudge doesn't make it a new search
const nearKey = (near?: Near) => (near ? `${near.lat.toFixed(3)},${near.lng.toFixed(3)},${near.radius ?? 500}` : "-");

/** Text Search on the first of these slots that answers. null: none did. */
async function searchOn(env: Env, gate: Gate, slots: Slot[], query: string, near: Near | undefined, limit: number): Promise<GPlace[] | null> {
  const body: Record<string, unknown> = { textQuery: query, languageCode: "ja", regionCode: "JP", pageSize: limit };
  if (near) {
    body.locationBias = {
      circle: { center: { latitude: near.lat, longitude: near.lng }, radius: near.radius ?? 500 },
    };
  }
  for (const slot of slots) {
    const res = await placesCall(env, gate, slot, "places:searchText", body);
    if (!res) continue;
    if (res.ok) return ((await res.json()) as { places?: GPlace[] }).places ?? [];
    console.warn("places search", res.status, await res.text());
    return [];
  }
  return null;
}

/**
 * Places results go through the Cache API for people (a preview and the save right after share
 * one call), not for the cron: it never asks twice, and each cache read or write is one more
 * subrequest out of the run's limit.
 */
const placesCached = () => currentSource() !== "cron";

const placeKey = (id: string, tier: Tier) => `gplace:${tier}:${id}`;

async function cachedPlace(id: string, tier: Tier): Promise<PlaceCandidate | null> {
  if (!placesCached()) return null;
  const full = await cacheGet<GPlace>(placeKey(id, "enterprise"));
  if (full) return fromGPlace(full, "enterprise");
  const lite = tier === "pro" ? await cacheGet<GPlace>(placeKey(id, "pro")) : null;
  return lite && fromGPlace(lite, "pro");
}

const cachePlace = async (p: GPlace, tier: Tier) => {
  if (placesCached()) await cachePut(placeKey(p.id, tier), p, GOOGLE_TTL);
};

/**
 * Candidates for the search box and search_google_places: names and addresses, no ratings
 * (fetched once, when a place is added). Same query, same results for an hour.
 */
export async function googleSearch(env: Env, query: string, near?: Near, limit = 5): Promise<PlaceCandidate[]> {
  const keys = googleKeys(env).length;
  const q = cleanQuery(query);
  if (!keys || !q) return [];
  const key = `gsearch:pro:${limit}:${nearKey(near)}:${q}`;
  let places = await cacheGet<GPlace[]>(key);
  if (!places) {
    const gate = await openGate(env, keys);
    places = await searchOn(env, gate, gate.slots("searchText.pro"), q, near, limit);
    if (!places) throw gate.refusal(["searchText.pro"]);
    await cachePut(key, places, GOOGLE_TTL);
  }
  return places.map((p) => fromGPlace(p, "pro"));
}

// ---------- places already on the list ----------

/** What the list has on a place: answers a lookup of the same shop without asking Google or Tabelog. */
interface ListedPlace {
  name: string;
  address: string | null;
  prefecture: string | null;
  area: string | null;
  genre: string | null;
  genre_src: string | null;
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
}

async function listedPlace(env: Env, by: "google_place_id" | "tabelog_url", value: string): Promise<ListedPlace | null> {
  return env.DB.prepare(
    `SELECT name, address, prefecture, area, genre, genre_src, lat, lng, google_url, google_place_id, google_rating, google_count,
       tabelog_url, tabelog_rating, tabelog_count, tabelog_image FROM places WHERE ${by} = ?1`,
  )
    .bind(value)
    .first<ListedPlace>();
}

/** listed: it came from our own list */
type Found = PlaceCandidate & { listed?: ListedPlace };

function fromListed(p: ListedPlace): Found {
  return {
    google_place_id: p.google_place_id!,
    name: p.name,
    address: p.address ?? undefined,
    prefecture: p.prefecture ?? undefined,
    area: p.area ?? undefined,
    lat: p.lat,
    lng: p.lng,
    google_url: p.google_url ?? googlePlaceUrl(p.name, p.google_place_id!),
    google_rating: p.google_rating,
    google_count: p.google_count,
    listed: p,
  };
}

// ---------- finding a place on Google ----------

/** How to find the place by Text Search too, when Place Details can't be asked. */
interface SearchBy {
  query?: string;
  near?: Near;
  /** This query is what found the id, so a search is as sure to return it as Place Details */
  exact?: boolean;
}

/**
 * Which of Place Details and Text Search to ask first: key by key in the gate's order, and on
 * one key the call with more left, so both SKUs' free usage gets used. Even: Text Search, keeping
 * Place Details for lookups that have nothing but an id; without limits: Place Details, the
 * cheaper one.
 */
function byMostLeft(details: Slot[], search: Slot[]): Slot[] {
  const left = (s?: Slot) => (s ? s.left ?? Infinity : -1);
  const keys = [...new Set([...details, ...search].sort(slotOrder).map((s) => s.key))];
  return keys.flatMap((key) => {
    const d = details.find((s) => s.key === key);
    const t = search.find((s) => s.key === key);
    const detailsFirst = left(d) > left(t) || left(d) === Infinity;
    return (detailsFirst ? [d, t] : [t, d]).filter((s): s is Slot => !!s);
  });
}

interface LookupOpts {
  /** Ask Google even if the place is on the list already (to refresh or edit it) */
  fresh?: boolean;
  /** Only a rating will do: without one, fail rather than fall back to the Pro fields */
  ratingOnly?: boolean;
}

/**
 * A place whose Google id is known. null: Google doesn't know the id. When no key can fetch a
 * rating any more, an "enterprise" lookup settles for the Pro fields (google_rating undefined):
 * the place can be saved, and the cron fetches its rating later. Throws GoogleBudgetError when
 * no key can answer at all.
 */
async function placeById(env: Env, id: string, tier: Tier, by: SearchBy, opts: LookupOpts = {}, gate?: Gate): Promise<Found | null> {
  const listed = opts.fresh ? null : await listedPlace(env, "google_place_id", id);
  if (listed) return fromListed(listed);
  const cached = await cachedPlace(id, tier);
  if (cached) return cached;
  gate ??= await openGate(env, googleKeys(env).length);
  const query = by.query && cleanQuery(by.query);
  const tiers: Tier[] = tier === "enterprise" && !opts.ratingOnly ? ["enterprise", "pro"] : [tier];
  let missed = false;
  for (const t of tiers) {
    const details = gate.slots(`details.${t}`);
    const search = query ? gate.slots(`searchText.${t}`) : [];
    for (const slot of by.exact ? byMostLeft(details, search) : [...details, ...search]) {
      let place: GPlace | undefined;
      if (slot.op.startsWith("details.")) {
        const res = await placesCall(env, gate, slot, `places/${encodeURIComponent(id)}?languageCode=ja`);
        if (!res) continue;
        if (!res.ok) {
          console.warn("places details", res.status, await res.text());
          return null;
        }
        place = (await res.json()) as GPlace;
      } else {
        // A search that came back without the place would do so on every key
        const places = missed ? null : await searchOn(env, gate, [slot], query!, by.near, 5);
        place = places?.find((p) => p.id === id);
        if (places && !place) missed = true;
        if (!place) continue;
      }
      await cachePlace(place, t);
      return fromGPlace(place, t);
    }
  }
  throw gate.refusal([`details.${tier}`, `searchText.${tier}`]);
}

/*
 * Which place a search came to, kept in D1: the same link previewed, added or added again later
 * needs no second search. Only the place id, which Google allows storing.
 */
async function savedMatch(env: Env, key: string): Promise<string | undefined> {
  const row = await env.DB.prepare("SELECT place_id FROM google_matches WHERE query = ?1")
    .bind(key)
    .first<{ place_id: string }>()
    .catch(() => null);
  return row?.place_id;
}

async function saveMatch(env: Env, key: string, placeId: string) {
  await env.DB.prepare(
    `INSERT INTO google_matches (query, place_id) VALUES (?1, ?2)
     ON CONFLICT (query) DO UPDATE SET place_id = excluded.place_id, created_at = unixepoch()`,
  )
    .bind(key, placeId)
    .run()
    .catch((e) => console.warn("google match not saved", String(e)));
}

/**
 * The place a query finds, near a spot. With a cid (Places API's googleMapsUri carries it) the
 * result with that cid wins; strict: nothing else will do. undefined: not found.
 */
async function matchPlace(
  env: Env,
  rawQuery: string,
  near: Near | undefined,
  tier: Tier,
  opts: LookupOpts & { cid?: string; strict?: boolean } = {},
): Promise<Found | undefined> {
  const { cid, strict } = opts;
  const query = cleanQuery(rawQuery);
  if (!query) return undefined;
  const by: SearchBy = { query, near, exact: true };
  const key = [query, nearKey(near), cid ?? "", strict ? "strict" : ""].join("|");
  const known = placesCached() ? await savedMatch(env, key) : undefined;
  if (known) {
    const found = await placeById(env, known, tier, by, opts);
    if (found) return found;
  }
  const pick = (places: GPlace[]) =>
    (cid ? places.find((p) => cidOf(p.googleMapsUri) === cid) : undefined) ?? (cid && strict ? undefined : places[0]);
  const limit = cid ? 5 : 1;
  const gate = await openGate(env, googleKeys(env).length);
  // Finding the id first costs nothing where ids searches are free, and spares the paid call when
  // there is no such place or it is on the list already. Telling cids apart takes the Pro fields.
  const find = async (slots: Slot[]) => {
    const places = await searchOn(env, gate, slots, query, near, limit);
    if (!places) return null;
    const p = pick(places);
    if (!p) return undefined;
    if (placesCached()) await saveMatch(env, key, p.id);
    return (await placeById(env, p.id, tier, by, opts, gate)) ?? undefined;
  };
  const finders = cid && tier === "pro" ? [] : gate.slots(cid ? "searchText.pro" : "searchText.ids");
  const free = finders.filter((s) => !s.daily);
  let found = free.length ? await find(free) : null;
  if (found !== null) return found;
  // No free way to the id (e.g. only a Demo key, where every call counts): search for everything at once
  const direct = async (t: Tier) => {
    const places = await searchOn(env, gate, gate.slots(`searchText.${t}`), query, near, limit);
    if (!places) return null;
    const p = pick(places);
    if (!p) return undefined;
    await cachePlace(p, t);
    if (placesCached()) await saveMatch(env, key, p.id);
    const listed = opts.fresh ? null : await listedPlace(env, "google_place_id", p.id);
    return listed ? fromListed(listed) : fromGPlace(p, t);
  };
  found = await direct(tier);
  // Text Search is used up for this tier: Place Details may not be, or the Pro fields have to do
  if (found === null && finders.length) found = await find(gate.slots(finders[0].op));
  if (found === null && tier === "enterprise") found = await direct("pro");
  if (found === null) throw gate.refusal([`searchText.${tier}`, `details.${tier}`]);
  return found;
}

/** What we already know about the place, for links that carry no name (e.g. maps.google.com/?cid=…). */
export interface PlaceHint {
  name?: string;
  lat?: number;
  lng?: number;
}

const cidOf = (url?: string) => {
  try {
    return url ? new URL(url).searchParams.get("cid") ?? undefined : undefined;
  } catch {
    return undefined;
  }
};

/** Fills in what Google knows about the linked place. Returns our own entry when it is on the list already. */
async function resolveGoogle(
  env: Env,
  raw: string,
  info: LinkInfo,
  opts: { placeId?: string; hint?: PlaceHint; tier?: Tier; fresh?: boolean } = {},
): Promise<ListedPlace | undefined> {
  const { placeId: knownPlaceId, hint = {}, tier = "enterprise", fresh } = opts;
  const expanded = knownPlaceId ? raw : await expandRedirects(raw.trim(), env);
  const parsed = parseGoogleUrl(expanded);
  if (knownPlaceId) parsed.placeId = knownPlaceId;
  info.google_url = raw.trim();
  if (parsed.lat !== undefined) {
    info.lat ??= parsed.lat;
    info.lng ??= parsed.lng;
  }
  if (!googleKeys(env).length) {
    info.name ??= parsed.name;
    info.warnings.push("未配置 GOOGLE_MAPS_API_KEY，无法获取 Google 评分");
    return;
  }
  let cand: Found | undefined;
  const hintNear = hint.lat !== undefined && hint.lng !== undefined ? { lat: hint.lat, lng: hint.lng, radius: 300 } : undefined;
  const near = parsed.lat !== undefined ? { lat: parsed.lat, lng: parsed.lng!, radius: 300 } : hintNear;
  try {
    if (parsed.placeId) {
      cand = (await placeById(env, parsed.placeId, tier, { query: parsed.query ?? hint.name, near }, { fresh })) ?? undefined;
    }
    if (!cand && parsed.query) {
      cand = await matchPlace(env, parsed.query, near, tier, { cid: parsed.cid, fresh });
      // "店名 住所" can be too specific: retry with the name alone
      if (!cand && parsed.name && parsed.name !== parsed.query) cand = await matchPlace(env, parsed.name, near, tier, { cid: parsed.cid, fresh });
    }
    // A link without a name or place id (maps.google.com/?cid=…): search by the name we know,
    // and only accept the exact CID, or (without one) a result right next to the known spot
    if (!cand && !parsed.placeId && !parsed.query && hint.name) {
      const c = await matchPlace(env, hint.name, near, tier, { cid: parsed.cid, strict: true, fresh });
      if (c && (parsed.cid || (near && distanceM(near, c) < 300))) cand = c;
    }
  } catch (e) {
    // Out of Google budget: keep what the link itself says (the caller adds the warning)
    if (e instanceof GoogleBudgetError) info.name ??= parsed.name;
    throw e;
  }
  if (!cand) {
    console.warn("google not found", JSON.stringify({ raw: raw.slice(0, 200), expanded: expanded.slice(0, 300), parsed }));
    info.name ??= parsed.name;
    info.warnings.push(
      parsed.query || parsed.placeId
        ? "Google 上没找到这家店"
        : "这个 Google 链接里读不出店名，换成「分享」里的链接或直接搜店名试试",
    );
    return;
  }
  // The Places API name beats whatever the URL said
  if (!info.name || info.name === parsed.name) info.name = cand.name || info.name;
  applyCandidate(info, cand);
  if (tier === "enterprise" && cand.google_rating === undefined) info.warnings.push(GOOGLE_SKIPPED);
  return cand.listed;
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
  info.google_genre = cand.genre;
  if (!info.genre && cand.genre) {
    info.genre = cand.genre;
    info.genre_src = "google";
  }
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
  image?: string;
}

/** Only real shop photos from Tabelog's image CDN (not its generic share icon). */
export function tabelogImage(url: string | undefined | null): string | undefined {
  if (!url) return undefined;
  const u = decodeEntities(url).trim();
  // e.g. …/restaurant/images/Rvw/199281/640x640_rect_<hash>.jpg, or the og:image form
  // …/resize/640x640c/restaurant/images/Rvw/199281/<hash>.jpg?token=…&api=v2
  return /^https:\/\/tblg\.k-img\.com\/(?:resize\/\w+\/)?restaurant\/images\/[\w./-]+\.(?:jpe?g|png|webp)(?:\?[\w=&%.-]*)?$/i.test(u)
    ? u
    : undefined;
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
        out.image ??= tabelogImage([ld.image].flat().find((x) => typeof x === "string"));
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
  out.image ??= tabelogImage(html.match(/<meta property="og:image" content="([^"]+)"/)?.[1]);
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

// ---------- small shared cache (Cache API, per data centre) ----------

const CACHE_ORIGIN = "https://cache.gohan.internal/";
const cache = () => caches.open("gohan");

async function cacheGet<T>(key: string): Promise<T | null> {
  try {
    const hit = await (await cache()).match(CACHE_ORIGIN + encodeURIComponent(key));
    return hit ? ((await hit.json()) as T) : null;
  } catch {
    return null;
  }
}

async function cachePut(key: string, value: unknown, ttlSeconds: number) {
  try {
    await (await cache()).put(
      CACHE_ORIGIN + encodeURIComponent(key),
      new Response(JSON.stringify(value), {
        headers: { "content-type": "application/json", "cache-control": `max-age=${ttlSeconds}` },
      }),
    );
  } catch (e) {
    console.warn("cache put", e);
  }
}

// ---------- Browser Run ----------
/*
 * Tabelog answers 403 to plain fetches from Cloudflare's network, so its pages are loaded through
 * Browser Run (the BROWSER binding) with JavaScript and sub-resources off: ~2 s of browser time.
 * Workers Free allows 10 browser minutes a day and one quick action every 10 seconds: usage is
 * tracked in `settings` (stopping at 8 minutes) and calls are spaced out / retried once on 429.
 */
export const BROWSER_DAILY_MS = 8 * 60_000;
export const BROWSER_CRON_MS = 4 * 60_000;
const BROWSER_GAP_MS = 10_500;
let lastBrowserCall = 0;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function browserUsed(env: Env): Promise<number> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'browser_ms'").first<{ value: string }>();
  const [day, ms] = (row?.value ?? "").split(":");
  return day === new Date().toISOString().slice(0, 10) ? Number(ms) || 0 : 0;
}

async function addBrowserUse(env: Env, ms: number) {
  const day = new Date().toISOString().slice(0, 10);
  await env.DB.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES ('browser_ms', ?1 || ':' || ?2, unixepoch())
     ON CONFLICT (key) DO UPDATE SET updated_at = unixepoch(), value = CASE
       WHEN substr(value, 1, 10) = ?1 THEN ?1 || ':' || (CAST(substr(value, 12) AS INTEGER) + ?2)
       ELSE ?1 || ':' || ?2 END`,
  )
    .bind(day, Math.round(ms))
    .run();
}

/**
 * One Browser Run quick action, within the daily budget and spaced out (one every 10 s on the
 * free plan), retried once on 429. Returns null when the budget is used up or the call failed.
 */
export async function browserAction(
  env: Env,
  budgetMs: number,
  action: "content",
  options: BrowserRunContentOptions,
): Promise<Response | null> {
  if (!env.BROWSER) return null;
  if ((await browserUsed(env)) >= budgetMs) {
    console.warn("browser budget used up for today");
    return null;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const wait = lastBrowserCall + BROWSER_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastBrowserCall = Date.now();
    const res = await env.BROWSER.quickAction(action, options);
    const used = Number(res.headers.get("x-browser-ms-used"));
    if (used > 0) await addBrowserUse(env, used);
    if (res.status === 429 && attempt === 0) {
      await res.body?.cancel();
      lastBrowserCall = Date.now();
      continue;
    }
    if (!res.ok) {
      console.warn("browser", res.status, (await res.text()).slice(0, 300));
      return null;
    }
    return res;
  }
  return null;
}

async function browserContent(
  env: Env,
  url: string,
  budgetMs: number,
  allow?: BrowserRunResourceType[],
): Promise<{ html: string; finalUrl?: string } | null> {
  const resources = allow
    ? { allowResourceTypes: allow }
    : { rejectResourceTypes: ["image", "stylesheet", "font", "media", "script"] as BrowserRunResourceType[] };
  const res = await browserAction(env, budgetMs, "content", {
    url,
    setJavaScriptEnabled: false,
    ...resources,
    gotoOptions: { waitUntil: "domcontentloaded", timeout: 20_000 },
    userAgent: BROWSER_UA,
    setExtraHTTPHeaders: { "accept-language": "ja,en;q=0.8" },
  });
  if (!res) return null;
  const data = (await res.json()) as { success: boolean; result?: string; meta?: { finalUrl?: string } };
  return data.success && data.result ? { html: data.result, finalUrl: data.meta?.finalUrl } : null;
}

/** Loads a Tabelog page: plain fetch first (in case it works again), then Browser Run. */
async function tabelogHtml(env: Env, url: string, cron = false): Promise<string | null> {
  const res = await fetch(url, {
    headers: { "user-agent": BROWSER_UA, "accept-language": "ja,en;q=0.8", accept: "text/html,application/xhtml+xml" },
    cf: { cacheTtl: 3600 },
  } as RequestInit);
  if (res.ok) return res.text();
  await res.body?.cancel();
  const page = await browserContent(env, url, cron ? BROWSER_CRON_MS : BROWSER_DAILY_MS).catch((e) => {
    console.warn("browser", e);
    return null;
  });
  if (!page) console.warn("tabelog", res.status, env.BROWSER ? "browser failed" : "no BROWSER binding", url);
  return page?.html ?? null;
}

const TABELOG_TTL = 6 * 3600;

// Cache keys are versioned: "tabelog2" entries carry the shop photo, older ones did not
export async function fetchTabelog(env: Env, url: string, opts: { cron?: boolean } = {}): Promise<TabelogData | null> {
  const cached = await cacheGet<TabelogData & { lite?: boolean }>(`tabelog2:${url}`);
  if (cached && !cached.lite) return cached;
  const html = await tabelogHtml(env, url, opts.cron);
  if (!html) return cached; // a search-result snapshot is better than nothing
  const t = parseTabelogHtml(html);
  // A captcha / error page parses to nothing: treat it as a failure, not as "no rating"
  if (!t.name && t.rating === null) return cached;
  await cachePut(`tabelog2:${url}`, t, TABELOG_TTL);
  return t;
}

// ---------- Tabelog search (Google link → matching Tabelog page) ----------

export interface TabelogCandidate {
  tabelog_url: string;
  name: string;
  /** "[東京] 上野御徒町駅 26m" */
  station?: string;
  prefecture?: string;
  genre?: string;
  tabelog_rating: number | null;
  tabelog_count: number | null;
  image?: string;
}

export function parseTabelogList(html: string): TabelogCandidate[] {
  const out: TabelogCandidate[] = [];
  const seen = new Set<string>();
  const parts = html.split(/class="list-rst__rst-name-target/).slice(1);
  for (const part of parts) {
    const head = part.match(/href="([^"]+)"[^>]*>([^<]+)</);
    const url = head ? normalizeTabelog(head[1]) : null;
    if (!head || !url || seen.has(url)) continue;
    seen.add(url);
    const ag = part.match(/list-rst__area-genre[^>]*>([^<]*)</)?.[1].replace(/\s+/g, " ").trim() ?? "";
    const [where, genre] = ag.split(/\s*\/\s*/, 2);
    const r = Number(part.match(/list-rst__rating-val[^>]*>\s*([\d.]+)\s*</)?.[1]);
    const n = Number(part.match(/cpy-review-count[^>]*>\s*([\d,]+)/)?.[1]?.replace(/,/g, ""));
    out.push({
      tabelog_url: url,
      name: decodeEntities(head[2]).trim(),
      station: where?.replace(/^\[[^\]]*\]\s*/, "") || undefined,
      prefecture: where?.match(/^\[([^\]]+)\]/)?.[1],
      genre: genre || undefined,
      tabelog_rating: r > 0 ? r : null,
      tabelog_count: n > 0 ? n : null,
      // The first of the item's lazy-loaded photo thumbnails
      image: tabelogImage(part.match(/data-lazy="([^"]+)"/)?.[1]),
    });
  }
  return out;
}

const normName = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s・'’"“”.,，。、()（）「」【】\[\]\-‐_/&＆!！?？]/g, "");

/**
 * Picks the Tabelog shop that is the Google place. Names must contain one another; for chains
 * (several branches match) the town / ward from the Google address decides, e.g. 台東区上野 →
 * "上野広小路店" near "上野御徒町駅". Returns the remaining candidates when it can't tell.
 */
export function pickTabelog(
  cands: TabelogCandidate[],
  place: { name: string; address?: string; prefecture?: string; area?: string },
): { match?: TabelogCandidate; candidates: TabelogCandidate[] } {
  const g = normName(place.name);
  if (g.length < 2) return { candidates: [] };
  const pref = place.prefecture?.replace(/[都府県]$/, "");
  const named = cands.filter((c) => {
    const t = normName(c.name);
    if (t.length < 2 || !(t.includes(g) || g.includes(t))) return false;
    return !pref || !c.prefecture || pref.startsWith(c.prefecture) || c.prefecture.startsWith(pref);
  });
  if (named.length <= 1) return { match: named[0], candidates: [] };
  const addr = (place.address ?? "").normalize("NFKC");
  const city = place.area ?? parseJpAddress(addr).city;
  const afterCity = city && addr.includes(city) ? addr.slice(addr.indexOf(city) + city.length) : "";
  const town = afterCity.match(/^([^\d\s０-９丁番-]{2,})/)?.[1]?.replace(/[町村]$/, "");
  const ward = city?.replace(/[区市町村]$/, "");
  const score = (c: TabelogCandidate) => {
    const text = (c.name + " " + (c.station ?? "")).normalize("NFKC");
    return (normName(c.name) === g ? 5 : 0) + (town && text.includes(town) ? 3 : 0) + (ward && ward.length > 1 && text.includes(ward) ? 1 : 0);
  };
  const ranked = named.map((c) => ({ c, s: score(c) })).sort((a, b) => b.s - a.s);
  if (ranked[0].s > 0 && ranked[0].s > ranked[1].s) return { match: ranked[0].c, candidates: [] };
  return { candidates: ranked.slice(0, 6).map((r) => r.c) };
}

export async function searchTabelog(env: Env, name: string): Promise<TabelogCandidate[] | null> {
  const key = `tabelog-search2:${normName(name)}`;
  const cached = await cacheGet<TabelogCandidate[]>(key);
  if (cached) return cached;
  const kw = encodeURIComponent(name.normalize("NFKC").trim());
  const html = await tabelogHtml(env, `https://tabelog.com/rstLst/?vs=1&sa=&sk=${kw}&sw=${kw}`);
  if (!html) return null;
  const list = parseTabelogList(html);
  await cachePut(key, list, TABELOG_TTL);
  // The list already has rating and count: picking one later needs no second page load
  for (const c of list) {
    await cachePut(
      `tabelog2:${c.tabelog_url}`,
      { name: c.name, genre: c.genre, rating: c.tabelog_rating, count: c.tabelog_count, image: c.image, lite: true },
      TABELOG_TTL,
    );
  }
  return list;
}

async function autoTabelog(env: Env, info: LinkInfo) {
  if (!info.name || !env.BROWSER) return;
  const list = await searchTabelog(env, info.name).catch((e) => {
    console.warn("tabelog search", e);
    return null;
  });
  if (!list) return;
  const { match, candidates } = pickTabelog(list, {
    name: info.name,
    address: info.address,
    prefecture: info.prefecture,
    area: info.area,
  });
  if (match) {
    info.tabelog_url = match.tabelog_url;
    info.tabelog_rating = match.tabelog_rating;
    info.tabelog_count = match.tabelog_count;
    info.tabelog_image = match.image;
    setTabelogGenre(info, match.genre);
  } else if (candidates.length) {
    info.tabelog_candidates = candidates;
    info.warnings.push(`食べログ 上有 ${candidates.length} 家同名店，选一个关联吧`);
  }
}

/** Tabelog's genre (ラーメン、つけ麺) beats Google's place type (ラーメン屋). */
function setTabelogGenre(info: LinkInfo, genre: string | undefined) {
  if (!genre) return;
  info.genre = genre;
  info.genre_src = "tabelog";
}

async function resolveTabelog(env: Env, raw: string, info: LinkInfo) {
  const url = normalizeTabelog(raw);
  if (!url) {
    info.warnings.push("看不懂这个食べログ链接，需要是店铺页面");
    return;
  }
  info.tabelog_url = url;
  const t = await fetchTabelog(env, url);
  if (!t || ((t as { lite?: boolean }).lite && info.lat === undefined)) {
    info.warnings.push("食べログ页面抓取失败（可能被限流），稍后会自动重试");
    return;
  }
  info.tabelog_rating = t.rating;
  info.tabelog_count = t.count;
  info.tabelog_image = t.image;
  info.name ??= t.name;
  info.address ??= t.address;
  info.prefecture ??= t.prefecture;
  info.area ??= t.area;
  setTabelogGenre(info, t.genre);
  if (t.lat !== undefined && info.lat === undefined) {
    info.lat = t.lat;
    info.lng = t.lng;
  }
}

/** Shown when a lookup had to skip Google; the cron resolves the link later (backfillGooglePlaceIds). */
export const GOOGLE_SKIPPED = "Google 查询暂时不可用（今天的额度用完或被限流），这次没拿到 Google 评分，之后会自动补上";

/** The Tabelog side of a place on the list, as resolveTabelog would fill it in. */
function applyListedTabelog(info: LinkInfo, p: ListedPlace) {
  info.tabelog_url = p.tabelog_url!;
  info.tabelog_rating = p.tabelog_rating;
  info.tabelog_count = p.tabelog_count;
  info.tabelog_image = p.tabelog_image ?? undefined;
  if (p.genre_src === "tabelog") setTabelogGenre(info, p.genre ?? undefined);
}

/**
 * Resolve any combination of links into one merged LinkInfo. Google wins for location.
 * A shop already on the list is answered from there, unless `fresh`. ratings: false = a preview:
 * no Google rating unless we have it at hand (it costs an Enterprise call; adding fetches it).
 */
export async function resolveLinks(
  env: Env,
  links: { google_url?: string | null; tabelog_url?: string | null; google_place_id?: string | null },
  opts: { autoTabelog?: boolean; findGoogle?: boolean; hint?: PlaceHint; ratings?: boolean; fresh?: boolean } = {},
) {
  const info: LinkInfo = { warnings: [] };
  const placeId = links.google_place_id?.trim() || undefined;
  const google =
    extractUrl(links.google_url) || (placeId ? `https://www.google.com/maps/place/?q=place_id:${placeId}` : undefined);
  const tabelog = extractUrl(links.tabelog_url);
  const tier: Tier = opts.ratings === false ? "pro" : "enterprise";
  let listed: ListedPlace | null | undefined;
  if (google) {
    try {
      listed = await resolveGoogle(env, google, info, { placeId, hint: opts.hint, tier, fresh: opts.fresh });
    } catch (e) {
      console.warn(e);
      info.warnings.push(e instanceof GoogleBudgetError ? GOOGLE_SKIPPED : "Google 链接解析失败");
      // Out of budget but the place id is known (search pick / earlier preview): keep it, so
      // duplicates are still caught; the cron fetches the rating (no google_rated_at yet)
      if (e instanceof GoogleBudgetError && placeId && !info.google_place_id) {
        info.google_place_id = placeId;
        info.google_url = googlePlaceUrl(info.name ?? opts.hint?.name, placeId);
      }
    }
  }
  if (tabelog) {
    try {
      const url = opts.fresh ? null : normalizeTabelog(tabelog);
      const same = url ? (listed?.tabelog_url === url ? listed : await listedPlace(env, "tabelog_url", url)) : null;
      // On the list: nothing to fetch (with a Google link too, only if its rating was ever read)
      if (same && (!google || same.tabelog_rating !== null)) {
        applyListedTabelog(info, same);
        if (!google) {
          listed = same;
          info.name = same.name;
          if (same.google_place_id) applyCandidate(info, fromListed(same));
          else Object.assign(info, { lat: same.lat, lng: same.lng, address: same.address ?? undefined, prefecture: same.prefecture ?? undefined, area: same.area ?? undefined });
        }
      } else await resolveTabelog(env, tabelog, info);
    } catch (e) {
      console.warn(e);
      info.warnings.push("食べログ链接解析失败");
    }
  }
  if (listed && !info.tabelog_url && listed.tabelog_url) applyListedTabelog(info, listed);
  if (listed) info.genre ??= listed.genre ?? undefined;
  // Only a Google link: look for the same shop on Tabelog
  if (google && !tabelog && !info.tabelog_url && info.google_place_id && opts.autoTabelog !== false) {
    await autoTabelog(env, info);
  }
  // Only a Tabelog link: try to find the same shop on Google for the second rating
  // (a bonus: if it fails, the Tabelog link is still saved)
  // On the list without a Google place: only a preview looks for one, adding it again changes nothing
  const wanted = !listed || tier === "pro";
  if (!google && wanted && info.name && !info.google_place_id && googleKeys(env).length && opts.findGoogle !== false) {
    try {
      const near = info.lat !== undefined ? { lat: info.lat, lng: info.lng!, radius: 150 } : undefined;
      const cand = await matchPlace(env, info.name, near, tier, { fresh: opts.fresh });
      if (cand && (!near || distanceM(near, cand) < 300)) applyCandidate(info, cand);
    } catch (e) {
      console.warn("google match", e);
    }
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

/**
 * A Google link that never resolved to a place id (agent-supplied ?cid= / search links, or the
 * API was rate-limited at the time): try again, matching on the stored name and spot.
 * Runs unattended, so only a result at the place's own spot (< 500 m) is accepted.
 */
export async function reresolveGoogle(
  env: Env,
  place: { google_url?: string | null; name?: string; lat?: number; lng?: number },
): Promise<{ google_place_id?: string; google_url?: string; google_rating?: number | null; google_count?: number | null }> {
  if (!place.google_url || !googleKeys(env).length) return {};
  const info: LinkInfo = { warnings: [] };
  try {
    await resolveGoogle(env, place.google_url, info, { hint: { name: place.name, lat: place.lat, lng: place.lng } });
  } catch (e) {
    // Out of budget, or a failed call (e.g. the run's subrequest limit), is not "not found":
    // the caller must not mark the place as checked
    if (!(e instanceof GoogleBudgetError)) console.warn("google re-resolve", String(e));
    throw e;
  }
  const here = place.lat !== undefined && place.lng !== undefined ? { lat: place.lat, lng: place.lng } : undefined;
  if (!info.google_place_id || (here && distanceM(here, info) >= 500)) return {};
  return {
    google_place_id: info.google_place_id,
    google_url: info.google_url,
    // Left out when no key could fetch a rating: it stays due
    ...(info.google_rating !== undefined ? { google_rating: info.google_rating, google_count: info.google_count ?? null } : {}),
  };
}

/**
 * Re-fetch public ratings for an existing place. `google` / `tabelog` pick the sides (both by
 * default: the cron refreshes them on separate schedules). googleSkipped: Google was not asked
 * because of the daily budget; googleTried: it was (whatever the answer).
 */
export async function freshRatings(
  env: Env,
  place: {
    google_place_id: string | null;
    tabelog_url: string | null;
    google_url?: string | null;
    name?: string;
    lat?: number;
    lng?: number;
  },
  opts: { cron?: boolean; google?: boolean; tabelog?: boolean } = {},
) {
  const out: {
    google_place_id?: string;
    google_url?: string;
    google_rating?: number | null;
    google_count?: number | null;
    tabelog_rating?: number | null;
    tabelog_count?: number | null;
    tabelog_image?: string;
  } = {};
  let googleSkipped = false;
  let googleTried = false;
  /** Tabelog's genre, when its page was read (not a rating column: the caller decides) */
  let tabelogGenre: string | undefined;
  if (opts.google !== false) {
    try {
      if (!place.google_place_id && place.google_url) {
        // Only on a manual refresh: the cron leaves these to backfillGooglePlaceIds (once a week each)
        if (!opts.cron) {
          Object.assign(out, await reresolveGoogle(env, place));
          googleTried = !out.google_place_id || out.google_rating !== undefined;
        }
      } else if (place.google_place_id) {
        googleTried = true;
        const near = place.lat !== undefined && place.lng !== undefined ? { lat: place.lat, lng: place.lng, radius: 300 } : undefined;
        const d = await placeById(env, place.google_place_id, "enterprise", { query: place.name, near }, { fresh: true, ratingOnly: true });
        if (d) {
          out.google_rating = d.google_rating ?? null;
          out.google_count = d.google_count ?? null;
        }
      }
    } catch (e) {
      if (e instanceof GoogleBudgetError) {
        googleSkipped = true;
        googleTried = false;
      } else console.warn("google refresh", e);
    }
  }
  if (place.tabelog_url && opts.tabelog !== false) {
    const t = await fetchTabelog(env, place.tabelog_url, opts).catch((e) => {
      console.warn("tabelog refresh", e);
      return null;
    });
    // Keep the last known rating when the page could not be parsed
    if (t && t.rating !== null) {
      out.tabelog_rating = t.rating;
      out.tabelog_count = t.count;
    }
    // Also fills in photos for places added before photos were collected
    if (t?.image) out.tabelog_image = t.image;
    tabelogGenre = t?.genre;
  }
  return { ratings: out, googleSkipped, googleTried, tabelogGenre };
}
