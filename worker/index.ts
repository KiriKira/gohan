import { Hono } from "hono";
import type { AppEnv, Env } from "./env";
import { auth, createApiToken, loadUser, requireAdmin, requireUser } from "./auth";
import { decide, evaluateAccess, isOpenMode, listMembers, loadAccessRow, submitRequest, type Decision } from "./access";
import { telegramWebhook } from "./webhook";
import { getViewMode, requireViewer, setViewMode } from "./settings";
import { mcpHandler } from "./mcp";
import { googleSearch, resolveLinks } from "./links";
import {
  createPlace,
  createReview,
  deletePlace,
  deleteReview,
  getPlace,
  listPlaces,
  refreshPlace,
  refreshStaleRatings,
  setWant,
  backfillAreas,
  backfillGooglePlaceIds,
  cleanup,
  createUploadTicket,
  redeemUploadTicket,
  storePhoto,
  checkSize,
  updatePlace,
  updateReview,
  addListing,
  removeListing,
} from "./service";
import { actingAs, getAccount, listAccounts } from "./accounts";
import { burst, meter, recordWebLookups, usageToday, type Cost } from "./limits";
import { googleKeys, googleUsageReport, setCaller, withSource } from "./google";
import { HttpError, parseVerdict } from "./util";
import { requestLang, tr } from "./i18n";
import { pageResponse } from "./og";
import { backfillAlts } from "./alt";
import { afterReviewSaved, feedCron, refreshPage, retirePage, siteOrigin, verifyPhotoSig } from "./feed";
import { countingEnv, saveD1Usage } from "./d1";

const app = new Hono<AppEnv>();

app.onError((err, c) => {
  if (err instanceof HttpError) {
    return c.json({ error: err.message }, err.status as 400, err.status === 429 ? { "retry-after": String(err.retryAfter ?? 60) } : undefined);
  }
  console.error(err);
  return c.json({ error: "服务器出错了" }, 500);
});

// Error messages are written in Chinese: translate them for the caller's language
app.use("*", async (c, next) => {
  await next();
  if (c.res.status < 400 || !c.res.headers.get("content-type")?.includes("application/json")) return;
  const lang = requestLang(c.req.raw);
  if (lang === "zh") return;
  const body = (await c.res.clone().json().catch(() => null)) as { error?: unknown } | null;
  if (!body || typeof body.error !== "string") return;
  const headers = new Headers(c.res.headers);
  headers.delete("content-length");
  const status = c.res.status;
  c.res = undefined; // replace, don't merge the old headers in
  c.res = new Response(JSON.stringify({ ...body, error: tr(body.error, lang) }), { status, headers });
});

// Token requests are throttled per IP before the token is even looked up, so a flood of
// made-up tokens can't turn into a flood of D1 queries.
app.use("*", async (c, next) => {
  if (c.req.header("authorization")) await burst(c.env, `ip:${c.req.header("cf-connecting-ip") ?? "local"}`);
  await next();
});
app.use("*", loadUser);
app.route("/auth", auth);
app.all("/mcp", mcpHandler);
app.post("/telegram/webhook", telegramWebhook);

// ---------- photos (served from R2) ----------
async function servePhoto(env: Env, key: string, shared: boolean) {
  const obj = await env.PHOTOS.get(key);
  if (!obj) return new Response("Not found", { status: 404 });
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("etag", obj.httpEtag);
  // Members-only photos must not end up in shared caches
  headers.set("cache-control", `${shared ? "public" : "private"}, max-age=31536000, immutable`);
  return new Response(obj.body, { headers });
}

app.get("/photos/*", requireViewer, async (c) => {
  const key = decodeURIComponent(new URL(c.req.url).pathname.slice("/photos/".length));
  return servePhoto(c.env, key, (await getViewMode(c.env)) === "public");
});

