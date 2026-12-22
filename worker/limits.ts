import type { Env } from "./env";
import { HttpError } from "./util";
import { callCtx, googleKeys, googleUsageFor } from "./google";
import { d1Limit, d1Spent, d1UsageStmt, utcDay, type D1Rows } from "./d1";
import { browserUsage } from "./browser";

/*
 * Limits for API-token traffic (MCP and scripts), sized for the Cloudflare free plan:
 *
 *   Workers   100k requests/day, 10 ms CPU and 50 external subrequests per request
 *   D1        5M rows read/day, 100k rows written/day
 *   R2        1M writes (Class A)/month, 10 GB storage
 *
 * Three layers:
 *   1. Burst: the Rate Limiting binding (per user, per Cloudflare location, no D1 cost).
 *   2. Daily quota: one UPSERT into `usage` per metered call. Per user and for the whole site,
 *      reset at 00:00 UTC (09:00 JST), the same moment Cloudflare resets its daily limits.
 *   3. The app's share of D1's daily rows (d1.ts): used up, token traffic stops for the day, so
 *      that the website and the account's other databases keep working.
 *
 * Friends using the website are not limited by these quotas (the risk is a runaway agent or
 * script), only by a burst limit on lookups; their Google calls are counted in web_lookups.
 * Google lookups are not part of these quotas: google.ts counts the real Places calls against
 * the keys' daily budget (and a personal limit for token users who are not admins).
 */

export interface Usage {
  calls: number;
  writes: number;
  photos: number;
}
export type Cost = Partial<Usage>;

// Sized for a group of ~50 with a handful of agent users; the whole-site caps below are what
// protects the free plan (and the Google Places bill), so per-person quotas can be generous.
const DEFAULT_USER: Usage = { calls: 1000, writes: 300, photos: 200 };
/** Admins do the bulk work, e.g. filling a virtual account's list (whole-site caps still apply) */
const DEFAULT_ADMIN: Usage = { calls: 10_000, writes: 3000, photos: 600 };
const DEFAULT_GLOBAL = { calls: 20_000 };

function parseList(s: string | undefined): number[] {
  return (s ?? "").split(",").map((x) => Number(x.trim()));
}

export function quotas(env: Env, admin = false) {
  const u = parseList(env.TOKEN_DAILY_QUOTA);
  const g = parseList(env.TOKEN_GLOBAL_QUOTA);
  const pick = (v: number | undefined, d: number) => (v !== undefined && Number.isFinite(v) && v > 0 ? v : d);
  const user = { calls: pick(u[0], DEFAULT_USER.calls), writes: pick(u[1], DEFAULT_USER.writes), photos: pick(u[2], DEFAULT_USER.photos) };
  const a = parseList(env.TOKEN_ADMIN_QUOTA);
  return {
    user: admin
      ? {
          calls: Math.max(user.calls, pick(a[0], DEFAULT_ADMIN.calls)),
          writes: Math.max(user.writes, pick(a[1], DEFAULT_ADMIN.writes)),
          photos: Math.max(user.photos, pick(a[2], DEFAULT_ADMIN.photos)),
        }
      : user,
    global: { calls: pick(g[0], DEFAULT_GLOBAL.calls) },
  };
}

export const today = utcDay;

const MSG_D1 = "今天留给 AI 助手和脚本的数据库额度用完了，北京时间 08:00 / 日本时间 09:00 重置（网页不受影响）";

const LABEL: Record<keyof Usage, string> = { calls: "调用", writes: "写入", photos: "照片" };

const BURST_MSG = {
  any: "请求太频繁了，歇一分钟再继续",
  write: "写得太快了，歇一分钟再继续",
  lookup: "查得太快了，歇一分钟再继续",
};

/**
 * Short burst check. Missing binding (tests, older config) = no burst limit. "lookup" (website
 * searches / link previews / refreshes) shares the write limiter's 15 a minute, under its own keys.
 */
