import type { Context } from "hono";
import type { AppEnv, Env } from "./env";
import { decide, loadAccessRow } from "./access";
import { checkGroup, esc, groupId, tg, webhookSecret } from "./telegram";
import { previewCommand, siteOrigin } from "./feed";

/** Site admins (the owner in ADMIN_TELEGRAM_IDS, and whoever they made admin) */
async function isReviewer(env: Env, userId: number) {
  const admins = (env.ADMIN_TELEGRAM_IDS ?? "").split(/[,\s]+/).filter(Boolean);
  if (admins.includes(String(userId))) return true;
  const row = await env.DB.prepare("SELECT is_admin FROM users WHERE id = ?1").bind(userId).first<{ is_admin: number }>();
  return row?.is_admin === 1;
}

/** Telegram → us: approve/reject buttons, and helpers to discover the group's chat id. */
export async function telegramWebhook(c: Context<AppEnv>) {
  if (!c.env.TELEGRAM_BOT_TOKEN) return c.notFound();
  if (c.req.header("x-telegram-bot-api-secret-token") !== (await webhookSecret(c.env))) return c.text("forbidden", 403);
  const update = await c.req.json<any>();
  const origin = new URL(c.req.url).origin;

  try {
    const cq = update.callback_query;
    if (cq?.data && /^(ap|rj):\d+$/.test(cq.data)) {
      const [kind, id] = cq.data.split(":");
      const answer = (text: string, show_alert = false) =>
        tg(c.env, "answerCallbackQuery", { callback_query_id: cq.id, text, show_alert }).catch(() => {});
      if (!(await isReviewer(c.env, cq.from.id))) {
        await answer("只有管理员可以审批", true);
        return c.json({ ok: true });
      }
      const target = await loadAccessRow(c.env, Number(id));
      if (!target) {
        await answer("找不到这个用户");
        return c.json({ ok: true });
      }
      if (target.approval !== "pending") {
        await answer(target.approval === "approved" ? "已经通过了" : "已经处理过了");
        return c.json({ ok: true });
      }
      const name = [cq.from.first_name, cq.from.last_name].filter(Boolean).join(" ") || `${cq.from.id}`;
      await decide(c.env, origin, target.id, kind === "ap" ? "approve" : "reject", { id: cq.from.id, name });
      await answer(kind === "ap" ? "已通过 ✅" : "已拒绝");
      return c.json({ ok: true });
    }

    const msg = update.message;
    if (msg?.text && /^\/chatid(@\w+)?(\s|$)/.test(msg.text)) {
      await tg(c.env, "sendMessage", {
        chat_id: msg.chat.id,
        text: `这个聊天的 chat id 是 <code>${msg.chat.id}</code>`,
        parse_mode: "HTML",
        reply_parameters: { message_id: msg.message_id },
      });
      return c.json({ ok: true });
    }

    // /preview [place link]: admins see what a feed message looks like, in this chat
    const preview = msg?.text?.match(/^\/preview(?:@\w+)?(?:\s+(.*))?$/s);
    if (preview && msg.from) {
      const reply = (text: string) =>
        tg(c.env, "sendMessage", { chat_id: msg.chat.id, text, reply_parameters: { message_id: msg.message_id } });
      if (!(await isReviewer(c.env, msg.from.id))) await reply("只有管理员可以用 /preview");
      else {
        const err = await previewCommand(c.env, siteOrigin(c.env, origin)!, msg.chat.id, (preview[1] ?? "").trim());
        if (err) await reply(err);
      }
      return c.json({ ok: true });
    }

    // The bot was just added to a group: tell admins the id to put in TELEGRAM_GROUP_ID
    const mcm = update.my_chat_member;
    if (
      mcm &&
      (mcm.chat.type === "group" || mcm.chat.type === "supergroup") &&
      ["member", "administrator"].includes(mcm.new_chat_member?.status) &&
      !["member", "administrator"].includes(mcm.old_chat_member?.status) &&
      String(mcm.chat.id) !== groupId(c.env)
    ) {
      await tg(c.env, "sendMessage", {
        chat_id: mcm.chat.id,
        text: `👋 Go飯 bot 已加入「${esc(mcm.chat.title ?? "")}」\n本群 chat id：<code>${mcm.chat.id}</code>\n把它填到 TELEGRAM_GROUP_ID，群成员就能自动登录。`,
        parse_mode: "HTML",
      });
    }
  } catch (e) {
    console.error("webhook error", e);
  }
  return c.json({ ok: true });
}
