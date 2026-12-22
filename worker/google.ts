import { AsyncLocalStorage } from "node:async_hooks";
import type { Env } from "./env";
import { HttpError } from "./util";

/*
 * Google Places API keys, budgets and accounting.
 *
 * Any number of keys: GOOGLE_MAPS_API_KEY, GOOGLE_MAPS_API_KEY_FALLBACK, then
 * GOOGLE_MAPS_API_KEY_FALLBACK_2, _3 …  GOOGLE_KEY_TYPES says what each is, in that order,
 * separated by commas, e.g. "demo, billed":
 *   demo     a Maps Demo Key: free, about 100 calls a Pacific-time day. Held to 90 a day per method
 *            unless given: "demo 90" (all calls together), "demo details=50 searchText=90".
 *   billed   a key with billing: free usage per SKU and Pacific-time month (FREE_MONTHLY), then paid.
 *            Held to the free usage unless given: "billed enterprise=2000" (each Enterprise SKU),
 *            "billed details.enterprise=500", 0 = don't use, "billed none" = no limit.
 * A key without a type is taken as billed, held to the free usage: whatever it is, it costs nothing.
 *
 * Calls are named method.tier: details.enterprise, searchText.pro … (SKUS). Before calling, links.ts
 * opens a Gate, which lists the keys that may take a call (slots) with what each has left. The order
 * doesn't depend on the order of the keys (see bySlot): what expires today first, then whichever
 * free usage has most left, and calls that cost money last. Every call is then
 *   - recorded in `google_usage` (day, entry point, method.tier, key) and logged as one line;
 *   - on 429, that method is paused on that key (Google's quotas are per method), until the end of
 *     the Pacific day when Google says the daily quota is gone, otherwise for 10 minutes;
 *   - on 403 (key disabled or restricted), the whole key is paused until the end of the day.
 *
 * The website, MCP and API tokens share what the keys allow. The cron gets at most 30 % of a Demo
 * key's day (people need the rest) and never makes a paid call, but may use up billed keys' free
 * usage. Token users who are not admins are also held to a number of real Google calls a day each
 * (TOKEN_DAILY_QUOTA's 4th number, default 60; the free ids calls don't count), kept in
 * `google_user_usage` per Pacific day; admins have no personal limit.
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

/** Under a Demo key's 100 a day */
const DEMO_DAILY = 90;
/** Google's free usage of a billing account, per SKU and month (searchText.ids has no limit). */
const FREE_MONTHLY: Record<string, number> = { enterprise: 1000, pro: 5000 };
const CRON_SHARE = 0.3;
const DEFAULT_USER_LIMIT = 60;
const SHORT_PAUSE_MS = 10 * 60_000;

/** null: no limit */
type Limit = number | null;

export type Method = "details" | "searchText";
const METHODS: Method[] = ["details", "searchText"];
const methodOf = (op: string) => op.split(".")[0] as Method;
const tierOf = (op: string) => op.split(".")[1];

/** The SKUs links.ts calls (method.tier) */
const SKUS = ["details.enterprise", "searchText.enterprise", "details.pro", "searchText.pro", "searchText.ids"];
/** The ones that answer with ratings */
const isRating = (op: string) => tierOf(op) === "enterprise";

interface DemoKey {
  type: "demo";
  /** Calls a day: all together, and / or per method */
  total: Limit;
  methods: Partial<Record<Method, number>>;
}
interface BilledKey {
  type: "billed";
  /** Calls a month per SKU */
  month: Record<string, Limit>;
}
export type GoogleKey = (DemoKey | BilledKey) & {
  /** Its place in the list of names: google_usage.key_idx */
  idx: number;
  secret: string;
};

