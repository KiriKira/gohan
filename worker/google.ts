import { AsyncLocalStorage } from "node:async_hooks";
import type { Env } from "./env";
import { HttpError } from "./util";

/*
 * Google Places API budget and accounting.
 *
 * Google counts its quotas per Pacific-time day (Demo keys: about 100 calls a day per API) and its
 * free usage per Pacific-time month (billed keys: per SKU, e.g. 1,000 calls a month of Place Details
 * Enterprise and another 1,000 of Text Search Enterprise), so the budgets here do too.
 *
 * Calls are named method.tier: details.enterprise, searchText.pro … (PLACES_SKUS). Before calling,
 * links.ts opens a Gate, which tells for each call which keys may still take it and how much each
 * has left (slots). Ratings can come from either Enterprise SKU, so links.ts picks between them by
 * what is left. Every call is then
 *   - recorded in `google_usage` (day, entry point, method.tier, key) and logged as one line;
 *   - on 429, that method is paused on that key (Google's quotas are per method), until the end of
 *     the Pacific day when Google says the daily quota is gone, otherwise for 10 minutes;
 *   - on 403 (key disabled or restricted), the whole key is paused until the end of the day.
 *
 * Budgets are per key, in key order (GOOGLE_MAPS_API_KEY, then GOOGLE_MAPS_API_KEY_FALLBACK):
 *   GOOGLE_DAILY_BUDGET    calls a day, keys separated by commas. "90,none" = 90 for the main key,
 *                          no daily limit for the fallback. "details=90 searchText=90" limits each
 *                          method on its own, "150 details=90" both together and one of them. A key
 *                          without an entry takes the last one; empty = 90 for every key.
 *   GOOGLE_MONTHLY_BUDGET  calls a month per SKU, keys separated by ";": "none; enterprise=1000
 *                          pro=5000" = nothing for the main key; the fallback may make 1,000 calls
 *                          of each Enterprise SKU and 5,000 of each Pro SKU. "details.enterprise=500"
 *                          sets one SKU, and 0 turns it off. A key without an entry has no monthly
 *                          limit. searchText.ids (place ids only) is free without limit at Google.
 * The website, MCP and API tokens share what the keys allow (the main key first, then the
 * fallback). The cron may use at most 30 % of each daily limit (a Demo key's day is shared with
 * people), but calls without a daily limit (a billed key within its monthly budget) are open to
 * it: their free usage would otherwise go unused. Token users who are not admins are also held to
 * a number of real Google calls a day each (TOKEN_DAILY_QUOTA's 4th number, default 60; the free
 * ids calls don't count), kept in `google_user_usage` per Pacific day; admins have no personal limit.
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

export type Method = "details" | "searchText";
const METHODS: Method[] = ["details", "searchText"];
const methodOf = (op: string) => op.split(".")[0] as Method;

/** A key's calls a day: all together, and / or per method. */
export interface DailyBudget {
  total: Limit;
  methods: Partial<Record<Method, number>>;
}

function parseDaily(entry: string | undefined): DailyBudget | undefined {
  const out: DailyBudget = { total: null, methods: {} };
  let given = false;
  for (const v of (entry ?? "").split(/\s+/).filter(Boolean)) {
    const m = v.match(/^(?:(\w+)=)?(\d+)$/);
    if (NO_LIMIT.test(v)) given = true;
    else if (m && !m[1]) (out.total = Number(m[2])), (given = true);
    else if (m && METHODS.includes(m[1] as Method)) (out.methods[m[1] as Method] = Number(m[2])), (given = true);
    else console.warn("GOOGLE_DAILY_BUDGET: ignored", v);
  }
  return given ? out : undefined;
}

/** Each key's calls a day, in googleKeys() order (GOOGLE_DAILY_BUDGET, e.g. "90,none"). */
export function dailyBudgets(env: Env, nKeys: number): DailyBudget[] {
  const given = (env.GOOGLE_DAILY_BUDGET ?? "").split(",").map(parseDaily);
  const out: DailyBudget[] = [];
  for (let i = 0; i < nKeys; i++) out.push(given[i] ?? out[i - 1] ?? { total: DEFAULT_BUDGET, methods: {} });
  return out;
}

