import type { Access, Env, User } from "./env";
import { checkGroup, ensureWebhook, esc, groupId, mention, notifyChatId, tg } from "./telegram";
import { HttpError, now } from "./util";

/*
 * Who may post:
 *   1. ALLOWED_TELEGRAM_IDS (manual whitelist)
 *   2. members of TELEGRAM_GROUP_ID (checked with the bot, re-checked every few hours)
 *   3. users an admin approved
 * Everyone else becomes a pending request that admins approve in Telegram or on the web.
 *
 * Admins: ADMIN_TELEGRAM_IDS (the owner: always an admin, and the only one who can make others
 * admins, over MCP) plus whoever the owner made one (users.is_admin).
 * With neither a group nor a whitelist configured the site is open to any Telegram user.
 */


export interface UserAccessRow extends User {
  in_group: number;
  is_group_admin: number;
  is_admin: number;
  group_checked_at: number | null;
  approval: string | null;
  approval_note: string | null;
  requested_at: number | null;
  request_chat_id: number | null;
  request_msg_id: number | null;
}

export const USER_COLUMNS =
  "u.id, u.name, u.username, u.avatar_url, u.in_group, u.is_group_admin, u.is_admin, u.group_checked_at, u.approval, u.approval_note, u.requested_at, u.request_chat_id, u.request_msg_id";

const RECHECK_AFTER = 6 * 3600;

