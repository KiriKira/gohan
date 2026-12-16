import type { Env } from "./env";
import { HttpError } from "./util";
import { callCtx } from "./google";

/*
 * Limits for API-token traffic (MCP and scripts), sized for the Cloudflare free plan:
 *
 *   Workers   100k requests/day, 10 ms CPU and 50 external subrequests per request
 *   D1        5M rows read/day, 100k rows written/day
 *   R2        1M writes (Class A)/month, 10 GB storage
 *
 * Two layers:
 *   1. Burst: the Rate Limiting binding (per user, per Cloudflare location, no D1 cost).
 *   2. Daily quota: one UPSERT into `usage` per metered call. Per user and for the whole site,
 *      reset at 00:00 UTC (09:00 JST), the same moment Cloudflare resets its daily limits.
 *
 * Friends using the website are not limited by these quotas (the risk is a runaway agent or
 * script), only by a burst limit on lookups; their Google calls are counted in web_lookups.
 * Google itself has its own daily budget on top of all this (google.ts).
 */

export interface Usage {
  calls: number;
  writes: number;
  photos: number;
  lookups: number;
}
export type Cost = Partial<Usage>;

// Sized for a group of ~50 with a handful of agent users; the whole-site caps below are what
// protects the free plan (and the Google Places bill), so per-person quotas can be generous.
const DEFAULT_USER: Usage = { calls: 1000, writes: 300, photos: 200, lookups: 100 };
/** Admins get this many times the per-person quota (whole-site caps still apply). */
const ADMIN_FACTOR = 3;
const DEFAULT_GLOBAL = { calls: 20_000, lookups: 300 };

function parseList(s: string | undefined): number[] {
  return (s ?? "").split(",").map((x) => Number(x.trim()));
}

export function quotas(env: Env, admin = false) {
  const u = parseList(env.TOKEN_DAILY_QUOTA);
  const g = parseList(env.TOKEN_GLOBAL_QUOTA);
  const pick = (v: number | undefined, d: number) => (v !== undefined && Number.isFinite(v) && v > 0 ? v : d);
  const f = admin ? ADMIN_FACTOR : 1;
  return {
    user: {
      calls: pick(u[0], DEFAULT_USER.calls) * f,
      writes: pick(u[1], DEFAULT_USER.writes) * f,
      photos: pick(u[2], DEFAULT_USER.photos) * f,
      lookups: pick(u[3], DEFAULT_USER.lookups) * f,
    },
    global: { calls: pick(g[0], DEFAULT_GLOBAL.calls), lookups: pick(g[1], DEFAULT_GLOBAL.lookups) },
  };
}

export const today = () => new Date().toISOString().slice(0, 10);

const LABEL: Record<keyof Usage, string> = { calls: "调用", writes: "写入", photos: "照片", lookups: "外部评分查询" };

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
  const c = { calls: cost.calls ?? 1, writes: cost.writes ?? 0, photos: cost.photos ?? 0, lookups: cost.lookups ?? 0 };
  const day = today();
  const [mine, all] = await env.DB.batch<any>([
    env.DB.prepare(
      `INSERT INTO usage (day, user_id, calls, writes, photos, lookups) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT (day, user_id) DO UPDATE SET
         calls = calls + excluded.calls, writes = writes + excluded.writes,
         photos = photos + excluded.photos, lookups = lookups + excluded.lookups
       RETURNING calls, writes, photos, lookups`,
    ).bind(day, userId, c.calls, c.writes, c.photos, c.lookups),
    env.DB.prepare("SELECT COALESCE(SUM(calls), 0) AS calls, COALESCE(SUM(lookups), 0) AS lookups FROM usage WHERE day = ?1").bind(day),
  ]);
  const used = mine.results[0] as Usage;
  const total = all.results[0] as { calls: number; lookups: number };
  const q = quotas(env, admin);
  for (const k of Object.keys(LABEL) as (keyof Usage)[]) {
    if (c[k] > 0 && used[k] > q.user[k]) {
      throw new HttpError(429, `今天的${LABEL[k]}额度用完了（${q.user[k]} 次），北京时间 08:00 / 日本时间 09:00 重置`);
    }
  }
  if (total.calls > q.global.calls) throw new HttpError(429, "全站今天的 API 额度用完了，明天再来");
  if (c.lookups > 0 && total.lookups > q.global.lookups) {
    throw new HttpError(429, "全站今天的外部评分查询额度用完了，明天再来（网页上手动加店不受影响）");
  }
  const ctx = callCtx();
  if (ctx) ctx.lookupsCharged += c.lookups;
  return used;
}

/**
 * After a token request: a lookup is charged as 1 up front, but one link can take several Google
 * calls (details, then a search, then a retry). Charge the difference, so `lookups` counts
 * real Google calls. Never throws: the work is done by now.
 */
export async function settleLookups(env: Env, userId: number) {
  const ctx = callCtx();
  if (!ctx) return;
  const extra = ctx.googleCalls - ctx.lookupsCharged;
  if (extra <= 0) return;
  ctx.lookupsCharged = ctx.googleCalls;
  try {
    await env.DB.prepare("UPDATE usage SET lookups = lookups + ?1 WHERE day = ?2 AND user_id = ?3").bind(extra, today(), userId).run();
  } catch (e) {
    console.warn("settle lookups", e);
  }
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
  const row = await env.DB.prepare("SELECT calls, writes, photos, lookups FROM usage WHERE day = ?1 AND user_id = ?2")
    .bind(today(), userId)
    .first<Usage>();
  const q = quotas(env, admin).user;
  const used = row ?? { calls: 0, writes: 0, photos: 0, lookups: 0 };
  return {
    day: today(),
    resets_at: new Date(Date.parse(`${today()}T00:00:00Z`) + 86_400_000).toISOString(),
    used,
    limit: q,
  };
}
