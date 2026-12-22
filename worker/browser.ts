import type { Env } from "./env";
import { currentSource } from "./google";
import { HttpError } from "./util";

/*
 * Browser Run (the BROWSER binding), which loads the pages Tabelog refuses to plain fetches from
 * Cloudflare: ~1.5 s of browser time each, with JavaScript and sub-resources off.
 *
 * Workers Free allows 10 browser minutes a day and one quick action every 10 seconds, for the
 * whole account. Both are tracked in `settings`, so all isolates share them:
 *   browser_ms    "day:ms" used today; stops at BROWSER_DAILY_MINUTES (default 8), the cron at half
 *   browser_next  when the next call may start; a call books its turn before it is made
 *
 * When the next turn isn't free yet, token traffic (MCP, scripts) is refused with the seconds to
 * wait (BrowserBusy, HTTP 429): agents can retry, or send the page's data themselves (see
 * SuppliedTabelog in links.ts). People on the website and the cron wait their turn instead. When
 * the day's time is used up nobody is refused: the page is skipped (BrowserSkipped), and the cron
 * reads it later.
 */

/** Token traffic: come back in `retryAfter` seconds. Not to be swallowed as a failed lookup. */
export class BrowserBusy extends HttpError {
  constructor(seconds: number) {
    super(429, `食べログ 抓取太频繁了，${seconds} 秒后再试；也可以自己读店铺页面，把评分放在 tabelog 参数里一起传（不用等）`, seconds);
  }
}

/** Not loaded: today's browser time is used up ("spent"), or the queue is too long ("busy"). */
export class BrowserSkipped extends Error {
  constructor(public reason: "spent" | "busy") {
    super(`browser ${reason}`);
  }
}

const positive = (v: string | undefined, d: number) => (Number(v) > 0 ? Number(v) : d);
const dailyMs = (env: Env) => positive(env.BROWSER_DAILY_MINUTES, 8) * 60_000;
const gapMs = (env: Env) => positive(env.BROWSER_GAP_SECONDS, 10) * 1000 + 300;
/** How long to wait for a turn (ms) */
const PATIENCE = { mcp: 500, api: 500, web: 20_000, cron: 60_000 };

const utcDay = () => new Date().toISOString().slice(0, 10);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function readState(env: Env) {
  const { results } = await env.DB.prepare("SELECT key, value FROM settings WHERE key IN ('browser_ms', 'browser_next')").all<{ key: string; value: string }>();
  const get = (k: string) => results.find((r) => r.key === k)?.value ?? "";
  const [day, ms] = get("browser_ms").split(":");
  return { used: day === utcDay() ? Number(ms) || 0 : 0, next: Number(get("browser_next")) || 0 };
}

/** Browser time used today, for whoami and the settings page. */
export async function browserUsage(env: Env) {
  return { used_seconds: Math.round((await readState(env)).used / 1000), limit_seconds: dailyMs(env) / 1000 };
}

async function addUse(env: Env, ms: number) {
  await env.DB.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES ('browser_ms', ?1 || ':' || CAST(?2 AS INTEGER), unixepoch())
     ON CONFLICT (key) DO UPDATE SET updated_at = unixepoch(), value = CASE
       WHEN substr(value, 1, 10) = ?1 THEN ?1 || ':' || (CAST(substr(value, 12) AS INTEGER) + CAST(?2 AS INTEGER))
       ELSE ?1 || ':' || CAST(?2 AS INTEGER) END`,
  )
    .bind(utcDay(), Math.round(ms))
    .run();
}

/** Books the next turn and returns when it starts, or null when that is more than `patience` ms away. */
async function bookTurn(env: Env, patience: number): Promise<number | null> {
  const t = Date.now();
  const row = await env.DB.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES ('browser_next', CAST(?1 + ?2 AS INTEGER), unixepoch())
     ON CONFLICT (key) DO UPDATE SET updated_at = unixepoch(), value = CAST(MAX(CAST(value AS INTEGER), ?1) + ?2 AS INTEGER)
       WHERE CAST(value AS INTEGER) <= ?1 + ?3
     RETURNING value`,
  )
    .bind(t, gapMs(env), patience)
    .first<{ value: string }>();
  return row ? Number(row.value) - gapMs(env) : null;
}

/** Cloudflare refused a call: nobody tries again before `ms` from now. */
async function holdTurns(env: Env, ms: number) {
  await env.DB.prepare(
    "UPDATE settings SET value = CAST(MAX(CAST(value AS INTEGER), ?1) AS INTEGER), updated_at = unixepoch() WHERE key = 'browser_next'",
  )
    .bind(Date.now() + ms)
    .run();
}

/**
 * One quick action. Throws BrowserBusy / BrowserSkipped when it isn't its turn or the day's time is
 * used up; returns null when there is no binding or the call failed.
 */
export async function browserAction(env: Env, action: "content", options: BrowserRunContentOptions): Promise<Response | null> {
  if (!env.BROWSER) return null;
  const src = currentSource();
  const token = src === "mcp" || src === "api";
  const budget = src === "cron" ? dailyMs(env) / 2 : dailyMs(env);
  for (let attempt = 0; attempt < 2; attempt++) {
    const state = await readState(env);
    if (state.used >= budget) throw new BrowserSkipped("spent");
    const start = await bookTurn(env, PATIENCE[src]);
    if (start === null) {
      if (token) throw new BrowserBusy(Math.max(1, Math.ceil((state.next - Date.now()) / 1000)));
      throw new BrowserSkipped("busy");
    }
    if (start > Date.now()) await sleep(start - Date.now());
    const res = await env.BROWSER.quickAction(action, options);
    const used = Number(res.headers.get("x-browser-ms-used"));
    if (used > 0) await addUse(env, used);
    if (res.ok) return res;
    const text = (await res.text()).slice(0, 300);
    console.warn("browser", res.status, text);
    if (res.status !== 429) return null;
    if (/time limit exceeded/i.test(text)) {
      // The account's 10 minutes are gone (another Worker may have used some)
      await addUse(env, dailyMs(env));
      throw new BrowserSkipped("spent");
    }
    const wait = Math.min(positive(res.headers.get("retry-after") ?? undefined, gapMs(env) / 1000), 60);
    await holdTurns(env, wait * 1000);
    if (token) throw new BrowserBusy(Math.ceil(wait));
  }
  throw new BrowserSkipped("busy");
}
