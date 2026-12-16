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
 * GOOGLE_DAILY_BUDGET is per key (default 90, under the Demo key's 100). With a fallback key the
 * site may use budget × 2 a day; set it to half if both keys share one Google Cloud project.
 * Shares of the day's total: the cron at most 30 %, MCP + API tokens together at most 50 %; the
 * website can use what is left, so people adding places keep working.
 *
 * The entry point comes from an AsyncLocalStorage set for each request / cron run (index.ts).
 */

export type Source = "web" | "mcp" | "api" | "cron";

interface CallCtx {
  src: Source;
  /** Places API calls made so far in this request / cron run */
  googleCalls: number;
  /** Lookups already charged to the caller's token quota in this request (see settleLookups) */
  lookupsCharged: number;
}

const als = new AsyncLocalStorage<CallCtx>();

export function withSource<R>(src: Source, fn: () => R): R {
  return als.run({ src, googleCalls: 0, lookupsCharged: 0 }, fn);
}

export const callCtx = () => als.getStore();
export const currentSource = (): Source => als.getStore()?.src ?? "web";

export function setSource(src: Source) {
  const ctx = als.getStore();
  if (ctx) ctx.src = src;
}

export const DEFAULT_BUDGET = 90;
const CRON_SHARE = 0.3;
const AGENT_SHARE = 0.5;
const SHORT_PAUSE_MS = 10 * 60_000;

export function budgetPerKey(env: Env): number {
  const n = Number(env.GOOGLE_DAILY_BUDGET);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_BUDGET;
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
export const MSG_GOOGLE_AGENT = "今天留给 MCP / API 的 Google 查询额度用完了（网页上还能用），北京时间约 16:00 / 日本时间约 17:00 重置";
const MSG_GOOGLE_CRON = "cron: Google share for today used up";

type Pause = "day" | "short" | null;

interface State {
  day: string;
  byKey: number[];
  bySrc: Partial<Record<Source, number>>;
  total: number;
  paused: Pause[];
}

function pauseOf(value: string | undefined, day: string): Pause {
  if (!value) return null;
  if (value === `day:${day}`) return "day";
  if (value.startsWith("until:") && Number(value.slice(6)) > Date.now()) return "short";
  return null;
}

async function loadState(env: Env, nKeys: number): Promise<State> {
  const day = ptDay();
  const [usage, pauses] = await env.DB.batch<any>([
    env.DB.prepare("SELECT key_idx, src, SUM(calls) AS n FROM google_usage WHERE day = ?1 GROUP BY key_idx, src").bind(day),
    env.DB.prepare("SELECT key, value FROM settings WHERE key LIKE 'google_pause_%'"),
  ]);
  const st: State = { day, byKey: Array(nKeys).fill(0), bySrc: {}, total: 0, paused: Array(nKeys).fill(null) };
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
  let st: State;
  try {
    st = await loadState(env, nKeys);
  } catch (e) {
    // Accounting must not take Google down with it (e.g. a local DB without the migration)
    console.warn("google budget unavailable", e);
    return [...Array(nKeys).keys()];
  }
  const per = budgetPerKey(env);
  const cap = per * nKeys;
  const src = currentSource();
  if (st.total >= cap) throw new GoogleBudgetError(MSG_GOOGLE_DAY);
  if (src === "cron" && (st.bySrc.cron ?? 0) >= Math.floor(cap * CRON_SHARE)) throw new GoogleBudgetError(MSG_GOOGLE_CRON);
  if ((src === "mcp" || src === "api") && (st.bySrc.mcp ?? 0) + (st.bySrc.api ?? 0) >= Math.floor(cap * AGENT_SHARE)) {
    throw new GoogleBudgetError(MSG_GOOGLE_AGENT);
  }
  const usable = [...Array(nKeys).keys()].filter((i) => !st.paused[i] && st.byKey[i] < per);
  if (!usable.length) throw new GoogleBudgetError(st.paused.includes("short") ? MSG_GOOGLE_PAUSED : MSG_GOOGLE_DAY);
  return usable;
}

/** One Places API call made: count it (per request and in D1) and log it. */
export async function recordCall(env: Env, op: string, keyIdx: number, status: number, ms: number) {
  const ctx = als.getStore();
  if (ctx) ctx.googleCalls++;
  const src = ctx?.src ?? "web";
  console.log({ message: "places call", src, op, key: keyIdx, status, ms });
  try {
    await env.DB.prepare(
      `INSERT INTO google_usage (day, src, op, key_idx, calls, errors) VALUES (?1, ?2, ?3, ?4, 1, ?5)
       ON CONFLICT (day, src, op, key_idx) DO UPDATE SET calls = calls + 1, errors = errors + excluded.errors`,
    )
      .bind(ptDay(), src, op, keyIdx, status >= 400 ? 1 : 0)
      .run();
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
  const per = budgetPerKey(env);
  const cap = per * nKeys;
  return {
    day: st.day,
    keys: nKeys,
    budget_per_key: per,
    capacity: cap,
    shares: { cron: Math.floor(cap * CRON_SHARE), agents: Math.floor(cap * AGENT_SHARE) },
    today: { total: st.total, by_key: st.byKey, by_src: st.bySrc, paused: st.paused },
    rows: rows.results,
  };
}
