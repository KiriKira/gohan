import type { EncodeRequest, EncodeResponse } from "./avif.worker";
import type { Verdict } from "./verdict";
import { lang, locale, t } from "./i18n";

export interface User {
  id: number;
  name: string;
  username: string | null;
  avatar_url: string | null;
}

/** A virtual account: keeps a restaurant list collected from the web (e.g. a YouTuber's ramen shops). Negative id. */
export interface VirtualAccount {
  id: number;
  name: string;
  avatar_url: string | null;
  bio: string | null;
  link: string | null;
}

export interface ListMark {
  verdict: Verdict | null;
  reviews: number;
}

export interface PlaceSummary {
  id: string;
  name: string;
  address: string | null;
  /** 都道府県, e.g. 東京都 */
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
  /** A photo of the shop from Tabelog (external URL), used until friends post photos */
  tabelog_image: string | null;
  ratings_updated_at: number | null;
  created_by: number | null;
  created_at: number;
  /** Friends' verdicts (virtual accounts never count here; see projectScope for the other lists) */
  counts: Record<Verdict, number>;
  verdict: Verdict | null;
  review_count: number;
  /** On the friends' own list (小众点评): a friend added it, posted there or wants it */
  friend: boolean;
  /** Virtual accounts listing it, by account id */
  from: Record<string, ListMark>;
  cover: string | null;
  cover_alt: string | null;
  last_activity: number;
  /** 想吃: ids of the people who saved this place to try, oldest first */
  want_by: number[];
}

export interface Photo {
  id: string;
  url: string;
  /** WebP copy of an AVIF photo, for browsers without AVIF */
  alt?: string;
  width: number | null;
  height: number | null;
}

export interface Review {
  id: string;
  /** null: a photo-only post, the verdict comes later */
  verdict: Verdict | null;
  body: string;
  created_at: number;
  updated_at: number;
  /** A virtual account when user.id < 0 */
  user: User;
  photos: Photo[];
}

export interface PlaceDetail extends PlaceSummary {
  creator: User | null;
  wanters: { user: User; created_at: number }[];
  reviews: Review[];
}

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
  tabelog_image?: string;
  /** Same-name shops on Tabelog when a Google link could not be matched to one */
  tabelog_candidates?: TabelogCandidate[];
  warnings: string[];
  existing_id?: string | null;
}

export interface TabelogCandidate {
  tabelog_url: string;
  name: string;
  station?: string;
  genre?: string;
  tabelog_rating: number | null;
  tabelog_count: number | null;
  image?: string;
}

export interface Candidate {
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

export interface Usage {
  day: string;
  resets_at: string;
  used: { calls: number; writes: number; photos: number };
  limit: { calls: number; writes: number; photos: number };
  /** Real Google calls today (Pacific day); limit null = no personal limit (admins); left = what can still be used */
  google: { day: string; used: number; limit: number | null; left: number | null } | null;
}

/** Admin: Google Places API calls per Pacific-time day (see worker/google.ts) */
export interface GoogleUsage {
  day: string;
  keys: number;
  month: string;
  /** Each key's calls a day, in key order (null: no daily limit) */
  budgets: (number | null)[];
  /** Today's calls against the daily limits set per method (details / searchText) */
  daily_methods: { key: number; method: string; used: number; limit: number }[];
  /** This month's calls against each monthly SKU budget */
  monthly: { key: number; op: string; used: number; limit: number }[];
  /** null: some key has no daily limit */
  capacity: number | null;
  /** cron: its share of the daily limits; cron_used: its calls against them today */
  shares: { cron: number | null; cron_used?: number };
  today: { total: number; by_key: number[]; by_src: Partial<Record<"web" | "mcp" | "api" | "cron", number>>; paused: ("day" | "short" | null)[]; paused_methods: { key: number; method: string; until: "day" | "short" }[] };
  rows: { day: string; src: string; op: string; key_idx: number; calls: number; errors: number }[];
}

export interface Access {
  status: "ok" | "pending" | "rejected";
  via: "open" | "whitelist" | "group" | "approved" | null;
  admin: boolean;
}

export interface Member {
  id: number;
  name: string;
  username: string | null;
  avatar_url: string | null;
  in_group: boolean;
  whitelisted: boolean;
  approval: "pending" | "approved" | "rejected";
  approval_note: string | null;
  requested_at: number | null;
  reviewed_at: number | null;
  reviewer_name: string | null;
}

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  // x-lang: the Worker translates error messages and link warnings
  const init: RequestInit = { method, credentials: "same-origin", headers: { "x-lang": lang() } };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    init.body = JSON.stringify(body);
    (init.headers as Record<string, string>)["content-type"] = "application/json";
  }
  const res = await fetch(path, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, (data as { error?: string }).error ?? t("请求失败 ({status})", { status: res.status }));
  return data as T;
}