/** Signed links used on Telegraph pages: work without logging in, whatever the view mode */
app.get("/pub/photos/:sig/*", async (c) => {
  const sig = c.req.param("sig");
  const key = decodeURIComponent(new URL(c.req.url).pathname.slice(`/pub/photos/${sig}/`.length));
  if (!(await verifyPhotoSig(c.env, sig, key))) return c.notFound();
  return servePhoto(c.env, key, true);
});

// ---------- API ----------
const api = new Hono<AppEnv>();

/** Requests made with a personal access token (scripts) share the MCP limits. */
function tokenCost(method: string, path: string): Cost {
  if (path === "/api/photos" && method === "POST") return { photos: 1 };
  // Google lookups are counted by google.ts (real calls), not here
  if (method === "GET" || path === "/api/resolve" || path === "/api/search" || path.endsWith("/refresh")) return {};
  return { writes: 1 };
}

/** May call Google / Tabelog: searches, link previews, refreshes, and adding / editing a place. */
function isLookup(method: string, path: string) {
  if (path === "/api/resolve" || path === "/api/search" || path.endsWith("/refresh")) return true;
  return /^\/api\/places(\/[^/]+)?$/.test(path) && method !== "DELETE" && method !== "GET";
}

api.use("*", async (c, next) => {
  const user = c.get("user");
  if (!user) return next();
  const cost = tokenCost(c.req.method, c.req.path);
  if (c.get("viaToken")) {
    const admin = !!c.get("access")?.admin;
    setCaller("api", user.id, admin);
    await burst(c.env, `u:${user.id}`);
    if (cost.writes || cost.photos) await burst(c.env, `u:${user.id}`, "write");
    await meter(c.env, user.id, cost, admin);
    return next();
  }
  // Website: searches, link previews, refreshes and saves that may call Google / Tabelog get a
  // burst limit, and the Google calls they make are counted (usage.web_lookups)
  if (!isLookup(c.req.method, c.req.path)) return next();
  await burst(c.env, `wl:${user.id}`, "lookup");
  await next();
  await recordWebLookups(c.env, user.id);
});

api.get("/me", async (c) => {
  const user = c.get("user");
  const viewMode = await getViewMode(c.env);
  let request: { note: string | null; requested_at: number | null } | null = null;
  if (user && c.get("access")?.status !== "ok") {
    request = await c.env.DB.prepare("SELECT approval_note AS note, requested_at FROM users WHERE id = ?1").bind(user.id).first();
  }
  return c.json({
    user,
    access: c.get("access"),
    request,
    features: { google: googleKeys(c.env).length > 0, devLogin: c.env.DEV_LOGIN === "1", openMode: isOpenMode(c.env) },
    viewMode,
    canView: viewMode === "public" || c.get("access")?.status === "ok",
  });
});

/** Pending users can add a note to their request (also re-posts it to the admins if needed). */
api.post("/access/request", async (c) => {
  const user = c.get("user");
  if (!user) return c.json({ error: "请先登录" }, 401);
  if (c.get("access")?.status !== "pending") return c.json({ error: "不需要申请" }, 400);
  const { note } = await c.req.json<{ note?: string }>().catch(() => ({ note: undefined }));
  await submitRequest(c.env, new URL(c.req.url).origin, user.id, typeof note === "string" ? note : "");
  return c.json({ ok: true });
});

api.get("/admin/settings", requireAdmin, async (c) => c.json({ view_mode: await getViewMode(c.env) }));

api.put("/admin/settings", requireAdmin, async (c) => {
  const { view_mode } = await c.req.json<{ view_mode?: string }>();
  if (view_mode !== "public" && view_mode !== "members") throw new HttpError(400, "view_mode 只能是 public 或 members");
  await setViewMode(c.env, view_mode, c.get("user")!.id);
  return c.json({ view_mode });
});

api.get("/admin/google", requireAdmin, async (c) => c.json(await googleUsageReport(c.env)));

api.get("/admin/members", requireAdmin, async (c) => c.json({ members: await listMembers(c.env) }));

