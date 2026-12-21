import { AsyncLocalStorage } from "node:async_hooks";
import type { Env } from "./env";
import { HttpError } from "./util";

/*
 * Google Places API budget and accounting.
 *
 * Google counts its quotas per Pacific-time day (Demo keys: about 100 calls a day per API) and its
 * free usage per Pacific-time month (billed keys: per SKU, e.g. 1,000 Enterprise and 5,000 Pro calls
 * a month for each SKU), so the budgets here do too. Every Places call goes through placesFetch
 * (links.ts), which:
 *   1. asks gate() which keys may take one more call of that SKU: within the key's daily and
 *      monthly budgets, not paused;
 *   2. records the call in `google_usage` (day, entry point, op.tier, key) and logs one line;
 *   3. pauses a key that answers 429/403, until the end of the Pacific day when Google says the
 *      daily quota is gone (or the key is refused), otherwise for 10 minutes.
 *
 * Budgets are per key, in key order (GOOGLE_MAPS_API_KEY, then GOOGLE_MAPS_API_KEY_FALLBACK):
 *   GOOGLE_DAILY_BUDGET    calls a day, comma-separated: "90,none" = 90 for the main key, no daily
 *                          limit for the fallback. A key without an entry takes the last one;
 *                          empty = 90 for every key.
 *   GOOGLE_MONTHLY_BUDGET  calls a month per SKU, keys separated by ";": "none; enterprise=1000
 *                          pro=5000" = nothing for the main key; the fallback may make 1,000 calls
 *                          of each Enterprise SKU (details.enterprise, searchText.enterprise) and
 *                          5,000 of each Pro SKU. "details.enterprise=500" sets one SKU. A key
 *                          without an entry has no monthly limit.
 * The website, MCP and API tokens share what the keys allow (the main key first, then the
 * fallback). The cron may use at most 30 % of the keys that have a daily budget (a Demo key's
 * day is shared with people), but keys without one (a billed key within its monthly budget)
 * are open to it: their free usage would otherwise go unused. Token users who are not admins are also held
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

/** null: no limit */
type Limit = number | null;

const NO_LIMIT = /^(none|no|unlimited|-|∞)$/i;

/** Each key's calls a day, in googleKeys() order (GOOGLE_DAILY_BUDGET, e.g. "90,none"). */
export function dailyBudgets(env: Env, nKeys: number): Limit[] {
  const given = (env.GOOGLE_DAILY_BUDGET ?? "").split(",").map((s): Limit | undefined => {
    const v = s.trim();
    if (NO_LIMIT.test(v)) return null;
    const n = v ? Number(v) : NaN;
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
  });
  const out: Limit[] = [];
  for (let i = 0; i < nKeys; i++) {
    const g = given[i];
    out.push(g !== undefined ? g : i > 0 ? out[i - 1] : DEFAULT_BUDGET);
  }
  return out;
}

/** The SKUs placesFetch reports (op.tier), for spreading a tier's monthly budget over them. */
export const PLACES_SKUS = ["details.pro", "details.enterprise", "searchText.pro", "searchText.enterprise"];

/**
 * Each key's calls a month per SKU (GOOGLE_MONTHLY_BUDGET, e.g. "none; enterprise=1000 pro=5000").
 * "enterprise=1000" gives every Enterprise SKU 1,000 of its own, as Google's free usage does.
 */
export function monthlyBudgets(env: Env, nKeys: number): Map<string, number>[] {
  const parts = (env.GOOGLE_MONTHLY_BUDGET ?? "").split(";");
  return [...Array(nKeys).keys()].map((i) => {
    const out = new Map<string, number>();
    const tiers: [string, number][] = [];
    for (const item of (parts[i] ?? "").split(/[\s,]+/)) {
      const m = item.match(/^([\w.]+)=(\d+)$/);
      if (!m) continue;
      if (m[1].includes(".")) out.set(m[1], Number(m[2]));
      else tiers.push([m[1], Number(m[2])]);
    }
    // A single SKU's own number beats its tier's
    for (const [tier, n] of tiers) for (const sku of PLACES_SKUS) if (sku.endsWith(`.${tier}`) && !out.has(sku)) out.set(sku, n);
    return out;
  });
}

