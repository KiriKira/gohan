export function newId(len = 12): string {
  const alphabet = "0123456789abcdefghijkmnopqrstuvwxyz";
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  let out = "";
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

export function randomToken(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export function b64url(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return b64url(digest);
}

export function now(): number {
  return Math.floor(Date.now() / 1000);
}

export class HttpError extends Error {
  /** retryAfter: seconds, for 429 */
  constructor(public status: number, message: string, public retryAfter?: number) {
    super(message);
  }
}

export const VERDICTS = ["must", "ok", "filler", "bad"] as const;
export type Verdict = (typeof VERDICTS)[number];
export const VERDICT_LABEL: Record<Verdict, string> = {
  must: "必吃",
  ok: "可吃",
  filler: "果腹",
  bad: "拉完了",
};
/** Label with its emoji, for link previews and Telegram */
export const VERDICT_BADGE: Record<Verdict, string> = { must: "🔥 必吃", ok: "👌 可吃", filler: "🍙 果腹", bad: "💩 拉完了" };

/** Accepts both the English keys and the Chinese labels. */
export function parseVerdict(v: unknown): Verdict | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if ((VERDICTS as readonly string[]).includes(s)) return s as Verdict;
  for (const k of VERDICTS) if (VERDICT_LABEL[k] === s) return k;
  return null;
}