api.post("/admin/members/:id", requireAdmin, async (c) => {
  const { action } = await c.req.json<{ action: Decision }>();
  if (!["approve", "reject", "revoke"].includes(action)) throw new HttpError(400, "未知操作");
  const me = c.get("user")!;
  await decide(c.env, new URL(c.req.url).origin, Number(c.req.param("id")), action, { id: me.id, name: me.name });
  return c.json({ members: await listMembers(c.env) });
});

api.get("/places", requireViewer, async (c) => {
  const places = await listPlaces(c.env, {
    q: c.req.query("q") || undefined,
    verdict: parseVerdict(c.req.query("verdict")) ?? undefined,
    scope: c.req.query("scope") || undefined,
  });
  if (places.some((p) => !p.prefecture)) c.executionCtx.waitUntil(backfillAreas(c.env, 3).catch(() => {}));
  return c.json({ places, accounts: await listAccounts(c.env) }, 200, { "cache-control": "no-store" });
});

// ---------- virtual accounts' lists (the accounts themselves are managed over MCP) ----------
/** A virtual account lists an existing place (without writing a note) */
api.put("/accounts/:id/places/:placeId", requireAdmin, async (c) => {
  if (!(await getAccount(c.env, Number(c.req.param("id"))))) throw new HttpError(404, "虚拟账号不存在");
  await getPlace(c.env, c.req.param("placeId")); // 404 when missing
  await addListing(c.env, Number(c.req.param("id")), c.req.param("placeId"));
  return c.json(await getPlace(c.env, c.req.param("placeId")));
});

/** Take a place off a virtual account's list (with its notes there) */
api.delete("/accounts/:id/places/:placeId", requireAdmin, async (c) => {
  const res = await removeListing(c.env, Number(c.req.param("id")), c.req.param("placeId"));
  if (res.deleted) c.executionCtx.waitUntil(retirePage(c.env, origin(c), res.page));
  else c.executionCtx.waitUntil(refreshPage(c.env, origin(c), c.req.param("placeId")));
  return c.json({ ok: true, deleted: res.deleted });
});

api.get("/places/:id", requireViewer, async (c) => c.json(await getPlace(c.env, c.req.param("id"))));

api.post("/places", requireUser, async (c) => {
  const body = await c.req.json();
  // Admins can add it as a virtual account: it then goes on that account's list, not the friends'
  const actor = await actingAs(c.env, c.get("user")!, !!c.get("access")?.admin, body.as);
  const { id, created, warnings } = await createPlace(c.env, actor, body);
  return c.json({ place: await getPlace(c.env, id), created, warnings }, created ? 201 : 200);
});

const origin = (c: { env: Env; req: { url: string } }) => siteOrigin(c.env, new URL(c.req.url).origin);

api.patch("/places/:id", requireUser, async (c) => {
  await updatePlace(c.env, c.get("user")!, c.req.param("id"), await c.req.json(), !!c.get("access")?.admin);
  c.executionCtx.waitUntil(refreshPage(c.env, origin(c), c.req.param("id")));
  return c.json(await getPlace(c.env, c.req.param("id")));
});

api.delete("/places/:id", requireUser, async (c) => {
  const page = await deletePlace(c.env, c.get("user")!, c.req.param("id"), !!c.get("access")?.admin);
  c.executionCtx.waitUntil(retirePage(c.env, origin(c), page));
  return c.json({ ok: true });
});

api.post("/places/:id/refresh", requireUser, async (c) => {
  await refreshPlace(c.env, c.req.param("id"), { strict: true });
  return c.json(await getPlace(c.env, c.req.param("id")));
});

/** 想吃: save a place you haven't been to yet / take it off your list */
api.put("/places/:id/want", requireUser, async (c) => {
  await setWant(c.env, c.get("user")!, c.req.param("id"), true);
  return c.json(await getPlace(c.env, c.req.param("id")));
});

api.delete("/places/:id/want", requireUser, async (c) => {
  await setWant(c.env, c.get("user")!, c.req.param("id"), false);
  return c.json(await getPlace(c.env, c.req.param("id")));
});

