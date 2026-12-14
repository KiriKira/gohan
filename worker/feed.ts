import type { Env } from "./env";
import { botConfigured, tg } from "./telegram";
import { COMPATIBLE } from "./alt";
import { placeFacts, verdictTally } from "./og";
import { VERDICT_BADGE, b64url, now, type Verdict } from "./util";

/*
 * Telegram feed: new reviews are posted to a chat (TELEGRAM_FEED_CHAT_ID), each message linking
 * both to the site and to a Telegraph copy of the place. Telegram only offers Instant View for
 * domains it has a template for, and telegra.ph is one of them: the message's link preview shows
 * the Telegraph page (with its INSTANT VIEW button) while the text links to Go飯 itself.
 *
 * Each place gets one Telegraph page (places.telegraph_path), created the first time one of its
 * reviews is announced and edited whenever the place or its reviews change, so old messages
 * always open the current version.
 *
 * Telegraph pages are public to anyone who has the link, whatever the site's view mode: friends'
 * reviews and photos are on them. Photos are served through signed URLs (/pub/photos/<sig>/<key>)
 * that work without logging in; the signature is derived from the bot token.
 */

const SITE = "Go飯";
const TELEGRAPH = "https://api.telegra.ph";
/** Telegraph rejects content over 64 KB */
const MAX_CONTENT = 60_000;
/** Reviews posted more than this long ago are never announced by the cron */
const OUTBOX_WINDOW = 14 * 86400;

export function feedChatId(env: Env): string | null {
  return env.TELEGRAM_FEED_CHAT_ID?.trim() || null;
}

/** The site's public origin: SITE_URL, else the origin of the current request. */
export function siteOrigin(env: Env, fallback?: string): string | null {
  return (env.SITE_URL?.trim() || fallback || "").replace(/\/+$/, "") || null;
}

// ---------- signed public photo links ----------

let signingKey: { token: string; key: Promise<CryptoKey> } | null = null;
function photoKey(env: Env) {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN not configured");
  if (signingKey?.token !== token) {
    signingKey = {
      token,
      key: crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(`gohan-public-photo:${token}`),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      ),
    };
  }
  return signingKey.key;
}

async function photoSig(env: Env, key: string) {
  const mac = await crypto.subtle.sign("HMAC", await photoKey(env), new TextEncoder().encode(key));
  return b64url(mac).slice(0, 22);
}

export async function verifyPhotoSig(env: Env, sig: string, key: string) {
  if (!env.TELEGRAM_BOT_TOKEN || sig.length !== 22) return false;
  const want = await photoSig(env, key);
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

async function publicPhotoUrl(env: Env, origin: string, key: string) {
  return `${origin}/pub/photos/${await photoSig(env, key)}/${key.split("/").map(encodeURIComponent).join("/")}`;
}

// ---------- Telegraph ----------

type TNode = string | { tag: string; attrs?: Record<string, string>; children?: TNode[] };

async function telegraph<T>(method: string, params: Record<string, unknown>): Promise<T> {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) body.set(k, typeof v === "string" ? v : JSON.stringify(v));
  const res = await fetch(`${TELEGRAPH}/${method}`, { method: "POST", body });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; error?: string };
  if (!data.ok) throw new Error(`Telegraph ${method}: ${data.error ?? res.status}`);
  return data.result as T;
}

async function telegraphToken(env: Env, origin: string): Promise<string> {
  const read = () => env.DB.prepare("SELECT value FROM settings WHERE key = 'telegraph_token'").first<{ value: string }>();
  const row = await read();
  if (row) return row.value;
  const acc = await telegraph<{ access_token: string }>("createAccount", {
    short_name: "Gohan",
    author_name: SITE,
    author_url: origin,
  });
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('telegraph_token', ?1) ON CONFLICT(key) DO NOTHING")
    .bind(acc.access_token)
    .run();
  return (await read())!.value;
}

const day = (s: number) => new Date(s * 1000).toISOString().slice(0, 10);
const link = (href: string, text: string): TNode => ({ tag: "a", attrs: { href }, children: [text] });
const figure = (src: string): TNode => ({ tag: "figure", children: [{ tag: "img", attrs: { src } }] });
const joinNodes = (parts: TNode[], sep: string): TNode[] => parts.flatMap((p, i) => (i ? [sep, p] : [p]));

