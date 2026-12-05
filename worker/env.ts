export interface Env {
  DB: D1Database;
  PHOTOS: R2Bucket;
  ASSETS: Fetcher;
  TELEGRAM_CLIENT_ID: string;
  TELEGRAM_CLIENT_SECRET?: string;
  /** Only for testing against a mock provider; defaults to https://oauth.telegram.org */
  TELEGRAM_OIDC_ISSUER?: string;
  GOOGLE_MAPS_API_KEY?: string;
  ALLOWED_TELEGRAM_IDS?: string;
  DEV_LOGIN?: string;
}

export interface User {
  id: number;
  name: string;
  username: string | null;
  avatar_url: string | null;
}

export type AppEnv = { Bindings: Env; Variables: { user: User | null } };