api.post("/places/:id/reviews", requireUser, async (c) => {
  const body = await c.req.json();
  const user = c.get("user")!;
  const author = await actingAs(c.env, user, !!c.get("access")?.admin, body.as);
  const id = await createReview(c.env, { author, uploader: user }, c.req.param("id"), body);
  c.executionCtx.waitUntil(afterReviewSaved(c.env, origin(c), id));
  return c.json({ id, place: await getPlace(c.env, c.req.param("id")) }, 201);
});

api.patch("/reviews/:id", requireUser, async (c) => {
  const placeId = await updateReview(c.env, c.get("user")!, c.req.param("id"), await c.req.json(), !!c.get("access")?.admin);
  c.executionCtx.waitUntil(afterReviewSaved(c.env, origin(c), c.req.param("id")));
  return c.json({ ok: true, place: await getPlace(c.env, placeId) });
});

api.delete("/reviews/:id", requireUser, async (c) => {
  const placeId = await deleteReview(c.env, c.get("user")!, c.req.param("id"), !!c.get("access")?.admin);
  c.executionCtx.waitUntil(refreshPage(c.env, origin(c), placeId));
  return c.json({ ok: true });
});

/** Preview a link before adding (name, coordinates, ratings). */
api.post("/resolve", requireUser, async (c) => {
  const { google_url, tabelog_url } = await c.req.json<{ google_url?: string; tabelog_url?: string }>();
  const info = await resolveLinks(c.env, { google_url, tabelog_url });
  const lang = requestLang(c.req.raw);
  info.warnings = info.warnings.map((w) => tr(w, lang));
  const existing = await c.env.DB.prepare(
    "SELECT id FROM places WHERE (google_place_id IS NOT NULL AND google_place_id = ?1) OR (tabelog_url IS NOT NULL AND tabelog_url = ?2)",
  )
    .bind(info.google_place_id ?? null, info.tabelog_url ?? null)
    .first<{ id: string }>();
  return c.json({ ...info, existing_id: existing?.id ?? null });
});

/** Google place search (only when an API key is configured). Candidates only: no ratings (cheaper SKU). */
api.get("/search", requireUser, async (c) => {
  const q = c.req.query("q")?.trim();
  if (!q) return c.json({ results: [] });
  const lat = Number(c.req.query("lat"));
  const lng = Number(c.req.query("lng"));
  const near = Number.isFinite(lat) && Number.isFinite(lng) && c.req.query("lat") ? { lat, lng, radius: 3000 } : undefined;
  return c.json({ results: await googleSearch(c.env, q, near, 6) });
});

api.post("/photos", requireUser, async (c) => {
  const form = await c.req.formData();
  const file = form.get("file");
  if (!file || typeof file === "string") throw new HttpError(400, "缺少文件");
  const width = Number(form.get("width")) || undefined;
  const height = Number(form.get("height")) || undefined;
  const viaToken = !!c.get("viaToken");
  const alt = form.get("alt");
  const altData = alt && typeof alt !== "string" ? await alt.arrayBuffer() : undefined;
  return c.json(await storePhoto(c.env, c.get("user")!, await file.arrayBuffer(), file.type, { width, height }, viaToken, altData), 201);
});

/** A one-time upload link (the MCP tool upload_photos hands these to agents). */
api.post("/upload-links", requireUser, async (c) => {
  const { count } = await c.req.json<{ count?: number }>().catch(() => ({ count: undefined }));
  const t = await createUploadTicket(c.env, c.get("user")!, Number(count) || 1);
  return c.json({ ...t, url: new URL(t.path, c.req.url).toString() }, 201);
});

/**
 * Upload through a one-time link, no auth header needed:
 *   curl -F file=@a.jpg -F file=@b.jpg <url>     or     curl --data-binary @a.jpg <url>
 * Every file uses up one upload of the link and counts toward the uploader's daily photo quota.
 */
