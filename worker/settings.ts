import type { MiddlewareHandler } from "hono";
import type { AppEnv, Env } from "./env";
import { now } from "./util";

/*
 * View mode:
 *   "public"  – anyone can browse the map, places and photos
 *   "members" – only allowed users (group / whitelist / approved) can; anonymous requests are
 *               rejected before touching D1 or R2, so a flood of them stays cheap
 * Admins switch it in the web UI; VIEW_MODE in wrangler.jsonc is the default.
 */

export type ViewMode = "public" | "members";

const TTL_MS = 30_000;
let cache: { mode: ViewMode; at: number } | null = null;

function defaultMode(env: Env): ViewMode {
  return env.VIEW_MODE === "public" ? "public" : "members";
}

export async function getViewMode(env: Env): Promise<ViewMode> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.mode;
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'view_mode'").first<{ value: string }>();
  const mode: ViewMode = row?.value === "public" || row?.value === "members" ? row.value : defaultMode(env);
  cache = { mode, at: Date.now() };
  return mode;
}

export async function setViewMode(env: Env, mode: ViewMode, userId: number) {
  await env.DB.prepare(
    `INSERT INTO settings (key, value, updated_by, updated_at) VALUES ('view_mode', ?1, ?2, ?3)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
  )
    .bind(mode, userId, now())
    .run();
  cache = { mode, at: Date.now() };
}

/** Gate for read endpoints. */
export const requireViewer: MiddlewareHandler<AppEnv> = async (c, next) => {
  // Anonymous request in members mode: answer without any DB lookup beyond the (cached) mode
  if ((await getViewMode(c.env)) === "members" && c.get("access")?.status !== "ok") {
    return c.json({ error: c.get("user") ? "审批通过后才能查看" : "登录后才能查看" }, c.get("user") ? 403 : 401);
  }
  await next();
};