export async function burst(env: Env, key: string, kind: "any" | "write" | "lookup" = "any") {
  const limiter = kind === "any" ? env.TOKEN_LIMITER : env.WRITE_LIMITER;
  if (!limiter) return;
  const { success } = await limiter.limit({ key });
  if (!success) throw new HttpError(429, BURST_MSG[kind]);
}

/**
 * Counts a call against today's quota and throws 429 when it goes over.
 * The usage is recorded first (one row write), so retries after a refusal keep counting:
 * a looping client stays refused until the reset.
 */
export async function meter(env: Env, userId: number, cost: Cost, admin = false): Promise<Usage> {
  const c = { calls: cost.calls ?? 1, writes: cost.writes ?? 0, photos: cost.photos ?? 0 };
  const day = today();
  const [mine, all, rows] = await env.DB.batch<any>([
    env.DB.prepare(
      `INSERT INTO usage (day, user_id, calls, writes, photos) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (day, user_id) DO UPDATE SET
         calls = calls + excluded.calls, writes = writes + excluded.writes, photos = photos + excluded.photos
       RETURNING calls, writes, photos`,
    ).bind(day, userId, c.calls, c.writes, c.photos),
    env.DB.prepare("SELECT COALESCE(SUM(calls), 0) AS calls FROM usage WHERE day = ?1").bind(day),
    d1UsageStmt(env),
  ]);
  const used = mine.results[0] as Usage;
  const total = all.results[0] as { calls: number };
  const q = quotas(env, admin);
  for (const k of Object.keys(LABEL) as (keyof Usage)[]) {
    if (c[k] > 0 && used[k] > q.user[k]) {
      throw new HttpError(429, `今天的${LABEL[k]}额度用完了（${q.user[k]} 次），北京时间 08:00 / 日本时间 09:00 重置`);
    }
  }
  if (d1Spent(env, rows.results[0] as D1Rows | undefined)) throw new HttpError(429, MSG_D1);
  if (total.calls > q.global.calls) throw new HttpError(429, "全站今天的 API 额度用完了，明天再来");
  return used;
}

/** Website: count the Google calls a person's request made (visibility only, no quota). */
export async function recordWebLookups(env: Env, userId: number) {
  const n = callCtx()?.googleCalls ?? 0;
  if (!n) return;
  try {
    await env.DB.prepare(
      `INSERT INTO usage (day, user_id, calls, writes, photos, lookups, web_lookups) VALUES (?1, ?2, 0, 0, 0, 0, ?3)
       ON CONFLICT (day, user_id) DO UPDATE SET web_lookups = web_lookups + excluded.web_lookups`,
    )
      .bind(today(), userId, n)
      .run();
  } catch (e) {
    console.warn("web lookups not recorded", e);
  }
}

export async function usageToday(env: Env, userId: number, admin = false) {
  const [row, google, d1, tabelog] = await Promise.all([
    env.DB.prepare("SELECT calls, writes, photos FROM usage WHERE day = ?1 AND user_id = ?2").bind(today(), userId).first<Usage>(),
    googleKeys(env).length ? googleUsageFor(env, userId, admin).catch(() => null) : null,
    d1UsageStmt(env).first<D1Rows>(),
    env.BROWSER ? browserUsage(env) : null,
  ]);
  const q = quotas(env, admin).user;
  const used = row ?? { calls: 0, writes: 0, photos: 0 };
  return {
    day: today(),
    resets_at: new Date(Date.parse(`${today()}T00:00:00Z`) + 86_400_000).toISOString(),
    used,
    limit: q,
    /** Real Google calls by this token user today (Pacific day, resets ~17:00 JST) */
    google,
    /** Shared by everyone. d1: rows read by this app; tabelog: browser time for loading its pages */
    site: { d1: { used: d1?.read ?? 0, limit: d1Limit(env)?.read ?? null }, tabelog },
  };
}
