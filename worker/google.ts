import { AsyncLocalStorage } from "node:async_hooks";
import type { Env } from "./env";
import { HttpError } from "./util";

/*
 * Google Places API budget and accounting.
 *
 * Google counts its quotas per Pacific-time day (Demo keys: about 100 calls a day per API), so
 * the budget here does too. Every Places call goes through placesFetch (links.ts), which:
 *   1. asks gate() which keys may take one more call: today's budget left, not paused;
 *   2. records the call in `google_usage` (day, entry point, op.tier, key) and logs one line;
 *   3. pauses a key that answers 429/403, until the end of the Pacific day when Google says the
 *      daily quota is gone (or the key is refused), otherwise for 10 minutes.
 *
 * GOOGLE_DAILY_BUDGET is per key, as a comma list in key order: "90,200" lets the primary key take
 * 90 calls a day (under a Demo key's 100) and the fallback 200 (a billed key, as a cost guard).
 * A key with no number of its own takes the last one given; empty = 90 for every key.
 * The website, MCP and API tokens share the whole day's total (the primary key first, then the
 * fallback); only the cron is held to 30 % of it. Token users who are not admins are also held
 * to a number of real Google calls a day each (TOKEN_DAILY_QUOTA's 4th number, default 60),
 * counted in `google_user_usage` per Pacific day; admins have no personal limit.
 *
 * The entry point (and, for token requests, the caller) comes from an AsyncLocalStorage set for
 * each request / cron run (index.ts, mcp.ts).
 */

export type Source = "web" | "mcp" | "api" | "cron";

interface CallCtx {
  src: Source;
  /** Places API calls made so far in this request / cron run */
  googleCalls: number;
  /** Token requests (mcp / api): who is calling, for the personal Google limit */
  userId?: number;
  admin?: boolean;
}

const als = new AsyncLocalStorage<CallCtx>();

export function withSource<R>(src: Source, fn: () => R): R {
  return als.run({ src, googleCalls: 0 }, fn);
}

export const callCtx = () => als.getStore();
export const currentSource = (): Source => als.getStore()?.src ?? "web";

/** A token request (MCP or API): its entry point and caller. */
export function setCaller(src: "mcp" | "api", userId: number, admin: boolean) {
  const ctx = als.getStore();
  if (!ctx) return;
  ctx.src = src;
  ctx.userId = userId;
  ctx.admin = admin;
}

export const DEFAULT_BUDGET = 90;
const CRON_SHARE = 0.3;
const DEFAULT_USER_LIMIT = 60;
const SHORT_PAUSE_MS = 10 * 60_000;

/** Each key's calls a day, in googleKeys() order (GOOGLE_DAILY_BUDGET, e.g. "90,200"). */
export function budgets(env: Env, nKeys: number): number[] {
  const given = (env.GOOGLE_DAILY_BUDGET ?? "")
    .split(",")
    .map((s) => (s.trim() ? Number(s) : NaN))
    .map((n) => (Number.isFinite(n) && n >= 0 ? Math.floor(n) : null));
  const out: number[] = [];
  for (let i = 0; i < nKeys; i++) out.push(given[i] ?? (i > 0 ? out[i - 1] : DEFAULT_BUDGET));
  return out;
}

const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);

