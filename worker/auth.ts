import { Hono, type Context, type MiddlewareHandler } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import type { AppEnv, Env, User } from "./env";
import { evaluateAccess, loadAccessRow, submitRequest, USER_COLUMNS, type UserAccessRow } from "./access";
import { ensureWebhook } from "./telegram";
import { b64url, newId, now, randomToken, sha256 } from "./util";
import { requestLang, tr } from "./i18n";

/*
 * "Log In With Telegram" – OpenID Connect, Authorization Code flow + PKCE.
 * Client id = the bot's numeric id, client secret = from BotFather › Bot Settings › Web Login.
 */

const DEFAULT_ISSUER = "https://oauth.telegram.org";
const SESSION_COOKIE = "gohan_session";
const FLOW_COOKIE = "gohan_oidc";
const SESSION_TTL = 60 * 60 * 24 * 60; // 60 days

interface OidcConfig {
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

let discovery: Promise<OidcConfig> | null = null;
let ISSUER = DEFAULT_ISSUER;
function oidcConfig(env: Env): Promise<OidcConfig> {
  const issuer = env.TELEGRAM_OIDC_ISSUER || DEFAULT_ISSUER;
  if (issuer !== ISSUER) {
    ISSUER = issuer;
    discovery = null;
  }
  discovery ??= fetch(`${ISSUER}/.well-known/openid-configuration`)
    .then((r) => (r.ok ? (r.json() as Promise<OidcConfig>) : Promise.reject(new Error(String(r.status)))))
    .catch(() => {
      discovery = null; // retry discovery next time, use the documented defaults now
      return {
        authorization_endpoint: `${ISSUER}/auth`,
        token_endpoint: `${ISSUER}/token`,
        jwks_uri: `${ISSUER}/.well-known/jwks.json`,
      };
    });
  return discovery;
}

let jwks: ReturnType<typeof createRemoteJWKSet> | null = null;
let jwksUri = "";

/** Bot id = client id; falls back to the numeric prefix of the bot token. */
function clientId(env: Env): string {
  return env.TELEGRAM_CLIENT_ID?.trim() || env.TELEGRAM_BOT_TOKEN?.split(":")[0] || "";
}

function safeNext(next: string | undefined | null): string {
  return next && next.startsWith("/") && !next.startsWith("//") ? next : "/";
}

function secureCookies(c: Context): boolean {
  return new URL(c.req.url).protocol === "https:";
}

async function startSession(c: Context<AppEnv>, user: User) {
  await c.env.DB.prepare(
    `INSERT INTO users (id, name, username, avatar_url) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, username = excluded.username,
       avatar_url = COALESCE(excluded.avatar_url, users.avatar_url)`,
  )
    .bind(user.id, user.name, user.username, user.avatar_url)
    .run();

  // Fresh group check on every login; outsiders become a pending request
  const origin = new URL(c.req.url).origin;
  const row = (await loadAccessRow(c.env, user.id))!;
  const access = await evaluateAccess(c.env, row, { force: true });
  if (access.status === "pending" && row.approval !== "pending") {
    c.executionCtx.waitUntil(submitRequest(c.env, origin, user.id));
  }
  c.executionCtx.waitUntil(ensureWebhook(c.env, origin));

  const token = randomToken();
  await c.env.DB.prepare("INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, ?2, ?3)")
    .bind(await sha256(token), user.id, now() + SESSION_TTL)
    .run();
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: secureCookies(c),
    sameSite: "Lax",
    path: "/",
    maxAge: SESSION_TTL,
  });
}