/** Today's cron calls on the keys that have a daily budget (what the cron's share limits). */
function cronOnDailyKeys(st: State, daily: Limit[]) {
  return st.cronByKey.reduce((a, n, i) => (daily[i] !== null ? a + n : a), 0);
}

/** What the daily budgets add up to (null when a key has none), and the cron's share of it. */
function capacity(daily: Limit[]) {
  const finite = daily.filter((n): n is number => n !== null);
  const total = finite.length === daily.length ? finite.reduce((a, b) => a + b, 0) : null;
  const cron = finite.length ? Math.floor(finite.reduce((a, b) => a + b, 0) * CRON_SHARE) : null;
  return { total, cron };
}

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
const MSG_GOOGLE_MONTH = "这个月的 Google 免费查询额度用完了，每月 1 日（太平洋时间）重置";
const MSG_GOOGLE_USER = "你今天的 Google 查询次数用完了（{n} 次），北京时间约 16:00 / 日本时间约 17:00 重置";
const MSG_GOOGLE_CRON = "cron: Google share for today used up";

type Pause = "day" | "short" | null;

interface State {
  day: string;
  /** First day of the Pacific month, e.g. "2026-12-01" */
  monthStart: string;
  byKey: number[];
  /** This month's calls per key and SKU */
  monthByKey: Map<string, number>[];
  bySrc: Partial<Record<Source, number>>;
  /** Today's cron calls per key */
  cronByKey: number[];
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
  const monthStart = `${day.slice(0, 7)}-01`;
  const [usage, pauses, mine, month] = await env.DB.batch<any>([
    env.DB.prepare("SELECT key_idx, src, SUM(calls) AS n FROM google_usage WHERE day = ?1 GROUP BY key_idx, src").bind(day),
    env.DB.prepare("SELECT key, value FROM settings WHERE key LIKE 'google_pause_%'"),
    env.DB.prepare("SELECT calls FROM google_user_usage WHERE day = ?1 AND user_id = ?2").bind(day, userId ?? 0),
    env.DB.prepare("SELECT key_idx, op, SUM(calls) AS n FROM google_usage WHERE day >= ?1 GROUP BY key_idx, op").bind(monthStart),
  ]);
  const st: State = {
    day,
    monthStart,
    byKey: Array(nKeys).fill(0),
    monthByKey: [...Array(nKeys)].map(() => new Map()),
    bySrc: {},
    cronByKey: Array(nKeys).fill(0),
    total: 0,
    paused: Array(nKeys).fill(null),
    mine: (mine.results[0] as { calls: number } | undefined)?.calls ?? 0,
  };
  for (const r of usage.results as { key_idx: number; src: Source; n: number }[]) {
    if (r.key_idx < nKeys) st.byKey[r.key_idx] += r.n;
    st.bySrc[r.src] = (st.bySrc[r.src] ?? 0) + r.n;
    if (r.src === "cron" && r.key_idx < nKeys) st.cronByKey[r.key_idx] += r.n;
    st.total += r.n;
  }
  for (const r of month.results as { key_idx: number; op: string; n: number }[]) {
    if (r.key_idx < nKeys) st.monthByKey[r.key_idx].set(r.op, r.n);
  }
  for (const r of pauses.results as { key: string; value: string }[]) {
    const i = Number(r.key.slice("google_pause_".length));
    if (i < nKeys) st.paused[i] = pauseOf(r.value, day);
  }
  return st;
}

/**
 * The keys (indexes into googleKeys()) that may take one more call of this SKU (op.tier) now,
 * primary first. Throws GoogleBudgetError (HTTP 429) when there is none for this entry point.
 */