/** Google calls a day for one token user who is not an admin (null = no personal limit). */
export function userGoogleLimit(env: Env, admin: boolean): number | null {
  if (admin) return null;
  const n = Number((env.TOKEN_DAILY_QUOTA ?? "").split(",")[3]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_USER_LIMIT;
}

/** Google's quota day: the date in Pacific time, e.g. "2026-12-15". */
export function ptDay(d = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

export class GoogleBudgetError extends HttpError {
  constructor(message: string) {
    super(429, message);
    this.name = "GoogleBudgetError";
  }
}

export const MSG_GOOGLE_DAY = "今天的 Google 查询额度用完了，北京时间约 16:00 / 日本时间约 17:00 重置";
export const MSG_GOOGLE_PAUSED = "Google 查询暂时被限流了，过几分钟再试";
const MSG_GOOGLE_USER = "你今天的 Google 查询次数用完了（{n} 次），北京时间约 16:00 / 日本时间约 17:00 重置";
const MSG_GOOGLE_CRON = "cron: Google share for today used up";

type Pause = "day" | "short" | null;

interface State {
  day: string;
  byKey: number[];
  bySrc: Partial<Record<Source, number>>;
  total: number;
  paused: Pause[];
  /** Today's calls by the token user of this request, if any */
  mine: number;
}

function pauseOf(value: string | undefined, day: string): Pause {
  if (!value) return null;
  if (value === `day:${day}`) return "day";
  if (value.startsWith("until:") && Number(value.slice(6)) > Date.now()) return "short";
  return null;
}

async function loadState(env: Env, nKeys: number, userId?: number): Promise<State> {
  const day = ptDay();
  const [usage, pauses, mine] = await env.DB.batch<any>([
    env.DB.prepare("SELECT key_idx, src, SUM(calls) AS n FROM google_usage WHERE day = ?1 GROUP BY key_idx, src").bind(day),
    env.DB.prepare("SELECT key, value FROM settings WHERE key LIKE 'google_pause_%'"),
    env.DB.prepare("SELECT calls FROM google_user_usage WHERE day = ?1 AND user_id = ?2").bind(day, userId ?? 0),
  ]);
  const st: State = {
    day,
    byKey: Array(nKeys).fill(0),
    bySrc: {},
    total: 0,
    paused: Array(nKeys).fill(null),
    mine: (mine.results[0] as { calls: number } | undefined)?.calls ?? 0,
  };
  for (const r of usage.results as { key_idx: number; src: Source; n: number }[]) {
    if (r.key_idx < nKeys) st.byKey[r.key_idx] += r.n;
    st.bySrc[r.src] = (st.bySrc[r.src] ?? 0) + r.n;
    st.total += r.n;
  }
  for (const r of pauses.results as { key: string; value: string }[]) {
    const i = Number(r.key.slice("google_pause_".length));
    if (i < nKeys) st.paused[i] = pauseOf(r.value, day);
  }
  return st;
}

/**
 * The keys (indexes into googleKeys()) that may take one more call now, primary first.
 * Throws GoogleBudgetError (HTTP 429) when there is none for this entry point.
 */
export async function gate(env: Env, nKeys: number): Promise<number[]> {
  const ctx = als.getStore();
  const token = ctx?.userId !== undefined && (ctx.src === "mcp" || ctx.src === "api");
  let st: State;
  try {
    st = await loadState(env, nKeys, token ? ctx.userId : undefined);
  } catch (e) {
    // Accounting must not take Google down with it (e.g. a local DB without the migration)
    console.warn("google budget unavailable", e);
    return [...Array(nKeys).keys()];
  }
  const per = budgets(env, nKeys);
  const cap = sum(per);
  const src = currentSource();
  if (st.total >= cap) throw new GoogleBudgetError(MSG_GOOGLE_DAY);
  if (src === "cron" && (st.bySrc.cron ?? 0) >= Math.floor(cap * CRON_SHARE)) throw new GoogleBudgetError(MSG_GOOGLE_CRON);
  const limit = token ? userGoogleLimit(env, !!ctx.admin) : null;
  if (limit !== null && st.mine >= limit) throw new GoogleBudgetError(MSG_GOOGLE_USER.replace("{n}", String(limit)));
  const usable = [...Array(nKeys).keys()].filter((i) => !st.paused[i] && st.byKey[i] < per[i]);
  if (!usable.length) throw new GoogleBudgetError(st.paused.includes("short") ? MSG_GOOGLE_PAUSED : MSG_GOOGLE_DAY);
  return usable;
}

/** One Places API call made: count it (per request and in D1) and log it. */
export async function recordCall(env: Env, op: string, keyIdx: number, status: number, ms: number) {
  const ctx = als.getStore();
  if (ctx) ctx.googleCalls++;
  const src = ctx?.src ?? "web";
  console.log({ message: "places call", src, op, key: keyIdx, status, ms });
  const day = ptDay();
  const stmts = [
    env.DB.prepare(
      `INSERT INTO google_usage (day, src, op, key_idx, calls, errors) VALUES (?1, ?2, ?3, ?4, 1, ?5)
       ON CONFLICT (day, src, op, key_idx) DO UPDATE SET calls = calls + 1, errors = errors + excluded.errors`,
    ).bind(day, src, op, keyIdx, status >= 400 ? 1 : 0),
  ];
  if (ctx?.userId !== undefined && (src === "mcp" || src === "api")) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO google_user_usage (day, user_id, calls) VALUES (?1, ?2, 1)
         ON CONFLICT (day, user_id) DO UPDATE SET calls = calls + 1`,
      ).bind(day, ctx.userId),
    );
  }
  try {
    await env.DB.batch(stmts);
  } catch (e) {
    console.warn("google usage not recorded", e);
  }
}

/** A key answered 429/403: skip it for the rest of the Pacific day, or for 10 minutes. */
export async function pauseKey(env: Env, keyIdx: number, wholeDay: boolean) {
  const value = wholeDay ? `day:${ptDay()}` : `until:${Date.now() + SHORT_PAUSE_MS}`;
  console.warn("places key paused", keyIdx, value);
  try {
    await env.DB.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, unixepoch())
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
      .bind(`google_pause_${keyIdx}`, value)
      .run();
  } catch (e) {
    console.warn("google pause not saved", e);
  }
}

/** A key answered again (the admin's key test): stop skipping it. */
export async function unpauseKey(env: Env, keyIdx: number) {
  try {
    await env.DB.prepare("DELETE FROM settings WHERE key = ?1").bind(`google_pause_${keyIdx}`).run();
  } catch (e) {
    console.warn("google pause not cleared", e);
  }
}

/** Is a 429/403 answer about the daily quota (or a refused key), rather than a short burst limit? */
export function isDailyRefusal(status: number, body: string) {
  return status === 403 || /per\s*day|daily/i.test(body);
}

/** Admin view: today's state and the last 7 Pacific days, per entry point / op / key. */
export async function googleUsageReport(env: Env, nKeys: number) {
  const since = ptDay(new Date(Date.now() - 6 * 86_400_000));
  const [rows, st] = await Promise.all([
    env.DB.prepare("SELECT day, src, op, key_idx, calls, errors FROM google_usage WHERE day >= ?1 ORDER BY day DESC, calls DESC")
      .bind(since)
      .all<{ day: string; src: Source; op: string; key_idx: number; calls: number; errors: number }>(),
    loadState(env, nKeys),
  ]);
  const per = budgets(env, nKeys);
  const cap = sum(per);
  return {
    day: st.day,
    keys: nKeys,
    budgets: per,
    capacity: cap,
    shares: { cron: Math.floor(cap * CRON_SHARE) },
    today: { total: st.total, by_key: st.byKey, by_src: st.bySrc, paused: st.paused },
    rows: rows.results,
  };
}

/** A token user's Google calls today (Pacific day) against their limit and what the site has left. */
export async function googleUsageFor(env: Env, nKeys: number, userId: number, admin: boolean) {
  const st = await loadState(env, nKeys, userId);
  const siteLeft = Math.max(0, sum(budgets(env, nKeys)) - st.total);
  const limit = userGoogleLimit(env, admin);
  const day = st.day;
  return {
    day,
    used: st.mine,
    /** null: no personal limit (admins) */
    limit,
    /** What this person can still use today: their own limit, and what the site has left */
    left: Math.min(siteLeft, limit === null ? siteLeft : Math.max(0, limit - st.mine)),
  };
}