function textWithBreaks(s: string): TNode[] {
  return s.split("\n").flatMap((line, i): TNode[] => [...(i ? [{ tag: "br" }] : []), ...(line ? [line] : [])]);
}

/** The place as Telegraph nodes: cover, facts, links, then every review with its photos. */
async function pageContent(env: Env, origin: string, placeId: string) {
  const place = await env.DB.prepare(
    `SELECT id, name, genre, area, prefecture, address, google_rating, google_count, tabelog_rating, tabelog_count,
            tabelog_image, tabelog_url, google_url, telegraph_path
     FROM places WHERE id = ?1`,
  )
    .bind(placeId)
    .first<Record<string, any>>();
  if (!place) return null;
  const [{ results: reviews }, { results: photos }] = (await env.DB.batch([
    env.DB.prepare(
      `SELECT r.id, r.user_id, r.verdict, r.body, r.created_at, u.name AS user_name
       FROM reviews r JOIN users u ON u.id = r.user_id WHERE r.place_id = ?1 ORDER BY r.created_at DESC LIMIT 50`,
    ).bind(placeId),
    env.DB.prepare(
      `SELECT ph.review_id, ph.r2_key, ph.alt_key FROM photos ph JOIN reviews r ON r.id = ph.review_id
       WHERE r.place_id = ?1 ORDER BY r.created_at DESC, ph.position LIMIT 100`,
    ).bind(placeId),
  ])) as [D1Result<any>, D1Result<any>];

  const pageUrl = `${origin}/p/${place.id}`;
  // Telegram can't show AVIF: those go through their WebP copy, or become a link until it exists
  const byReview = new Map<string, (string | null)[]>();
  for (const p of photos) {
    const key = COMPATIBLE.test(p.r2_key) ? p.r2_key : p.alt_key || null;
    byReview.set(p.review_id, [...(byReview.get(p.review_id) ?? []), key ? await publicPhotoUrl(env, origin, key) : null]);
  }

  const cover = place.tabelog_image || [...byReview.values()].flat().find(Boolean) || null;
  const summary = [verdictTally(reviews), placeFacts(place)].filter(Boolean).join(" ｜ ");
  const links = [
    link(pageUrl, `在 ${SITE} 打开`),
    place.tabelog_url ? link(place.tabelog_url, "食べログ") : null,
    place.google_url ? link(place.google_url, "Google Maps") : null,
  ].filter((x): x is TNode => !!x);

  const head: TNode[] = [
    ...(cover ? [figure(cover)] : []),
    ...(summary ? [{ tag: "p", children: [summary] }] : []),
    ...(place.address ? [{ tag: "p", children: [`📍 ${place.address}`] }] : []),
    { tag: "p", children: joinNodes(links, " · ") },
  ];
  const items = reviews.map((r): TNode[] => {
    const all = byReview.get(r.id) ?? [];
    const shown = all.filter((src): src is string => !!src);
    const hidden = all.length - shown.length;
    const title = [r.verdict ? VERDICT_BADGE[r.verdict as Verdict] : "💬", r.user_name, day(r.created_at)].join(" · ");
    return [
      { tag: "h4", children: [title] },
      ...(r.body?.trim() ? [{ tag: "p", children: textWithBreaks(r.body.trim()) }] : []),
      ...shown.map(figure),
      ...(hidden ? [{ tag: "p", children: [link(pageUrl, `📷 ${shown.length ? "还有 " : ""}${hidden} 张照片，在 ${SITE} 上看`)] }] : []),
    ];
  });

  // Newest first, as many reviews as fit
  const content: TNode[] = [...head];
  if (items.length) content.push({ tag: "h3", children: [`点评（${reviews.length}）`] });
  let size = JSON.stringify(content).length;
  let left = items.length;
  for (const nodes of items) {
    const n = JSON.stringify(nodes).length + 1;
    if (size + n > MAX_CONTENT - 500) break;
    content.push(...nodes);
    size += n;
    left--;
  }
  if (left) content.push({ tag: "p", children: [link(pageUrl, `还有 ${left} 条点评，在 ${SITE} 上看`)] });
  return { place, pageUrl, content };
}