export async function gate(env: Env, nKeys: number, op: string): Promise<number[]> {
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
  const daily = dailyBudgets(env, nKeys);
  const monthly = monthlyBudgets(env, nKeys);
  // The cron's share of the daily-limited keys used up: only keys without a daily budget are left to it
  const cronShut = currentSource() === "cron" && cronOnDailyKeys(st, daily) >= (capacity(daily).cron ?? Infinity);
  const limit = token ? userGoogleLimit(env, !!ctx.admin) : null;
  if (limit !== null && st.mine >= limit) throw new GoogleBudgetError(MSG_GOOGLE_USER.replace("{n}", String(limit)));
  // Why each key can't take the call, if it can't
  const blocked = [...Array(nKeys).keys()].map((i): Pause | "month" => {
    if (st.paused[i]) return st.paused[i];
    if (daily[i] !== null && (cronShut || st.byKey[i] >= daily[i]!)) return "day";
    const m = monthly[i].get(op);
    if (m !== undefined && (st.monthByKey[i].get(op) ?? 0) >= m) return "month";
    return null;
  });
  const usable = [...Array(nKeys).keys()].filter((i) => !blocked[i]);
  if (!usable.length && cronShut) throw new GoogleBudgetError(MSG_GOOGLE_CRON);
  if (!usable.length) {
    // The soonest way back: a short pause, then tomorrow, then next month
    throw new GoogleBudgetError(blocked.includes("short") ? MSG_GOOGLE_PAUSED : blocked.includes("day") ? MSG_GOOGLE_DAY : MSG_GOOGLE_MONTH);
  }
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
  const daily = dailyBudgets(env, nKeys);
  const cap = capacity(daily);
  const monthly = monthlyBudgets(env, nKeys).flatMap((m, key) =>
    [...m].map(([op, limit]) => ({ key, op, used: st.monthByKey[key].get(op) ?? 0, limit })),
  );
  return {
    day: st.day,
    month: st.monthStart.slice(0, 7),
    keys: nKeys,
    /** Each key's calls a day (null: no daily limit) */
    budgets: daily,
    /** This month's calls against each monthly SKU budget */
    monthly,
    /** null: some key has no daily limit */
    capacity: cap.total,
    /** cron: its share of the daily-limited keys; cron_used: its calls on those keys today */
    shares: { cron: cap.cron, cron_used: cronOnDailyKeys(st, daily) },
    today: { total: st.total, by_key: st.byKey, by_src: st.bySrc, paused: st.paused },
    rows: rows.results,
  };
}

/**
 * Roughly how many more calls the keys allow today: what is left of each daily budget, or, for a
 * key without one, of its tightest monthly SKU budget. null: some key has no limit at all.
 */
function siteLeft(env: Env, nKeys: number, st: State): number | null {
  const daily = dailyBudgets(env, nKeys);
  const monthly = monthlyBudgets(env, nKeys);
  let left = 0;
  for (let i = 0; i < nKeys; i++) {
    if (st.paused[i] === "day") continue;
    const m = [...monthly[i]].map(([op, n]) => Math.max(0, n - (st.monthByKey[i].get(op) ?? 0)));
    const d = daily[i] !== null ? Math.max(0, daily[i]! - st.byKey[i]) : null;
    const k = d !== null ? (m.length ? Math.min(d, Math.min(...m)) : d) : m.length ? Math.min(...m) : null;
    if (k === null) return null;
    left += k;
  }
  return left;
}

/** A token user's Google calls today (Pacific day) against their limit and what the site has left. */
export async function googleUsageFor(env: Env, nKeys: number, userId: number, admin: boolean) {
  const st = await loadState(env, nKeys, userId);
  const site = siteLeft(env, nKeys, st);
  const limit = userGoogleLimit(env, admin);
  const mineLeft = limit === null ? null : Math.max(0, limit - st.mine);
  const day = st.day;
  return {
    day,
    used: st.mine,
    /** null: no personal limit (admins) */
    limit,
    /** What this person can still use today: their own limit, and what the site has left (null: no limit) */
    left: site === null ? mineLeft : mineLeft === null ? site : Math.min(site, mineLeft),
  };
}