/** What a key's daily limits allow together (null: some method has no limit). */
function dayTotal(d: DailyBudget): Limit {
  const each = METHODS.map((m) => d.methods[m]);
  const sum = each.every((n) => n !== undefined) ? each.reduce((a: number, n) => a + n!, 0) : null;
  return d.total === null ? sum : sum === null ? d.total : Math.min(d.total, sum);
}

/** The SKUs links.ts calls (method.tier), for spreading a tier's monthly budget over them. */
export const PLACES_SKUS = ["details.pro", "details.enterprise", "searchText.ids", "searchText.pro", "searchText.enterprise"];
/** The ones that answer with ratings */
const RATING_SKUS = ["details.enterprise", "searchText.enterprise"];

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
  /** Today's calls per key and method, and the cron's part of them */
  today: Record<Method, { all: number; cron: number }>[];
  /** This month's calls per key and SKU */
  monthByKey: Map<string, number>[];
  bySrc: Partial<Record<Source, number>>;
  /** Whole keys paused */
  paused: Pause[];
  /** Methods paused on a key */
  pausedMethods: Partial<Record<Method, Pause>>[];
  /** Today's calls by the token user of this request, if any */
  mine: number;
}

const callsOf = (st: State, i: number, src: "all" | "cron" = "all") => METHODS.reduce((a, m) => a + st.today[i][m][src], 0);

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
    env.DB.prepare("SELECT key_idx, src, op, SUM(calls) AS n FROM google_usage WHERE day = ?1 GROUP BY key_idx, src, op").bind(day),
    env.DB.prepare("SELECT key, value FROM settings WHERE key LIKE 'google_pause_%'"),
    env.DB.prepare("SELECT calls FROM google_user_usage WHERE day = ?1 AND user_id = ?2").bind(day, userId ?? 0),
    env.DB.prepare("SELECT key_idx, op, SUM(calls) AS n FROM google_usage WHERE day >= ?1 GROUP BY key_idx, op").bind(monthStart),
  ]);
  const st: State = {
    day,
    monthStart,
    today: [...Array(nKeys)].map(() => ({ details: { all: 0, cron: 0 }, searchText: { all: 0, cron: 0 } })),
    monthByKey: [...Array(nKeys)].map(() => new Map()),
    bySrc: {},
    paused: Array(nKeys).fill(null),
    pausedMethods: [...Array(nKeys)].map(() => ({})),
    mine: (mine.results[0] as { calls: number } | undefined)?.calls ?? 0,
  };
  for (const r of usage.results as { key_idx: number; src: Source; op: string; n: number }[]) {
    st.bySrc[r.src] = (st.bySrc[r.src] ?? 0) + r.n;
    const t = st.today[r.key_idx]?.[methodOf(r.op)];
    if (!t) continue;
    t.all += r.n;
    if (r.src === "cron") t.cron += r.n;
  }
  for (const r of month.results as { key_idx: number; op: string; n: number }[]) {
    if (r.key_idx < nKeys) st.monthByKey[r.key_idx].set(r.op, r.n);
  }
  for (const r of pauses.results as { key: string; value: string }[]) {
    // google_pause_<key> or google_pause_<key>_<method>
    const [i, method] = r.key.slice("google_pause_".length).split("_");
    if (!(Number(i) < nKeys)) continue;
    const p = pauseOf(r.value, day);
    if (method) st.pausedMethods[Number(i)][method as Method] = p;
    else st.paused[Number(i)] = p;
  }
  return st;
}

/** One key that may take a call now. */
export interface Slot {
  /** Index into googleKeys() */
  key: number;
  /** method.tier */
  op: string;
  /** How many more of these the key's budgets allow (null: no limit) */
  left: Limit;
  /** Counts against a daily limit of the key */
  daily: boolean;
  /** Free usage of its own that ratings can't use: to be taken before the other keys */
  apart: boolean;
}