/** Creates or updates the place's Telegraph page; returns its URL. */
async function syncPage(env: Env, origin: string, placeId: string): Promise<string | null> {
  const data = await pageContent(env, origin, placeId);
  if (!data) return null;
  const { place, pageUrl, content } = data;
  const params = {
    access_token: await telegraphToken(env, origin),
    title: [...place.name].slice(0, 256).join(""),
    author_name: SITE,
    author_url: pageUrl,
    content,
  };
  if (place.telegraph_path) {
    try {
      return (await telegraph<{ url: string }>("editPage", { ...params, path: place.telegraph_path })).url;
    } catch (e) {
      // Page gone or made by another account: start a new one
      if (!/PAGE_NOT_FOUND|PAGE_ACCESS_DENIED|ACCESS_TOKEN_INVALID/i.test(String(e))) throw e;
    }
  }
  const page = await telegraph<{ path: string; url: string }>("createPage", params);
  const res = await env.DB.prepare("UPDATE places SET telegraph_path = ?1 WHERE id = ?2 AND telegraph_path IS ?3")
    .bind(page.path, placeId, place.telegraph_path ?? null)
    .run();
  if (res.meta.changes) return page.url;
  // Someone else created one at the same time: use theirs
  const row = await env.DB.prepare("SELECT telegraph_path FROM places WHERE id = ?1").bind(placeId).first<{ telegraph_path: string | null }>();
  return row?.telegraph_path ? `https://telegra.ph/${row.telegraph_path}` : page.url;
}

// ---------- Telegram messages ----------

function esc(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function truncate(s: string, n: number) {
  const chars = [...s];
  return chars.length > n ? `${chars.slice(0, n).join("")}…` : s;
}

interface ReviewRow {
  id: string;
  place_id: string;
  verdict: Verdict | null;
  body: string;
  announced_at: number | null;
  user_name: string;
  place_name: string;
  genre: string | null;
  area: string | null;
  prefecture: string | null;
  photo_count: number;
}

const worthAnnouncing = (r: { verdict: string | null; body: string }) => !!r.verdict || !!r.body?.trim();

function renderMessage(r: ReviewRow, pageUrl: string, ivUrl: string | null) {
  const where = [r.genre, [r.prefecture, r.area].filter(Boolean).join(" ")].filter(Boolean).join(" · ");
  const lines = [
    `🍽 <b>${esc(r.place_name)}</b>`,
    ...(where ? [esc(where)] : []),
    `${r.verdict ? VERDICT_BADGE[r.verdict] : "💬"} · ${esc(r.user_name)}`,
  ];
  if (r.body?.trim()) lines.push(`<blockquote expandable>${esc(truncate(r.body.trim(), 800))}</blockquote>`);
  if (r.photo_count) lines.push(`📷 ${r.photo_count} 张照片`);
  lines.push(
    [`<a href="${esc(pageUrl)}">在 ${SITE} 打开</a>`, ivUrl ? `<a href="${esc(ivUrl)}">⚡ Instant View</a>` : null].filter(Boolean).join(" · "),
  );
  return lines.join("\n");
}

/**
 * Posts a review to `chatId`. With `claim`, only once per review (marks it announced, and only
 * reviews with a verdict or text: photo-only drafts wait for their first edit).
 */
async function sendReview(env: Env, origin: string, chatId: string | number, reviewId: string, claim: boolean) {
  const r = await env.DB.prepare(
    `SELECT r.id, r.place_id, r.verdict, r.body, r.announced_at, u.name AS user_name, p.name AS place_name,
            p.genre, p.area, p.prefecture, (SELECT COUNT(*) FROM photos WHERE review_id = r.id) AS photo_count
     FROM reviews r JOIN users u ON u.id = r.user_id JOIN places p ON p.id = r.place_id WHERE r.id = ?1`,
  )
    .bind(reviewId)
    .first<ReviewRow>();
  if (!r) return false;
  if (claim) {
    if (r.announced_at || !worthAnnouncing(r)) return false;
    const res = await env.DB.prepare("UPDATE reviews SET announced_at = ?1 WHERE id = ?2 AND announced_at IS NULL").bind(now(), r.id).run();
    if (!res.meta.changes) return false;
  }
  let ivUrl: string | null = null;
  try {
    ivUrl = await syncPage(env, origin, r.place_id);
  } catch (e) {
    console.warn("telegraph", e);
  }
  const pageUrl = `${origin}/p/${r.place_id}`;
  try {
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: renderMessage(r, pageUrl, ivUrl),
      parse_mode: "HTML",
      link_preview_options: { url: ivUrl ?? pageUrl, prefer_large_media: true },
    });
  } catch (e) {
    // Let the cron try again
    if (claim) await env.DB.prepare("UPDATE reviews SET announced_at = NULL WHERE id = ?1").bind(r.id).run();
    throw e;
  }
  return true;
}

