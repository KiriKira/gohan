import type { Env } from "./env";

/*
 * D1's free allowance (5M rows read, 100k written a day) belongs to the whole Cloudflare account:
 * past it every database of the account answers with errors until 00:00 UTC. So this app counts
 * the rows its own queries use (every result says how many) in `d1_usage`, and once it has used
 * its share (D1_DAILY_LIMIT, default 60 % of the free allowance) token traffic is refused for the
 * rest of the day (limits.ts). The website keeps working.
 *
 * Counted per isolate and saved in small lumps, so the total runs slightly behind.
 */

const DEFAULT_LIMIT = { read: 3_000_000, written: 60_000 };
/** Save once this many rows are waiting (each save is itself one row written) */
const LUMP = { read: 200, written: 40 };

export interface D1Rows {
  read: number;
  written: number;
}

/** D1_DAILY_LIMIT: "read,written" rows a UTC day; empty = default; "none" = no limit. */
export function d1Limit(env: Env): D1Rows | null {
  const v = (env.D1_DAILY_LIMIT ?? "").trim();
  if (/^none$/i.test(v)) return null;
  const [read, written] = v.split(",").map((x) => (/^\s*\d+\s*$/.test(x) ? Number(x) : 0));
  return { read: read || DEFAULT_LIMIT.read, written: written || DEFAULT_LIMIT.written };
}

export const utcDay = () => new Date().toISOString().slice(0, 10);

const waiting: D1Rows = { read: 0, written: 0 };

function count(r: { meta?: { rows_read?: number; rows_written?: number } }) {
  waiting.read += r.meta?.rows_read ?? 0;
  waiting.written += r.meta?.rows_written ?? 0;
}

/** A statement that counts its rows. first() goes through all(): only that says how many it read. */
class Statement {
  constructor(readonly inner: D1PreparedStatement) {}
  bind(...values: unknown[]) {
    return new Statement(this.inner.bind(...values));
  }
  async all() {
    const r = await this.inner.all();
    count(r);
    return r;
  }
  async run() {
    const r = await this.inner.run();
    count(r);
    return r;
  }
  async first(col?: string) {
    const row = ((await this.all()).results[0] ?? null) as Record<string, unknown> | null;
    return col && row ? row[col] : row;
  }
}

const countingEnvs = new WeakMap<Env, Env>();

/** The same bindings, with a DB that counts the rows it uses. */
export function countingEnv(env: Env): Env {
  let out = countingEnvs.get(env);
  if (!out) {
    const db = env.DB;
    const DB = {
      prepare: (sql: string) => new Statement(db.prepare(sql)),
      async batch(list: Statement[]) {
        const res = await db.batch(list.map((s) => s.inner));
        res.forEach(count);
        return res;
      },
    } as unknown as D1Database;
    out = { ...env, DB };
    countingEnvs.set(env, out);
  }
  return out;
}

/** Saves what has been counted, if it is worth a write. Call after each request (waitUntil). */
export async function saveD1Usage(env: Env) {
  if (waiting.read < LUMP.read && waiting.written < LUMP.written) return;
  const { read, written } = waiting;
  waiting.read = waiting.written = 0;
  try {
    await env.DB.prepare(
      `INSERT INTO d1_usage (day, read, written) VALUES (?1, ?2, ?3)
       ON CONFLICT (day) DO UPDATE SET read = read + excluded.read, written = written + excluded.written`,
    )
      .bind(utcDay(), read, written)
      .run();
  } catch (e) {
    waiting.read += read;
    waiting.written += written;
    console.warn("d1 usage not saved", String(e));
  }
}

export const d1UsageStmt = (env: Env) => env.DB.prepare("SELECT read, written FROM d1_usage WHERE day = ?1").bind(utcDay());

/** Has the app used up its share of the day? */
export function d1Spent(env: Env, used: D1Rows | null | undefined): boolean {
  const limit = d1Limit(env);
  return !!limit && !!used && (used.read >= limit.read || used.written >= limit.written);
}