/** The order to try slots in: main key first, except for calls with free usage of their own elsewhere. */
export const slotOrder = (a: Slot, b: Slot) => Number(b.apart) - Number(a.apart) || a.key - b.key;

/** What each key can still take, as of when it was opened (one read of the counters). */
export class Gate {
  private daily: DailyBudget[];
  private monthly: Map<string, number>[];
  /** st null: the counters could not be read. Accounting must not take Google down with it. */
  constructor(
    env: Env,
    private nKeys: number,
    private st: State | null,
    private cron: boolean,
  ) {
    this.daily = dailyBudgets(env, nKeys);
    this.monthly = monthlyBudgets(env, nKeys);
  }

  /** What key i has left for this call, or why it can't take it. */
  private look(i: number, op: string): { left: Limit; daily: boolean } | "day" | "short" | "month" {
    const { st } = this;
    const method = methodOf(op);
    const d = this.daily[i];
    const daily = d.total !== null || d.methods[method] !== undefined;
    if (!st) return { left: null, daily };
    const paused = st.paused[i] ?? st.pausedMethods[i][method];
    if (paused) return paused;
    let left = Infinity;
    const limit = (n: number, all: number, cron: number) => {
      left = Math.min(left, n - all, this.cron ? Math.floor(n * CRON_SHARE) - cron : Infinity);
    };
    if (d.total !== null) limit(d.total, callsOf(st, i), callsOf(st, i, "cron"));
    if (d.methods[method] !== undefined) limit(d.methods[method], st.today[i][method].all, st.today[i][method].cron);
    if (left <= 0) return "day";
    const m = this.monthly[i].get(op);
    if (m !== undefined) left = Math.min(left, m - (st.monthByKey[i].get(op) ?? 0));
    if (left <= 0) return "month";
    return { left: left === Infinity ? null : left, daily };
  }

  /**
   * The keys that may take one more of this call, main key first. Calls without ratings leave a
   * daily limit (which every call counts against) to those with: they go first to keys where they
   * are free usage of their own, i.e. a monthly budget for that SKU, or ids searches.
   */
  slots(op: string): Slot[] {
    return [...Array(this.nKeys).keys()]
      .flatMap((key): Slot[] => {
        const r = this.look(key, op);
        if (typeof r === "string") return [];
        const apart = !RATING_SKUS.includes(op) && !r.daily && (r.left !== null || op.endsWith(".ids"));
        return [{ key, op, ...r, apart }];
      })
      .sort(slotOrder);
  }

  /** Has the key been refused for this call since the slots were listed? */
  shut(slot: Slot): boolean {
    return !!(this.st?.paused[slot.key] ?? this.st?.pausedMethods[slot.key][methodOf(slot.op)]);
  }

  /** A key was refused just now: don't try it again in this request. */
  refused(key: number, method: Method | null, wholeDay: boolean) {
    const p = wholeDay ? "day" : "short";
    if (!this.st) return;
    if (method) this.st.pausedMethods[key][method] = p;
    else this.st.paused[key] = p;
  }

  /** The error for when no key can take any of these calls: the soonest way back. */
  refusal(ops: string[]): GoogleBudgetError {
    if (this.cron) return new GoogleBudgetError(MSG_GOOGLE_CRON);
    if (!this.st) return new GoogleBudgetError(MSG_GOOGLE_PAUSED);
    const why = [...Array(this.nKeys).keys()].flatMap((i) => ops.map((op) => this.look(i, op)));
    return new GoogleBudgetError(why.includes("short") ? MSG_GOOGLE_PAUSED : why.includes("day") ? MSG_GOOGLE_DAY : MSG_GOOGLE_MONTH);
  }
}