// ---------- hooks (never throw: they run in waitUntil) ----------

/** After a review is posted or edited: announce it if it's new, else refresh the page. */
export async function afterReviewSaved(env: Env, origin: string | null, reviewId: string) {
  if (!botConfigured(env) || !origin) return;
  try {
    const chat = feedChatId(env);
    if (chat && (await sendReview(env, origin, chat, reviewId, true))) return;
    const row = await env.DB.prepare("SELECT place_id FROM reviews WHERE id = ?1").bind(reviewId).first<{ place_id: string }>();
    if (row) await refreshPage(env, origin, row.place_id);
  } catch (e) {
    console.error("feed", e);
  }
}

/** The place or one of its reviews changed: update its Telegraph page, if it has one. */
export async function refreshPage(env: Env, origin: string | null, placeId: string) {
  if (!botConfigured(env) || !origin) return;
  try {
    const row = await env.DB.prepare("SELECT telegraph_path FROM places WHERE id = ?1").bind(placeId).first<{ telegraph_path: string | null }>();
    if (row?.telegraph_path) await syncPage(env, origin, placeId);
  } catch (e) {
    console.error("telegraph refresh", e);
  }
}

/** The place was deleted: blank its Telegraph page (pages can't be deleted). */
export async function retirePage(env: Env, origin: string | null, path: string | null) {
  if (!path || !origin) return;
  try {
    await telegraph("editPage", {
      access_token: await telegraphToken(env, origin),
      path,
      title: "已删除",
      author_name: SITE,
      author_url: origin,
      content: [{ tag: "p", children: [`这家店已经从 ${SITE} 删除了。`] }],
    });
  } catch (e) {
    console.error("telegraph retire", e);
  }
}

/**
 * `/preview [place id or link]` from an admin: post what the feed message for that place's
 * latest review (or the latest review anywhere) looks like, in the chat the command came from.
 * Doesn't count as announcing it.
 */
export async function previewCommand(env: Env, origin: string, chatId: number, arg: string): Promise<string | null> {
  const placeId = arg.match(/\/p\/([\w-]{1,40})/)?.[1] ?? (arg.match(/^[\w-]{1,40}$/) ? arg : null);
  if (arg && !placeId) return "用法：/preview [店铺链接或 id]";
  const row = await env.DB.prepare(
    `SELECT id FROM reviews WHERE (?1 IS NULL OR place_id = ?1) AND (verdict IS NOT NULL OR body != '')
     ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(placeId)
    .first<{ id: string }>();
  if (!row) return placeId ? "这家店还没有点评" : "还没有点评";
  await sendReview(env, origin, chatId, row.id, false);
  return null;
}

/**
 * Hourly: announce reviews whose message didn't go out (send failed, worker cut short), and
 * refresh pages whose photos just got their WebP copy. Few at a time: the free plan allows 50
 * external requests per cron run and the other jobs need most of them.
 */
export async function feedCron(env: Env, convertedPhotoIds: string[]) {
  const origin = siteOrigin(env);
  if (!botConfigured(env) || !origin) return;
  try {
    if (convertedPhotoIds.length) {
      const { results } = await env.DB.prepare(
        `SELECT DISTINCT r.place_id FROM photos ph JOIN reviews r ON r.id = ph.review_id JOIN places p ON p.id = r.place_id
         WHERE p.telegraph_path IS NOT NULL AND ph.id IN (${convertedPhotoIds.map((_, i) => `?${i + 1}`).join(",")}) LIMIT 2`,
      )
        .bind(...convertedPhotoIds)
        .all<{ place_id: string }>();
      for (const { place_id } of results) await syncPage(env, origin, place_id);
    }
    const chat = feedChatId(env);
    if (!chat) return;
    const { results } = await env.DB.prepare(
      `SELECT id FROM reviews WHERE announced_at IS NULL AND (verdict IS NOT NULL OR body != '') AND created_at > ?1
       ORDER BY created_at LIMIT 2`,
    )
      .bind(now() - OUTBOX_WINDOW)
      .all<{ id: string }>();
    for (const { id } of results) await sendReview(env, origin, chat, id, true);
  } catch (e) {
    console.error("feed cron", e);
  }
}
