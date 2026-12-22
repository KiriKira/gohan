export interface Env {
  DB: D1Database;
  PHOTOS: R2Bucket;
  ASSETS: Fetcher;
  TELEGRAM_CLIENT_ID: string;
  TELEGRAM_CLIENT_SECRET?: string;
  /** Only for testing against a mock provider; defaults to https://oauth.telegram.org */
  TELEGRAM_OIDC_ISSUER?: string;
  GOOGLE_MAPS_API_KEY?: string;
  /** More Places API keys, as many as you like (…_FALLBACK, …_FALLBACK_2, …_FALLBACK_3) */
  GOOGLE_MAPS_API_KEY_FALLBACK?: string;
  [key: `GOOGLE_MAPS_API_KEY_FALLBACK_${number}`]: string | undefined;
  /** What each key is, in that order: "demo" or "billed", with limits if not the default ones, e.g. "demo, billed"; see google.ts */
  GOOGLE_KEY_TYPES?: string;
  /** Bot token from BotFather: used for the group check and approval messages */
  TELEGRAM_BOT_TOKEN?: string;
  /** Chat id of the friends group (e.g. -1001234567890). Members get in automatically. */
  TELEGRAM_GROUP_ID?: string;
  /** Optional: post approval requests somewhere other than the group */
  TELEGRAM_NOTIFY_CHAT_ID?: string;
  /** Where new reviews are announced (with a Telegraph copy for Instant View). Empty = off. */
  TELEGRAM_FEED_CHAT_ID?: string;
  /** The site's public origin, e.g. https://gohan.openkiri.zip (links in Telegram, cron jobs) */
  SITE_URL?: string;
  /** Only for tests against a mock Bot API */
  TELEGRAM_API_BASE?: string;
  /** Manual whitelist: always allowed, comma separated Telegram user ids */
  ALLOWED_TELEGRAM_IDS?: string;
  /** Extra approvers besides the group's admins */
  ADMIN_TELEGRAM_IDS?: string;
  DEV_LOGIN?: string;
  /** Default view mode until an admin changes it in the UI: "members" (default) or "public" */
  VIEW_MODE?: string;
  /** "calls,writes,photos,google" per user per day for token traffic (google: real Places calls, non-admins only, Pacific day) */
  TOKEN_DAILY_QUOTA?: string;
  /** "calls,writes,photos" per admin per day (never less than TOKEN_DAILY_QUOTA) */
  TOKEN_ADMIN_QUOTA?: string;
  /** "calls" per day for all token traffic together */
  TOKEN_GLOBAL_QUOTA?: string;
  /** "read,written": D1 rows this app may use per UTC day before token traffic is refused; "none" = no limit. See d1.ts */
  D1_DAILY_LIMIT?: string;
  /** Browser Run: minutes a day (default 8) and seconds between calls (default 10). See browser.ts */
  BROWSER_DAILY_MINUTES?: string;
  BROWSER_GAP_SECONDS?: string;
  /** Burst limiter for token traffic (any call) */
  TOKEN_LIMITER?: RateLimit;
  /** Burst limiter for writes and photo uploads */
  WRITE_LIMITER?: RateLimit;
  /** Browser Run: loads Tabelog pages, which refuse plain fetches from Cloudflare */
  BROWSER?: BrowserRun;
}

export interface User {
  id: number;
  name: string;
  username: string | null;
  avatar_url: string | null;
}

export interface Access {
  status: "ok" | "pending" | "rejected";
  via: "open" | "whitelist" | "group" | "approved" | null;
  admin: boolean;
  /** Listed in ADMIN_TELEGRAM_IDS: can make and unmake admins */
  owner: boolean;
}

export type AppEnv = {
  Bindings: Env;
  /** viaToken: authenticated with a personal access token (MCP / scripts) rather than the web session */
  Variables: { user: User | null; access: Access | null; viaToken: boolean };
};