/** Reads the counters. Throws GoogleBudgetError (HTTP 429) when the token user is at their own limit. */
export async function openGate(env: Env, nKeys: number): Promise<Gate> {
  const ctx = als.getStore();
  const token = ctx?.userId !== undefined && (ctx.src === "mcp" || ctx.src === "api");
  let st: State | null = null;
  try {
    st = await loadState(env, nKeys, token ? ctx.userId : undefined);
  } catch (e) {
    // e.g. a local DB without the migration
    console.warn("google budget unavailable", e);
  }
  const limit = token ? userGoogleLimit(env, !!ctx.admin) : null;
  if (st && limit !== null && st.mine >= limit) throw new GoogleBudgetError(MSG_GOOGLE_USER.replace("{n}", String(limit)));
  return new Gate(env, nKeys, st, currentSource() === "cron");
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
  if (ctx?.userId !== undefined && (src === "mcp" || src === "api") && !op.endsWith(".ids")) {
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

/** A key answered 429 (skip that method on it) or 403 (method null: skip the key), for the rest of the Pacific day or 10 minutes. */
export async function pauseKey(env: Env, keyIdx: number, method: Method | null, wholeDay: boolean) {
  const value = wholeDay ? `day:${ptDay()}` : `until:${Date.now() + SHORT_PAUSE_MS}`;
  console.warn("places key paused", keyIdx, method ?? "all", value);
  try {
    await env.DB.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, unixepoch())
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
      .bind(`google_pause_${keyIdx}${method ? `_${method}` : ""}`, value)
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
  const totals = daily.map(dayTotal);
  const monthly = monthlyBudgets(env, nKeys).flatMap((m, key) =>
    [...m].map(([op, limit]) => ({ key, op, used: st.monthByKey[key].get(op) ?? 0, limit })),
  );
  // The cron's share of each daily limit, and its calls that count against one
  let cron: number | null = null;
  let cronUsed = 0;
  daily.forEach((d, i) => {
    const limited = METHODS.filter((m) => d.total !== null || d.methods[m] !== undefined);
    if (!limited.length) return;
    const share = d.total !== null ? Math.floor(dayTotal(d)! * CRON_SHARE) : limited.reduce((a, m) => a + Math.floor(d.methods[m]! * CRON_SHARE), 0);
    cron = (cron ?? 0) + share;
    cronUsed += limited.reduce((a, m) => a + st.today[i][m].cron, 0);
  });
  return {
    day: st.day,
    month: st.monthStart.slice(0, 7),
    keys: nKeys,
    /** Each key's calls a day (null: no daily limit) */
    budgets: totals,
    /** Today's calls against the daily limits set per method */
    daily_methods: daily.flatMap((d, key) =>
      METHODS.filter((m) => d.methods[m] !== undefined).map((method) => ({ key, method, used: st.today[key][method].all, limit: d.methods[method]! })),
    ),
    /** This month's calls against each monthly SKU budget */
    monthly,
    /** null: some key has no daily limit */
    capacity: totals.every((n) => n !== null) ? totals.reduce((a: number, n) => a + n!, 0) : null,
    /** cron: its share of the daily limits; cron_used: its calls against them today */
    shares: { cron, cron_used: cronUsed },
    today: {
      total: Object.values(st.bySrc).reduce((a, n) => a + n, 0),
      by_key: st.today.map((_, i) => callsOf(st, i)),
      by_src: st.bySrc,
      paused: st.paused,
      /** Methods Google refused on a key that is otherwise in use */
      paused_methods: st.pausedMethods.flatMap((m, key) => METHODS.filter((k) => m[k]).map((method) => ({ key, method, until: m[method]! }))),
    },
    rows: rows.results,
  };
}

/** How many more ratings the keys can still fetch today, from either Enterprise SKU (null: no limit). */
function siteLeft(env: Env, nKeys: number, st: State): number | null {
  const gate = new Gate(env, nKeys, st, false);
  const slots = RATING_SKUS.flatMap((op) => gate.slots(op));
  if (slots.some((s) => s.left === null)) return null;
  return dailyBudgets(env, nKeys).reduce((sum, d, i) => {
    const left = slots.filter((s) => s.key === i).reduce((a, s) => a + s.left!, 0);
    return sum + (d.total === null ? left : Math.min(left, Math.max(0, d.total - callsOf(st, i))));
  }, 0);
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
