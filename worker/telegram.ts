import type { Env } from "./env";
import { sha256 } from "./util";

/* Thin Telegram Bot API client + helpers for the approval flow. */

export function botConfigured(env: Env) {
  return !!env.TELEGRAM_BOT_TOKEN;
}

export function groupId(env: Env): string | null {
  return env.TELEGRAM_GROUP_ID?.trim() || null;
}

/** Where approval requests are posted: explicit chat, else the group itself. */
export function notifyChatId(env: Env): string | null {
  return env.TELEGRAM_NOTIFY_CHAT_ID?.trim() || groupId(env);
}

export class TgError extends Error {
  constructor(public code: number, public description: string) {
    super(`Telegram ${code}: ${description}`);
  }
}

export async function tg<T = any>(env: Env, method: string, params: Record<string, unknown> = {}): Promise<T> {
  if (!env.TELEGRAM_BOT_TOKEN) throw new TgError(0, "TELEGRAM_BOT_TOKEN not configured");
  const base = env.TELEGRAM_API_BASE || "https://api.telegram.org";
  const res = await fetch(`${base}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; error_code?: number; description?: string };
  if (!data.ok) throw new TgError(data.error_code ?? res.status, data.description ?? "unknown error");
  return data.result as T;
}

export interface GroupStatus {
  inGroup: boolean;
  admin: boolean;
}

/**
 * Membership of `userId` in the configured group. Returns null when it can't be determined
 * (not configured, network error, bot not in the group…) so callers keep the last known state.
 */
export async function checkGroup(env: Env, userId: number): Promise<GroupStatus | null> {
  const chat = groupId(env);
  if (!chat || !botConfigured(env)) return null;
  try {
    const m = await tg<{ status: string; is_member?: boolean }>(env, "getChatMember", { chat_id: chat, user_id: userId });
    const inGroup =
      m.status === "creator" || m.status === "administrator" || m.status === "member" || (m.status === "restricted" && !!m.is_member);
    return { inGroup, admin: m.status === "creator" || m.status === "administrator" };
  } catch (e) {
    // "user not found" / "PARTICIPANT_ID_INVALID": definitely not a member
    if (e instanceof TgError && e.code === 400 && /user not found|participant_id_invalid|member not found/i.test(e.description)) {
      return { inGroup: false, admin: false };
    }
    console.warn("getChatMember failed", e);
    return null;
  }
}

export async function webhookSecret(env: Env) {
  return (await sha256(`gohan-webhook:${env.TELEGRAM_BOT_TOKEN}`)).slice(0, 48);
}

let webhookFor = "";
/** Points the bot's webhook at this deployment (idempotent; cheap enough to call on login). */
export async function ensureWebhook(env: Env, origin: string) {
  if (!botConfigured(env) || !origin.startsWith("https://")) return;
  const url = `${origin}/telegram/webhook`;
  if (webhookFor === url) return;
  try {
    await tg(env, "setWebhook", {
      url,
      secret_token: await webhookSecret(env),
      allowed_updates: ["message", "callback_query", "my_chat_member"],
    });
    webhookFor = url;
  } catch (e) {
    console.warn("setWebhook failed", e);
  }
}

export function esc(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function mention(u: { id: number; name: string; username: string | null }) {
  return `<a href="tg://user?id=${u.id}">${esc(u.name)}</a>${u.username ? ` (@${esc(u.username)})` : ""}`;
}