/** One entry of GOOGLE_KEY_TYPES. */
function parseType(entry: string | undefined): DemoKey | BilledKey {
  const [type = "", ...limits] = (entry ?? "").trim().split(/\s+/);
  const ignored = (v: string) => console.warn("GOOGLE_KEY_TYPES: ignored", v);
  const num = (v: string) => (/^\d+$/.test(v) ? Number(v) : NaN);
  if (type.toLowerCase() === "demo") {
    const key: DemoKey = { type: "demo", total: null, methods: {} };
    for (const v of limits) {
      const [name, n] = v.includes("=") ? v.split("=") : ["", v];
      if (Number.isNaN(num(n))) ignored(v);
      else if (!name) key.total = num(n);
      else if (METHODS.includes(name as Method)) key.methods[name as Method] = num(n);
      else ignored(v);
    }
    // Google says 100 a day "per API", not whether the methods share it. If they do, it refuses
    // one of them earlier than this, and the other keys take over.
    if (key.total === null) key.methods = { details: DEMO_DAILY, searchText: DEMO_DAILY, ...key.methods };
    return key;
  }
  if (type && type.toLowerCase() !== "billed") ignored(type);
  const month: Record<string, Limit> = Object.fromEntries(SKUS.map((op) => [op, FREE_MONTHLY[tierOf(op)] ?? null]));
  // A single SKU's own number beats its tier's, in whatever order they are written
  for (const v of [...limits].sort((a, b) => Number(a.includes(".")) - Number(b.includes(".")))) {
    const [name, n] = v.split("=");
    const ops = SKUS.filter((op) => op === name || tierOf(op) === name);
    if (/^none$/i.test(v)) for (const op of SKUS) month[op] = null;
    else if (ops.length && /^none$/i.test(n)) for (const op of ops) month[op] = null;
    else if (ops.length && !Number.isNaN(num(n ?? ""))) for (const op of ops) month[op] = num(n);
    else ignored(v);
  }
  return { type: "billed", month };
}

const parsedKeys = new WeakMap<Env, GoogleKey[]>();