api.post("/upload/:secret", async (c) => {
  const secret = c.req.param("secret");
  const type = c.req.header("content-type") ?? "";
  const files: { data: ArrayBuffer; type: string }[] = [];
  if (type.startsWith("multipart/form-data")) {
    const form = await c.req.formData();
    for (const f of form.getAll("file").slice(0, 10)) {
      if (typeof f !== "string") files.push({ data: await f.arrayBuffer(), type: f.type });
    }
  } else {
    files.push({ data: await c.req.arrayBuffer(), type });
  }
  if (!files.length || !files[0].data.byteLength) throw new HttpError(400, "没有收到文件：用 -F file=@照片.jpg");
  const out: { id: string; url: string }[] = [];
  // Reject oversized files before they use up the link or the daily quota
  for (const f of files) checkSize(f.data.byteLength, true);
  let admin: boolean | undefined;
  for (const f of files) {
    const user = await redeemUploadTicket(c.env, secret);
    await burst(c.env, `u:${user.id}`, "write");
    if (admin === undefined) {
      const row = await loadAccessRow(c.env, user.id);
      admin = !!row && (await evaluateAccess(c.env, row)).admin;
    }
    await meter(c.env, user.id, { photos: 1 }, admin);
    out.push(await storePhoto(c.env, user, f.data, f.type, undefined, true));
  }
  return c.json({ photo_ids: out.map((p) => p.id), photos: out }, 201);
});

api.get("/usage", requireUser, async (c) => c.json(await usageToday(c.env, c.get("user")!.id, !!c.get("access")?.admin)));

// Personal access tokens for MCP
api.get("/tokens", requireUser, async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT id, name, created_at, last_used_at FROM api_tokens WHERE user_id = ?1 ORDER BY created_at DESC",
  )
    .bind(c.get("user")!.id)
    .all();
  return c.json({ tokens: results });
});

api.post("/tokens", requireUser, async (c) => {
  const { name } = await c.req.json<{ name?: string }>().catch(() => ({ name: undefined }));
  return c.json(await createApiToken(c.env, c.get("user")!.id, (name ?? "").trim().slice(0, 60) || "MCP"), 201);
});

api.delete("/tokens/:id", requireUser, async (c) => {
  await c.env.DB.prepare("DELETE FROM api_tokens WHERE id = ?1 AND user_id = ?2").bind(c.req.param("id"), c.get("user")!.id).run();
  return c.json({ ok: true });
});

app.route("/api", api);
app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

export default {
  async fetch(req, bindings, ctx) {
    const env = countingEnv(bindings);
    // The app's own pages: link-preview crawlers get og:* tags filled in, browsers the static file
    const path = new URL(req.url).pathname;
    const respond = () => {
      if (path === "/" || path.startsWith("/p/")) return pageResponse(req, env);
      // Entry point for the Google accounting (token API requests switch to "api" in the middleware)
      return withSource(path === "/mcp" || path.startsWith("/mcp/") ? "mcp" : "web", async () => app.fetch(req, env, ctx));
    };
    try {
      return await respond();
    } finally {
      ctx.waitUntil(saveD1Usage(env));
    }
  },
  // Hourly, in small batches: the free plan allows 50 external fetches and 10 ms CPU per run
  async scheduled(_event, bindings, ctx) {
    const env = countingEnv(bindings);
    ctx.waitUntil(
      withSource("cron", () => Promise.all([
        // Browser Run allows one call every 10 s: ratings first, then WebP copies of agents' AVIF photos
        // …then the feed: Telegraph pages of photos that just got a copy, messages that didn't go out
        refreshStaleRatings(env, 4).then(async () => {
          await feedCron(env, await backfillAlts(env));
        }),
        backfillAreas(env, 3),
        backfillGooglePlaceIds(env, 8),
        cleanup(env),
      ])).catch((e) => console.error("cron", e)).then(() => saveD1Usage(env)),
    );
  },
} satisfies ExportedHandler<Env>;