function errorPage(c: Context<AppEnv>, message: string, status: 400 | 403 | 500 = 400) {
  const lang = requestLang(c.req.raw);
  const title = tr("登录失败", lang);
  const html = `<!doctype html><html lang="${lang}"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${title}</title><body style="font-family:system-ui;display:grid;place-items:center;height:100vh;margin:0;background:#f6f3ee">
<div style="text-align:center;max-width:36em;padding:0 16px"><div style="font-size:48px">🍚</div><h2>${title}</h2><p style="color:#666">${tr(message, lang)
    .replace(/</g, "&lt;")}</p><a href="/">${tr("回到首页", lang)}</a></div></body>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}

export const auth = new Hono<AppEnv>();

auth.get("/login", async (c) => {
  if (!clientId(c.env)) {
    if (c.env.DEV_LOGIN === "1") return c.redirect(`/auth/dev?next=${encodeURIComponent(safeNext(c.req.query("next")))}`);
    return errorPage(c, "服务器还没有配置 TELEGRAM_CLIENT_ID", 500);
  }
  const cfg = await oidcConfig(c.env);
  const origin = new URL(c.req.url).origin;
  const state = randomToken(16);
  const nonce = randomToken(16);
  const verifier = randomToken(32);
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));

  setCookie(c, FLOW_COOKIE, b64url(new TextEncoder().encode(JSON.stringify({ state, nonce, verifier, next: safeNext(c.req.query("next")) }))), {
    httpOnly: true,
    secure: secureCookies(c),
    sameSite: "Lax",
    path: "/auth",
    maxAge: 600,
  });

  const url = new URL(cfg.authorization_endpoint);
  url.search = new URLSearchParams({
    client_id: clientId(c.env),
    redirect_uri: `${origin}/auth/callback`,
    response_type: "code",
    scope: "openid profile",
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: "S256",
  })
    .toString()
    // URLSearchParams encodes the space in `openid profile` as "+"; send %20 instead so the
    // authorization server cannot read the whole string as one scope and drop the `profile` part
    // (which is where the numeric user id claim comes from).
    .replace(/\+/g, "%20");
  return c.redirect(url.toString());
});

auth.get("/callback", async (c) => {
  const raw = getCookie(c, FLOW_COOKIE);
  deleteCookie(c, FLOW_COOKIE, { path: "/auth" });
  if (c.req.query("error")) return errorPage(c, `Telegram 返回错误：${c.req.query("error")}`);
  if (!raw) return errorPage(c, "登录会话已过期，请重试");

  let flow: { state: string; nonce: string; verifier: string; next: string };
  try {
    const json = atob(raw.replace(/-/g, "+").replace(/_/g, "/"));
    flow = JSON.parse(new TextDecoder().decode(Uint8Array.from(json, (ch) => ch.charCodeAt(0))));
  } catch {
    return errorPage(c, "登录会话无效，请重试");
  }
  const code = c.req.query("code");
  if (!code || c.req.query("state") !== flow.state) return errorPage(c, "state 校验失败，请重试");

  const cfg = await oidcConfig(c.env);
  const origin = new URL(c.req.url).origin;
  const tokenRes = await fetch(cfg.token_endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
      authorization: "Basic " + btoa(`${clientId(c.env)}:${c.env.TELEGRAM_CLIENT_SECRET ?? ""}`),
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: `${origin}/auth/callback`,
      client_id: clientId(c.env),
      code_verifier: flow.verifier,
    }),
  });
  if (!tokenRes.ok) {
    console.error("token exchange failed", tokenRes.status, await tokenRes.text());
    return errorPage(c, "与 Telegram 交换令牌失败", 500);
  }
  const { id_token } = (await tokenRes.json()) as { id_token?: string };
  if (!id_token) return errorPage(c, "Telegram 没有返回 id_token", 500);

  if (!jwks || jwksUri !== cfg.jwks_uri) {
    jwks = createRemoteJWKSet(new URL(cfg.jwks_uri));
    jwksUri = cfg.jwks_uri;
  }
  let claims: JWTPayload & Record<string, unknown>;
  let alg: string | undefined;
  try {
    ({ payload: claims, protectedHeader: { alg } } = await jwtVerify(id_token, jwks, {
      issuer: ISSUER,
      audience: clientId(c.env),
    }));
  } catch (e) {
    console.error("id_token verification failed", e);
    return errorPage(c, "身份令牌校验失败", 500);
  }
  if (claims.nonce !== undefined && claims.nonce !== flow.nonce) return errorPage(c, "nonce 校验失败");

  // `id` is the numeric Telegram user id and only arrives with the `profile` scope. `sub` is a
  // separate subject identifier whose relation to the user id isn't documented, so it is never used
  // as one: a sub that happened to equal someone else's user id would log in as that person, and
  // group membership checks need the real id anyway.
  const asId = (v: unknown): number | null => {
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  };
  const id = asId(claims.id);
  if (id === null) {
    console.error(
      "telegram id_token has no usable user id",
      JSON.stringify({ alg, keys: Object.keys(claims), id: claims.id ?? null }),
    );
    // Telegram only releases the `profile` claims for RS256-signed tokens; with EdDSA / ES256K it
    // silently drops everything but `openid`.
    return errorPage(
      c,
      claims.name === undefined && claims.preferred_username === undefined
        ? `Telegram 没有返回用户资料（id_token 签名算法：${alg ?? "未知"}）。请在 BotFather › Bot Settings › Web Login › Advanced 把 ID token 签名算法改成 RS256。`
        : "无法识别 Telegram 用户 id",
      500,
    );
  }

  const name =
    (claims.name as string | undefined) ||
    [claims.given_name, claims.family_name].filter(Boolean).join(" ") ||
    (claims.preferred_username as string | undefined) ||
    `tg${id}`;
  await startSession(c, {
    id,
    name,
    username: (claims.preferred_username as string | undefined) ?? null,
    avatar_url: (claims.picture as string | undefined) ?? null,
  });
  return c.redirect(flow.next || "/");
});

/** Local development only: fake login without Telegram. */
auth.get("/dev", async (c) => {
  if (c.env.DEV_LOGIN !== "1") return c.notFound();
  const id = Number(c.req.query("id") ?? 1);
  const name = c.req.query("name") ?? `开发者${id}`;
  await startSession(c, { id, name, username: `dev${id}`, avatar_url: null });
  return c.redirect(safeNext(c.req.query("next")));
});

auth.post("/logout", async (c) => {
  const token = getCookie(c, SESSION_COOKIE);
  if (token) {
    const id = await sha256(token);
    sessions.delete(id);
    await c.env.DB.prepare("DELETE FROM sessions WHERE id = ?1").bind(id).run();
  }
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.json({ ok: true });
});

/**
 * Sessions of people with access, kept in the isolate for half a minute: opening a page is a burst
 * of requests (the list, a place, every photo). Reads only, so a write always checks for real.
 */
const SESSION_CACHE_MS = 30_000;
const sessions = new Map<string, { at: number; row: UserAccessRow }>();

/** Resolves the current user (session cookie or `Bearer` personal access token) and their access. */
export const loadUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.set("user", null);
  c.set("access", null);
  c.set("viaToken", false);
  let row: (UserAccessRow & { token_id?: string; token_used_at?: number | null }) | null = null;
  let sessionId: string | null = null;
  const header = c.req.header("authorization");
  if (header?.toLowerCase().startsWith("bearer ")) {
    row = await c.env.DB.prepare(
      `SELECT ${USER_COLUMNS}, t.id AS token_id, t.last_used_at AS token_used_at FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?1`,
    )
      .bind(await sha256(header.slice(7).trim()))
      .first();
    if (row?.token_id) c.set("viaToken", true);
    // Only touch last_used_at every 10 minutes: one D1 write per MCP call adds up on the free plan
    if (row?.token_id && (row.token_used_at ?? 0) < now() - 600) {
      c.executionCtx.waitUntil(
        c.env.DB.prepare("UPDATE api_tokens SET last_used_at = ?1 WHERE id = ?2").bind(now(), row.token_id).run(),
      );
    }
  } else {
    const token = getCookie(c, SESSION_COOKIE);
    if (token) {
      const id = await sha256(token);
      const known = c.req.method === "GET" ? sessions.get(id) : undefined;
      if (known && Date.now() - known.at < SESSION_CACHE_MS) row = known.row;
      else {
        row = await c.env.DB.prepare(
          `SELECT ${USER_COLUMNS} FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?1 AND s.expires_at > ?2`,
        )
          .bind(id, now())
          .first();
        sessions.delete(id);
        sessionId = id;
      }
    }
  }
  if (row) {
    const access = await evaluateAccess(c.env, row);
    // Not the people waiting for approval: they should notice at once
    if (sessionId && access.status === "ok") {
      if (sessions.size > 500) sessions.clear();
      sessions.set(sessionId, { at: Date.now(), row });
    }
    c.set("access", access);
    c.set("user", { id: row.id, name: row.name, username: row.username, avatar_url: row.avatar_url });
  }
  await next();
};

/** Logged in AND allowed (group member / whitelisted / approved). */
export const requireUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!c.get("user")) return c.json({ error: "请先登录" }, 401);
  const access = c.get("access");
  if (access?.status !== "ok") {
    return c.json({ error: access?.status === "rejected" ? "你的申请没有通过" : "还在等待管理员审批" }, 403);
  }
  await next();
};

export const requireAdmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!c.get("user")) return c.json({ error: "请先登录" }, 401);
  if (!c.get("access")?.admin) return c.json({ error: "只有管理员可以操作" }, 403);
  await next();
};

export async function createApiToken(env: Env, userId: number, name: string) {
  const token = `gohan_${randomToken(24)}`;
  const id = newId();
  await env.DB.prepare("INSERT INTO api_tokens (id, user_id, name, token_hash) VALUES (?1, ?2, ?3, ?4)")
    .bind(id, userId, name, await sha256(token))
    .run();
  return { id, token };
}
