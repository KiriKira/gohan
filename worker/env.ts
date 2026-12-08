export interface Env {
  DB: D1Database;
  PHOTOS: R2Bucket;
  ASSETS: Fetcher;
  TELEGRAM_CLIENT_ID: string;
  TELEGRAM_CLIENT_SECRET?: string;
  /** Only for testing against a mock provider; defaults to https://oauth.telegram.org */
  TELEGRAM_OIDC_ISSUER?: string;
  GOOGLE_MAPS_API_KEY?: string;
  /** Bot token from BotFather: used for the group check and approval messages */
  TELEGRAM_BOT_TOKEN?: string;
  /** Chat id of the friends group (e.g. -1001234567890). Members get in automatically. */
  TELEGRAM_GROUP_ID?: string;
  /** Optional: post approval requests somewhere other than the group */
  TELEGRAM_NOTIFY_CHAT_ID?: string;
  /** Only for tests against a mock Bot API */
  TELEGRAM_API_BASE?: string;
  /** Manual whitelist: always allowed, comma separated Telegram user ids */
  ALLOWED_TELEGRAM_IDS?: string;
  /** Extra approvers besides the group's admins */
  ADMIN_TELEGRAM_IDS?: string;
  DEV_LOGIN?: string;
  /** rhash of the Telegram Instant View template: share links become t.me/iv links (public mode) */
  TELEGRAM_IV_RHASH?: string;
  /** Default view mode until an admin changes it in the UI: "members" (default) or "public" */
  VIEW_MODE?: string;
  /** "calls,writes,photos,lookups" per user per day for token traffic */
  TOKEN_DAILY_QUOTA?: string;
  /** "calls,lookups" per day for all token traffic together */
  TOKEN_GLOBAL_QUOTA?: string;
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
}

export type AppEnv = {
  Bindings: Env;
  /** viaToken: authenticated with a personal access token (MCP / scripts) rather than the web session */
  Variables: { user: User | null; access: Access | null; viaToken: boolean };
};