export const api = {
  me: () =>
    req<{
      user: User | null;
      access: Access | null;
      request: { note: string | null; requested_at: number | null } | null;
      features: { google: boolean; devLogin: boolean; openMode: boolean };
      viewMode: "public" | "members";
      canView: boolean;
    }>("GET", "/api/me"),
  siteSettings: () => req<{ view_mode: "public" | "members" }>("GET", "/api/admin/settings"),
  setSiteSettings: (body: { view_mode: "public" | "members" }) =>
    req<{ view_mode: "public" | "members" }>("PUT", "/api/admin/settings", body),
  requestAccess: (note: string) => req("POST", "/api/access/request", { note }),
  googleUsage: () => req<GoogleUsage>("GET", "/api/admin/google"),
  members: () => req<{ members: Member[] }>("GET", "/api/admin/members"),
  decide: (id: number, action: "approve" | "reject" | "revoke") =>
    req<{ members: Member[] }>("POST", `/api/admin/members/${id}`, { action }),
  places: () => req<{ places: PlaceSummary[]; accounts: VirtualAccount[] }>("GET", "/api/places"),
  list: (accountId: number, placeId: string) => req<PlaceDetail>("PUT", `/api/accounts/${accountId}/places/${placeId}`),
  unlist: (accountId: number, placeId: string) =>
    req<{ ok: true; deleted: boolean }>("DELETE", `/api/accounts/${accountId}/places/${placeId}`),
  place: (id: string) => req<PlaceDetail>("GET", `/api/places/${id}`),
  createPlace: (body: Record<string, unknown>) =>
    req<{ place: PlaceDetail; created: boolean; warnings: string[] }>("POST", "/api/places", body),
  updatePlace: (id: string, body: Record<string, unknown>) => req<PlaceDetail>("PATCH", `/api/places/${id}`, body),
  deletePlace: (id: string) => req<{ ok: true }>("DELETE", `/api/places/${id}`),
  refresh: (id: string) => req<PlaceDetail>("POST", `/api/places/${id}/refresh`),
  want: (id: string, on: boolean) => req<PlaceDetail>(on ? "PUT" : "DELETE", `/api/places/${id}/want`),
  resolve: (body: { google_url?: string; tabelog_url?: string }) => req<LinkInfo>("POST", "/api/resolve", body),
  search: (q: string, near?: { lat: number; lng: number }) =>
    req<{ results: Candidate[] }>(
      "GET",
      `/api/search?q=${encodeURIComponent(q)}${near ? `&lat=${near.lat}&lng=${near.lng}` : ""}`,
    ),
  review: (placeId: string, body: { verdict: Verdict | null; body: string; photo_ids: string[]; as?: number }) =>
    req<{ id: string; place: PlaceDetail }>("POST", `/api/places/${placeId}/reviews`, body),
  updateReview: (id: string, body: { verdict?: Verdict | null; body?: string; photo_ids?: string[] }) =>
    req<{ ok: true; place: PlaceDetail }>("PATCH", `/api/reviews/${id}`, body),
  usage: () => req<Usage>("GET", "/api/usage"),
  deleteReview: (id: string) => req("DELETE", `/api/reviews/${id}`),
  uploadPhoto: (form: FormData) => req<{ id: string; url: string }>("POST", "/api/photos", form),
  tokens: () =>
    req<{ tokens: { id: string; name: string; created_at: number; last_used_at: number | null }[] }>("GET", "/api/tokens"),
  createToken: (name: string) => req<{ id: string; token: string }>("POST", "/api/tokens", { name }),
  deleteToken: (id: string) => req("DELETE", `/api/tokens/${id}`),
  logout: () => req("POST", "/auth/logout"),
};

