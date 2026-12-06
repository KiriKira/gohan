import type { Context } from "hono";
import type { AppEnv, Env, User } from "./env";
import { googleSearch, resolveLinks } from "./links";
import {
  createPlace,
  createReview,
  getPlace,
  listPlaces,
  storePhoto,
  storePhotoFromUrl,
  updatePlace,
  type PlaceSummary,
} from "./service";
import { HttpError, VERDICT_LABEL, parseVerdict, type Verdict } from "./util";
import { regionOf } from "../shared/jp";

/*
 * A small, stateless MCP server (Streamable HTTP transport, JSON responses).
 * Authenticate with a personal access token: `Authorization: Bearer gohan_…`.
 */

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const VERDICT_ENUM = ["必吃", "可吃", "果腹", "拉完了"];

const TOOLS = [
  {
    name: "search_places",
    description: "Search the shared list of restaurants friends have eaten at. Empty query lists the most recent ones.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Matches name, prefecture (東京都), municipality (新宿区), genre or address" },
        verdict: { type: "string", enum: VERDICT_ENUM, description: "Only places whose overall verdict is this" },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_place",
    description: "Get one restaurant with Google / Tabelog ratings and every friend's review.",
    inputSchema: { type: "object", properties: { place_id: { type: "string" } }, required: ["place_id"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "lookup_link",
    description:
      "Preview what a Google Maps or Tabelog link resolves to (name, address, coordinates, ratings) without saving. Also tells whether it is already on the list.",
    inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "search_google_places",
    description: "Find a restaurant on Google Maps by name/keywords (needs the server's Google API key). Pass the returned google_place_id to add_place.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "e.g. '一蘭 渋谷' or 'ramen near Shinjuku station'" } },
      required: ["query"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "add_place",
    description:
      "Add a restaurant. Prefer giving google_maps_url and/or tabelog_url: name, location and public ratings are filled in automatically. Without links, name + lat + lng are required. Returns the existing place if it's already on the list.",
    inputSchema: {
      type: "object",
      properties: {
        google_maps_url: { type: "string" },
        google_place_id: { type: "string", description: "From search_google_places, as an alternative to google_maps_url" },
        tabelog_url: { type: "string" },
        name: { type: "string" },
        lat: { type: "number" },
        lng: { type: "number" },
        address: { type: "string" },
        prefecture: { type: "string", description: "e.g. 東京都 — detected automatically if omitted" },
        area: { type: "string", description: "Municipality, e.g. 渋谷区, 京都市 — detected automatically if omitted" },
        genre: { type: "string", description: "Tabelog-style genre, e.g. ラーメン, 焼肉, 寿司" },
      },
    },
  },
  {
    name: "update_place",
    description: "Fix details of a place or attach a Google Maps / Tabelog link to it (ratings refresh automatically).",
    inputSchema: {
      type: "object",
      properties: {
        place_id: { type: "string" },
        name: { type: "string" },
        google_maps_url: { type: "string" },
        tabelog_url: { type: "string" },
        address: { type: "string" },
        prefecture: { type: "string" },
        area: { type: "string" },
        genre: { type: "string" },
        lat: { type: "number" },
        lng: { type: "number" },
      },
      required: ["place_id"],
    },
  },
  {
    name: "add_review",
    description:
      "Post your review of a place. verdict is one of 必吃 (must eat), 可吃 (fine), 果腹 (just fills you up), 拉完了 (terrible). Photos can be given as public image URLs or base64 data.",
    inputSchema: {
      type: "object",
      properties: {
        place_id: { type: "string" },
        verdict: { type: "string", enum: VERDICT_ENUM },
        comment: { type: "string" },
        photo_urls: { type: "array", items: { type: "string" }, maxItems: 12 },
        photos: {
          type: "array",
          maxItems: 12,
          items: {
            type: "object",
            properties: {
              data: { type: "string", description: "base64 encoded image bytes" },
              mime_type: { type: "string", description: "image/jpeg, image/png, image/webp…" },
            },
            required: ["data", "mime_type"],
          },
        },
      },
      required: ["place_id", "verdict"],
    },
  },
  {
    name: "whoami",
    description: "Show which account this token belongs to.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
];

function brief(p: PlaceSummary, origin: string) {
  const counts = Object.entries(p.counts)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${VERDICT_LABEL[k as Verdict]}×${n}`)
    .join(" ");
  return {
    id: p.id,
    name: p.name,
    region: regionOf(p.prefecture)?.name ?? null,
    prefecture: p.prefecture,
    area: p.area,
    genre: p.genre,
    address: p.address,
    verdict: p.verdict ? VERDICT_LABEL[p.verdict] : null,
    friends: counts || "还没有点评",
    google_rating: p.google_rating,
    google_count: p.google_count,
    tabelog_rating: p.tabelog_rating,
    tabelog_count: p.tabelog_count,
    url: `${origin}/p/${p.id}`,
  };
}

function detail(p: Awaited<ReturnType<typeof getPlace>>, origin: string) {
  return {
    ...brief(p, origin),
    lat: p.lat,
    lng: p.lng,
    google_url: p.google_url,
    tabelog_url: p.tabelog_url,
    reviews: p.reviews.map((r) => ({
      id: r.id,
      by: r.user.name,
      verdict: VERDICT_LABEL[r.verdict],
      comment: r.body,
      date: new Date(r.created_at * 1000).toISOString().slice(0, 10),
      photos: r.photos.map((ph) => origin + ph.url),
    })),
  };
}

function b64ToBytes(s: string): ArrayBuffer {
  const clean = s.replace(/^data:[^,]+,/, "").replace(/\s/g, "");
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

async function callTool(env: Env, user: User, origin: string, name: string, args: any): Promise<unknown> {
  switch (name) {
    case "whoami":
      return { id: user.id, name: user.name, username: user.username };
    case "search_places": {
      const verdict = args.verdict ? parseVerdict(args.verdict) ?? undefined : undefined;
      const places = await listPlaces(env, { q: args.query?.trim() || undefined, verdict });
      const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
      return { total: places.length, places: places.slice(0, limit).map((p) => brief(p, origin)) };
    }
    case "get_place":
      return detail(await getPlace(env, String(args.place_id)), origin);
    case "lookup_link": {
      const url = String(args.url ?? "");
      const isTabelog = /tabelog\.com/.test(url);
      const info = await resolveLinks(env, isTabelog ? { tabelog_url: url } : { google_url: url });
      const existing = await env.DB.prepare(
        "SELECT id FROM places WHERE (google_place_id IS NOT NULL AND google_place_id = ?1) OR (tabelog_url IS NOT NULL AND tabelog_url = ?2)",
      )
        .bind(info.google_place_id ?? null, info.tabelog_url ?? null)
        .first<{ id: string }>();
      return { ...info, already_listed_as: existing?.id ?? null };
    }
    case "search_google_places": {
      if (!env.GOOGLE_MAPS_API_KEY) throw new HttpError(400, "Server has no GOOGLE_MAPS_API_KEY configured");
      return { results: await googleSearch(env, String(args.query ?? ""), undefined, 8) };
    }
    case "add_place": {
      const res = await createPlace(env, user, {
        name: args.name,
        lat: args.lat,
        lng: args.lng,
        address: args.address,
        prefecture: args.prefecture,
        area: args.area,
        genre: args.genre,
        google_url: args.google_maps_url ?? args.google_url,
        google_place_id: args.google_place_id,
        tabelog_url: args.tabelog_url,
      });
      return { created: res.created, warnings: res.warnings, place: detail(res.place, origin) };
    }
    case "update_place": {
      const p = await updatePlace(env, user, String(args.place_id), {
        name: args.name,
        prefecture: args.prefecture,
        lat: args.lat,
        lng: args.lng,
        address: args.address,
        area: args.area,
        genre: args.genre,
        google_url: args.google_maps_url ?? args.google_url,
        tabelog_url: args.tabelog_url,
      });
      return detail(p, origin);
    }
    case "add_review": {
      const photoIds: string[] = [];
      for (const url of (Array.isArray(args.photo_urls) ? args.photo_urls : []).slice(0, 12)) {
        photoIds.push((await storePhotoFromUrl(env, user, String(url))).id);
      }
      for (const ph of (Array.isArray(args.photos) ? args.photos : []).slice(0, 12 - photoIds.length)) {
        photoIds.push((await storePhoto(env, user, b64ToBytes(String(ph.data)), String(ph.mime_type))).id);
      }
      const id = await createReview(env, user, String(args.place_id), {
        verdict: args.verdict,
        body: args.comment ?? args.body,
        photo_ids: photoIds,
      });
      return { review_id: id, place: detail(await getPlace(env, String(args.place_id)), origin) };
    }
    default:
      throw new RpcError(-32602, `Unknown tool: ${name}`);
  }
}

class RpcError extends Error {
  constructor(public code: number, message: string) {
    super(message);
  }
}

async function handleMessage(c: Context<AppEnv>, msg: any) {
  const user = c.get("user")!;
  const origin = new URL(c.req.url).origin;
  const { id, method, params } = msg ?? {};
  if (id === undefined || id === null) return null; // notification
  try {
    let result: unknown;
    switch (method) {
      case "initialize": {
        const requested = params?.protocolVersion;
        result = {
          protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[1],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "gohan", title: "Go飯", version: "0.2.0" },
          instructions:
            "Go飯 (Gohan) is a friends-only restaurant map for Japan. Verdicts are 必吃 (must eat) > 可吃 (fine) > 果腹 (fills you up) > 拉完了 (terrible). " +
            "To log a meal: search_places first to avoid duplicates, add_place with a Google Maps or Tabelog link, then add_review.",
        };
        break;
      }
      case "ping":
        result = {};
        break;
      case "tools/list":
        result = { tools: TOOLS };
        break;
      case "tools/call": {
        try {
          const data = await callTool(c.env, user, origin, params?.name, params?.arguments ?? {});
          result = {
            content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
            structuredContent: data && typeof data === "object" && !Array.isArray(data) ? data : { result: data },
          };
        } catch (e) {
          if (e instanceof RpcError) throw e;
          const message = e instanceof Error ? e.message : String(e);
          result = { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
        }
        break;
      }
      case "resources/list":
        result = { resources: [] };
        break;
      case "prompts/list":
        result = { prompts: [] };
        break;
      default:
        throw new RpcError(-32601, `Method not found: ${method}`);
    }
    return { jsonrpc: "2.0", id, result };
  } catch (e) {
    const code = e instanceof RpcError ? e.code : -32603;
    return { jsonrpc: "2.0", id, error: { code, message: e instanceof Error ? e.message : String(e) } };
  }
}

export async function mcpHandler(c: Context<AppEnv>) {
  if (c.req.method === "GET") return c.text("This MCP server does not offer an SSE stream.", 405, { allow: "POST" });
  if (c.req.method === "DELETE") return c.body(null, 405);
  if (c.get("user") && c.get("access")?.status !== "ok") {
    return c.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32003,
          message:
            c.get("access")?.status === "rejected"
              ? "Your Go飯 access request was rejected"
              : "Your Go飯 account is waiting for approval by a group admin",
        },
      },
      403,
    );
  }
  if (!c.get("user")) {
    return c.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Missing or invalid token. Create one in Go飯 › 设置 › MCP" } }, 401, {
      "WWW-Authenticate": 'Bearer realm="gohan"',
    });
  }
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => handleMessage(c, m)))).filter(Boolean);
    return out.length ? c.json(out) : c.body(null, 202);
  }
  const res = await handleMessage(c, body);
  return res ? c.json(res) : c.body(null, 202);
}