/** The keys that are set, with their limits. */
export function googleKeys(env: Env): GoogleKey[] {
  const known = parsedKeys.get(env);
  if (known) return known;
  const secrets: [number, string | undefined][] = [
    [0, env.GOOGLE_MAPS_API_KEY],
    [1, env.GOOGLE_MAPS_API_KEY_FALLBACK],
  ];
  for (const name of Object.keys(env)) {
    const n = Number(name.match(/^GOOGLE_MAPS_API_KEY_FALLBACK_(\d+)$/)?.[1]);
    if (n >= 2) secrets.push([n, (env as unknown as Record<string, string>)[name]]);
  }
  const types = (env.GOOGLE_KEY_TYPES ?? "").split(",");
  const keys = secrets
    .sort((a, b) => a[0] - b[0])
    .flatMap(([idx, s]): GoogleKey[] => (s?.trim() ? [{ idx, secret: s.trim(), ...parseType(types[idx]) }] : []));
  parsedKeys.set(env, keys);
  return keys;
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

/** A Demo key's daily limits that a call on this method counts against, with today's calls. */
function dayLimits(k: DemoKey & { idx: number }, st: State, method: Method) {
  const out: { limit: number; all: number; cron: number }[] = [];
  if (k.total !== null) out.push({ limit: k.total, all: callsOf(st, k.idx), cron: callsOf(st, k.idx, "cron") });
  if (k.methods[method] !== undefined) out.push({ limit: k.methods[method], ...st.today[k.idx][method] });
  return out;
}

function pauseOf(value: string | undefined, day: string): Pause {
  if (!value) return null;
  if (value === `day:${day}`) return "day";
  if (value.startsWith("until:") && Number(value.slice(6)) > Date.now()) return "short";
  return null;
}

async function loadState(env: Env, userId?: number): Promise<State> {
  // Counters are kept by key index, which may have gaps
  const nKeys = Math.max(-1, ...googleKeys(env).map((k) => k.idx)) + 1;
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
  /** GoogleKey.idx */
  key: number;
  /** method.tier */
  op: string;
  demo: boolean;
  /** How many more of these the key's limits allow (null: no limit) */
  left: Limit;
  /** Of those, how many are free usage of a billed key (Infinity for ids searches; 0 on a Demo key) */
  free: number;
}

/**
 * Which slot to try first. A Demo key's calls expire today, but count whatever they ask for: they
 * go to ratings first, while calls without ratings start with billed keys' free usage of their
 * own. Paid calls come last, the cheaper Place Details before Text Search. Within a group, the
 * one with most left, so all free usage gets used evenly; if even, Text Search, keeping Place
 * Details for lookups that have nothing but an id.
 */
export function bySlot(a: Slot, b: Slot): number {
  const group = (s: Slot) => (s.demo ? 1 : !s.free ? 3 : isRating(s.op) ? 2 : 0);
  const size = (s: Slot) => (s.demo ? s.left! : s.free);
  const details = (s: Slot) => Number(methodOf(s.op) === "details");
  const more = size(b) === size(a) ? 0 : size(b) - size(a);
  return group(a) - group(b) || more || (group(a) === 3 ? details(b) - details(a) : details(a) - details(b)) || a.key - b.key;
}

/** What each key can still take, as of when it was opened (one read of the counters). */
export class Gate {
  private keys: GoogleKey[];
  /** st null: the counters could not be read. Accounting must not take Google down with it. */
  constructor(
    env: Env,
    private st: State | null,
    private cron: boolean,
  ) {
    this.keys = googleKeys(env);
  }

  /** The key's slot for this call, or why it can't take it. */
  private look(k: GoogleKey, op: string): Slot | "day" | "short" | "month" {
    const { st } = this;
    const demo = k.type === "demo";
    const slot = { key: k.idx, op, demo };
    if (!st) return { ...slot, left: demo ? 1 : null, free: demo ? 0 : 1 };
    const method = methodOf(op);
    const paused = st.paused[k.idx] ?? st.pausedMethods[k.idx][method];
    if (paused) return paused;
    if (k.type === "demo") {
      const left = Math.min(...dayLimits(k, st, method).map((d) => Math.min(d.limit - d.all, this.cron ? Math.floor(d.limit * CRON_SHARE) - d.cron : Infinity)));
      return left > 0 ? { ...slot, left, free: 0 } : "day";
    }
    const used = st.monthByKey[k.idx].get(op) ?? 0;
    const cap = k.month[op] ?? Infinity;
    const free = Math.max(0, Math.min(cap, FREE_MONTHLY[tierOf(op)] ?? Infinity) - used);
    const left = this.cron ? free : cap - used;
    return left > 0 ? { ...slot, left: left === Infinity ? null : left, free } : "month";
  }

  /** The keys that may take one more of this call, in the order to try them. */
  slots(op: string): Slot[] {
    return this.keys.flatMap((k) => {
      const s = this.look(k, op);
      return typeof s === "string" ? [] : [s];
    }).sort(bySlot);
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
    const why = this.keys.flatMap((k) => ops.map((op) => this.look(k, op)));
    return new GoogleBudgetError(why.includes("short") ? MSG_GOOGLE_PAUSED : why.includes("day") ? MSG_GOOGLE_DAY : MSG_GOOGLE_MONTH);
  }
}

/** Reads the counters. Throws GoogleBudgetError (HTTP 429) when the token user is at their own limit. */
export async function openGate(env: Env): Promise<Gate> {
  const ctx = als.getStore();
  const token = ctx?.userId !== undefined && (ctx.src === "mcp" || ctx.src === "api");
  let st: State | null = null;
  try {
    st = await loadState(env, token ? ctx.userId : undefined);
  } catch (e) {
    // e.g. a local DB without the migration
    console.warn("google budget unavailable", e);
  }
  const limit = token ? userGoogleLimit(env, !!ctx.admin) : null;
  if (st && limit !== null && st.mine >= limit) throw new GoogleBudgetError(MSG_GOOGLE_USER.replace("{n}", String(limit)));
  return new Gate(env, st, currentSource() === "cron");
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
export async function googleUsageReport(env: Env) {
  const since = ptDay(new Date(Date.now() - 6 * 86_400_000));
  const keys = googleKeys(env);
  const [rows, st] = await Promise.all([
    env.DB.prepare("SELECT day, src, op, key_idx, calls, errors FROM google_usage WHERE day >= ?1 ORDER BY day DESC, calls DESC")
      .bind(since)
      .all<{ day: string; src: Source; op: string; key_idx: number; calls: number; errors: number }>(),
    loadState(env),
  ]);
  // The cron's share of the Demo keys' day, and what it used of it
  const demo = keys.filter((k) => k.type === "demo");
  const share = demo.reduce((a, k) => {
    const each = METHODS.reduce((n, m) => n + Math.floor((k.methods[m] ?? Infinity) * CRON_SHARE), 0);
    return a + Math.min(each, k.total === null ? Infinity : Math.floor(k.total * CRON_SHARE));
  }, 0);
  return {
    day: st.day,
    month: st.monthStart.slice(0, 7),
    keys: keys.map((k) => ({
      key: k.idx,
      type: k.type,
      today: callsOf(st, k.idx),
      paused: st.paused[k.idx],
      /** What it is held to: name = method or "" (all calls) per day, or a SKU per month; limit null: none */
      limits:
        k.type === "demo"
          ? [
              ...(k.total !== null ? [{ name: "", used: callsOf(st, k.idx), limit: k.total as Limit, paused: null as Pause }] : []),
              ...METHODS.filter((m) => k.methods[m] !== undefined || st.pausedMethods[k.idx][m]).map((m) => ({
                name: m as string,
                used: st.today[k.idx][m].all,
                limit: k.methods[m] ?? k.total,
                paused: st.pausedMethods[k.idx][m] ?? null,
              })),
            ]
          : SKUS.filter((op) => FREE_MONTHLY[tierOf(op)] !== undefined && k.month[op] !== 0).map((op) => ({
              name: op,
              used: st.monthByKey[k.idx].get(op) ?? 0,
              limit: k.month[op],
              paused: st.pausedMethods[k.idx][methodOf(op)] ?? null,
            })),
    })),
    /** The cron's calls on Demo keys today, and how many it may make (null: no Demo key) */
    cron: demo.length ? { used: demo.reduce((a, k) => a + callsOf(st, k.idx, "cron"), 0), limit: share } : null,
    today: { total: Object.values(st.bySrc).reduce((a, n) => a + n, 0), by_src: st.bySrc },
    rows: rows.results,
  };
}

/** How many more ratings the keys can still fetch today, from either Enterprise SKU (null: no limit). */
function siteLeft(env: Env, st: State): number | null {
  const gate = new Gate(env, st, false);
  const slots = SKUS.filter(isRating).flatMap((op) => gate.slots(op));
  if (slots.some((s) => s.left === null)) return null;
  return googleKeys(env).reduce((sum, k) => {
    const left = slots.filter((s) => s.key === k.idx).reduce((a, s) => a + s.left!, 0);
    const cap = k.type === "demo" && k.total !== null ? Math.max(0, k.total - callsOf(st, k.idx)) : Infinity;
    return sum + Math.min(left, cap);
  }, 0);
}

/** A token user's Google calls today (Pacific day) against their limit and what the site has left. */
export async function googleUsageFor(env: Env, userId: number, admin: boolean) {
  const st = await loadState(env, userId);
  const site = siteLeft(env, st);
  const limit = userGoogleLimit(env, admin);
  const mineLeft = limit === null ? null : Math.max(0, limit - st.mine);
  return {
    day: st.day,
    used: st.mine,
    /** null: no personal limit (admins) */
    limit,
    /** What this person can still use today: their own limit, and what the site has left (null: no limit) */
    left: site === null ? mineLeft : mineLeft === null ? site : Math.min(site, mineLeft),
  };
}