export function loginUrl() {
  return `/auth/login?next=${encodeURIComponent(location.pathname + location.search)}`;
}

/* Photos are re-encoded on the device before upload: AVIF (libavif in a worker), WebP if that
   fails. Downscaled to 2048 px; EXIF (incl. GPS) is stripped by the re-encode. */
let encoder: Worker | null = null;
let encodeSeq = 0;
const pending = new Map<number, (r: EncodeResponse) => void>();

function avif(file: File, maxEdge: number): Promise<{ blob: Blob; alt?: Blob; width: number; height: number }> {
  if (!encoder) {
    encoder = new Worker(new URL("./avif.worker.ts", import.meta.url), { type: "module" });
    encoder.onmessage = (e: MessageEvent<EncodeResponse>) => {
      pending.get(e.data.id)?.(e.data);
      pending.delete(e.data.id);
    };
    encoder.onerror = () => {
      for (const done of pending.values()) done({ id: -1, error: "worker failed" });
      pending.clear();
      encoder = null;
    };
  }
  const w = encoder;
  const id = ++encodeSeq;
  return new Promise((resolve, reject) => {
    // Photos are encoded one after another: allow for the ones queued ahead of this one
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("AVIF encoding timed out"));
    }, 45_000 + 30_000 * pending.size);
    pending.set(id, (r) => {
      clearTimeout(timer);
      if ("error" in r) reject(new Error(r.error));
      else resolve(r);
    });
    w.postMessage({ id, file, maxEdge } satisfies EncodeRequest);
  });
}

async function webp(file: File, maxEdge: number): Promise<{ blob: Blob; width: number; height: number } | null> {
  const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
  const scale = Math.min(1, maxEdge / Math.max(bmp.width, bmp.height));
  const width = Math.round(bmp.width * scale);
  const height = Math.round(bmp.height * scale);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d")!.drawImage(bmp, 0, 0, width, height);
  bmp.close();
  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/webp", 0.8));
  return blob && blob.type === "image/webp" ? { blob, width, height } : null;
}

export async function compressImage(
  file: File,
  maxEdge = 2048,
): Promise<{ blob: Blob; alt?: Blob; width: number; height: number }> {
  try {
    return await avif(file, maxEdge);
  } catch (e) {
    console.warn("avif", e);
  }
  try {
    const w = await webp(file, maxEdge);
    if (w) return w;
  } catch {
    /* fall through: upload the original */
  }
  return { blob: file, width: 0, height: 0 };
}

export function timeAgo(ts: number) {
  const s = Date.now() / 1000 - ts;
  if (s < 60) return t("刚刚");
  const rtf = new Intl.RelativeTimeFormat(locale(), { numeric: "auto" });
  if (s < 3600) return rtf.format(-Math.floor(s / 60), "minute");
  if (s < 86400) return rtf.format(-Math.floor(s / 3600), "hour");
  if (s < 86400 * 30) return rtf.format(-Math.floor(s / 86400), "day");
  return new Date(ts * 1000).toLocaleDateString(locale(), { year: "numeric", month: "numeric", day: "numeric" });
}

export function fmtCount(n: number | null) {
  if (n == null) return "";
  // 1.2万 in Chinese / Japanese, 12K in English
  return n >= 10000 ? new Intl.NumberFormat(locale(), { notation: "compact", maximumFractionDigits: 1 }).format(n) : n.toLocaleString(locale());
}