function idList(s: string | undefined) {
  return (s ?? "")
    .split(/[,\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

export function isOpenMode(env: Env) {
  return !groupId(env) && idList(env.ALLOWED_TELEGRAM_IDS).length === 0;
}

/** Computes access, refreshing group membership from Telegram when stale (or `force`). */
export async function evaluateAccess(env: Env, row: UserAccessRow, opts: { force?: boolean } = {}): Promise<Access> {
  const envAdmin = idList(env.ADMIN_TELEGRAM_IDS).includes(String(row.id));
  // Outsiders are re-checked often so joining the group lets them in within minutes
  const maxAge = row.in_group === 1 || row.approval === "approved" ? RECHECK_AFTER : 120;
  if (groupId(env) && (opts.force || !row.group_checked_at || now() - row.group_checked_at > maxAge)) {
    const g = await checkGroup(env, row.id);
    if (g) {
      row.in_group = g.inGroup ? 1 : 0;
      row.is_group_admin = g.admin ? 1 : 0;
      row.group_checked_at = now();
      await env.DB.prepare("UPDATE users SET in_group = ?1, is_group_admin = ?2, group_checked_at = ?3 WHERE id = ?4")
        .bind(row.in_group, row.is_group_admin, row.group_checked_at, row.id)
        .run();
    }
  }
  const admin = envAdmin || row.is_admin === 1;
  const owner = envAdmin;
  if (isOpenMode(env)) return { status: "ok", via: "open", admin, owner };
  if (idList(env.ALLOWED_TELEGRAM_IDS).includes(String(row.id))) return { status: "ok", via: "whitelist", admin, owner };
  if (groupId(env) && row.in_group === 1) return { status: "ok", via: "group", admin, owner };
  if (row.approval === "approved") return { status: "ok", via: "approved", admin, owner };
  if (row.approval === "rejected") return { status: "rejected", via: null, admin, owner };
  return { status: "pending", via: null, admin, owner };
}

export async function loadAccessRow(env: Env, userId: number) {
  return env.DB.prepare(`SELECT ${USER_COLUMNS} FROM users u WHERE u.id = ?1`).bind(userId).first<UserAccessRow>();
}

function requestText(user: UserAccessRow, origin: string) {
  const note = user.approval_note ? `\n\n💬 ${esc(user.approval_note)}` : "";
  return `🍚 <b>Go飯 加入申请</b>\n\n${mention(user)} 不在群里，申请使用 <a href="${origin}">Go飯</a>。${note}`;
}

/** Records a pending request (once) and posts it with approve/reject buttons. */
export async function submitRequest(env: Env, origin: string, userId: number, note?: string) {
  const row = await loadAccessRow(env, userId);
  if (!row) throw new HttpError(404, "用户不存在");
  if (row.approval === "approved" || row.approval === "rejected") return;
  const first = row.approval !== "pending";
  if (!first && note === undefined) return;
  if (!first && row.requested_at && now() - row.requested_at < 600 && row.approval_note === (note ?? null)) return;
  row.approval_note = note?.trim().slice(0, 300) || row.approval_note;
  await env.DB.prepare("UPDATE users SET approval = 'pending', approval_note = ?1, requested_at = ?2 WHERE id = ?3")
    .bind(row.approval_note, now(), userId)
    .run();

  const chat = notifyChatId(env);
  if (!chat || !env.TELEGRAM_BOT_TOKEN) return;
  await ensureWebhook(env, origin);
  const markup = {
    inline_keyboard: [
      [
        { text: "✅ 通过", callback_data: `ap:${userId}` },
        { text: "❌ 拒绝", callback_data: `rj:${userId}` },
      ],
    ],
  };
  try {
    if (!first && row.request_chat_id && row.request_msg_id) {
      // Note updated: edit the existing message instead of spamming the group
      await tg(env, "editMessageText", {
        chat_id: row.request_chat_id,
        message_id: row.request_msg_id,
        text: requestText(row, origin),
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        reply_markup: markup,
      });
      return;
    }
    const msg = await tg<{ message_id: number; chat: { id: number } }>(env, "sendMessage", {
      chat_id: chat,
      text: requestText(row, origin),
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      reply_markup: markup,
    });
    await env.DB.prepare("UPDATE users SET request_chat_id = ?1, request_msg_id = ?2 WHERE id = ?3")
      .bind(msg.chat.id, msg.message_id, userId)
      .run();
  } catch (e) {
    console.warn("approval notification failed", e);
  }
}

export type Decision = "approve" | "reject" | "revoke";

/** Applies an admin decision, updates the group message and tells the applicant (if the bot can DM them). */
export async function decide(
  env: Env,
  origin: string,
  targetId: number,
  decision: Decision,
  reviewer: { id: number; name: string },
) {
  const row = await loadAccessRow(env, targetId);
  if (!row) throw new HttpError(404, "用户不存在");
  const approval = decision === "approve" ? "approved" : decision === "reject" ? "rejected" : null;
  await env.DB.prepare("UPDATE users SET approval = ?1, reviewed_by = ?2, reviewed_at = ?3 WHERE id = ?4")
    .bind(approval, reviewer.id, now(), targetId)
    .run();
  if (decision === "revoke" || !env.TELEGRAM_BOT_TOKEN) return;

  const verdict = decision === "approve" ? `✅ 已由 ${esc(reviewer.name)} 通过` : `❌ 已由 ${esc(reviewer.name)} 拒绝`;
  if (row.request_chat_id && row.request_msg_id) {
    await tg(env, "editMessageText", {
      chat_id: row.request_chat_id,
      message_id: row.request_msg_id,
      text: `${requestText(row, origin)}\n\n${verdict}`,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    }).catch((e) => console.warn("edit request message failed", e));
  }
  // Only works if the user has talked to the bot before; ignore failures
  await tg(env, "sendMessage", {
    chat_id: targetId,
    text: decision === "approve" ? `🎉 你的 Go飯 申请已通过，去记录吃过的店吧：${origin}` : "你的 Go飯 申请没有通过。",
  }).catch(() => {});
}

/** Users that can be reviewed in the web UI. */
export async function listMembers(env: Env) {
  const { results } = await env.DB.prepare(
    `SELECT u.id, u.name, u.username, u.avatar_url, u.in_group, u.approval, u.approval_note, u.requested_at, u.reviewed_at,
            r.name AS reviewer_name
     FROM users u LEFT JOIN users r ON r.id = u.reviewed_by
     WHERE u.approval IS NOT NULL
     ORDER BY CASE u.approval WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, COALESCE(u.reviewed_at, u.requested_at) DESC`,
  ).all();
  const allow = idList(env.ALLOWED_TELEGRAM_IDS);
  return results.map((r: any) => ({
    ...r,
    in_group: groupId(env) ? r.in_group === 1 : false,
    whitelisted: allow.includes(String(r.id)),
  }));
}
