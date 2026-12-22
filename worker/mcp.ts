import type { Context } from "hono";
import type { AppEnv, Env, User } from "./env";
import { googleSearch, resolveLinks } from "./links";
import {
  MAX_REVIEW_PHOTOS,
  TICKET_TTL,
  canEditPlace,
  createPlace,
  createReview,
  createUploadTicket,
  decodeBase64,
  deleteReview,
  getPlace,
  getSummary,
  listPlaces,
  removeListing,
  setWant,
  storePhoto,
  storePhotoFromUrl,
  updatePlace,
  updateReview,
  type PlaceSummary,
} from "./service";
import { burst, meter, usageToday, type Cost } from "./limits";
import { googleKeys, setCaller } from "./google";
import { afterReviewSaved, refreshPage, retirePage, siteOrigin } from "./feed";
import { HttpError, VERDICT_LABEL, parseVerdict, type Verdict } from "./util";
import { regionOf } from "../shared/jp";
import { actingAs, deleteAccount, listAccounts, listAdmins, saveAccount, setAdmin, type VirtualAccount } from "./accounts";

/*
 * A small, stateless MCP server (Streamable HTTP transport, JSON responses).
 * Authenticate with a personal access token: `Authorization: Bearer gohan_…`.
 */

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const VERDICT_ENUM = ["必吃", "可吃", "果腹", "拉完了"];

/** add_place / update_place: the Tabelog page's data, read by the agent */
const TABELOG_INPUT = {
  type: "object",
  description:
    "What you read on the shop's Tabelog page (tabelog_url) yourself. The server then doesn't load the page: no waiting and no daily page limit, so prefer this when adding many places. Only values actually shown for this very shop, never estimates.",
  properties: {
    rating: { type: ["number", "null"], minimum: 1, maximum: 5, description: "Tabelog score, e.g. 3.58; null when the page shows none (-)" },
    review_count: { type: ["integer", "null"], minimum: 0, description: "Number of reviews (口コミ)" },
    genre: { type: "string", description: "Genres in Japanese exactly as on the page, joined with 、, e.g. ラーメン、つけ麺. Always pass it when the page shows it (Google's type is only a stopgap); leave it out only if you have nothing but a translation" },
    image_url: { type: "string", description: "A photo of the shop from the page (https://tblg.k-img.com/restaurant/images/…)" },
  },
  required: ["rating"],
};

const TOOLS = [
  {
    name: "search_places",
    description:
      "Search the shared list of restaurants friends have eaten at or want to try (小众点评). Empty query lists the most recent ones. wanted: true lists your own 想吃 (want to eat) list. " +
      "Besides friends' own places there are lists collected from the web, each kept by a virtual account (e.g. every shop a YouTuber visited, see list_virtual_accounts): pass list to search one of them or everything. " +
      "Each result has the place's links, coordinates, ratings and verdict counts, so get_place is only needed to read reviews. To go through a long list, raise limit and pass the returned next_offset as offset until it is null.",
    inputSchema: {
      type: "object",
      properties: {
        list: {
          type: "string",
          description: "\"friends\" (default): friends' own places; a virtual account id from list_virtual_accounts: that account's list; \"all\": everything",
        },
        query: { type: "string", description: "Matches name, prefecture (東京都), municipality (新宿区), genre or address" },
        verdict: { type: "string", enum: VERDICT_ENUM, description: "Only places whose overall verdict is this" },
        wanted: { type: "boolean", description: "Only places on your own 想吃 (want to eat) list" },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
        offset: { type: "integer", minimum: 0, default: 0, description: "Skip this many results: next_offset from the previous page" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "list_virtual_accounts",
    description:
      "List the virtual accounts: each keeps a restaurant list collected from the web, e.g. a YouTuber's ramen shops. Their places are kept apart from friends' own (a place shows up for friends once a friend posts there or saves it), and their verdicts never count toward friends' ones. Admins add places and notes as one by passing `as` (its id) to add_place / add_review.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "save_virtual_account",
    description:
      "Admins only: create a virtual account (omit account_id) or change one. Avatar: avatar_photo_id from upload_photos, or a public image URL (copied to our storage). Omitted fields stay as they are.",
    inputSchema: {
      type: "object",
      properties: {
        account_id: { type: "integer", description: "To change an existing account (negative id from list_virtual_accounts)" },
        name: { type: "string", description: "Shown on its list and its notes, e.g. 爱池面" },
        bio: { type: "string", description: "One line, e.g. B 站拉面探店 UP 主" },
        link: { type: "string", description: "Its channel / page" },
        avatar_photo_id: { type: "string" },
        avatar_url: { type: "string" },
      },
    },
  },
  {
    name: "delete_virtual_account",
    description: "Admins only: delete a virtual account. It must be empty: unlist its places first (unlist_place).",
    inputSchema: { type: "object", properties: { account_id: { type: "integer" } }, required: ["account_id"] },
    annotations: { destructiveHint: true },
  },
  {
    name: "unlist_place",
    description:
      "Admins only: take a place off a virtual account's list, deleting that account's notes there. A place nobody else added, posted at or saved is deleted with it.",
    inputSchema: {
      type: "object",
      properties: { as: { type: "integer", description: "The virtual account id" }, place_id: { type: "string" } },
      required: ["as", "place_id"],
    },
    annotations: { destructiveHint: true },
  },
  {
    name: "list_admins",
    description: "List the site admins. The owner (set in the server config) is always one and is the only one who can change the list (set_admin).",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "set_admin",
    description:
      "Owner only: make someone a site admin or take it away (admin: false). Admins can edit and delete any place, approve people, and manage and post as virtual accounts.",
    inputSchema: {
      type: "object",
      properties: {
        user: { type: "string", description: "Telegram user id, or @username of someone who has logged in to the site before" },
        admin: { type: "boolean", default: true },
      },
      required: ["user"],
    },
  },
  {
    name: "get_place",
    description: "Get one restaurant with every review and photo. search_places and the write tools already return everything else about a place.",
    inputSchema: { type: "object", properties: { place_id: { type: "string" } }, required: ["place_id"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "lookup_link",
    description:
      "Preview what a Google Maps or Tabelog link resolves to (name, address, coordinates, Tabelog rating) without saving. Also tells whether it is already on the list. The Google rating is only there when it is already known: add_place fetches it. add_place resolves links by itself, so there is no need to preview each one first. A Tabelog link is matched to its Google place, and a Google link to its Tabelog page; when a chain has several same-name Tabelog branches and none clearly fits, they come back as tabelog_candidates: pass the right tabelog_url to add_place. Loads Tabelog pages, one every 10 seconds: when refused, wait the seconds given.",
    inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "search_google_places",
    description:
      "Find a restaurant on Google Maps by name/keywords (needs the server's Google API key). Results carry no ratings (that lookup costs more): add_place fetches the rating when you pass the returned google_place_id (or update_place). Its google_url is only for people to click. Google lookups have a small daily budget: search once with a good query (name + area) rather than many variations.",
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
      "Add a restaurant. Prefer giving google_maps_url and/or tabelog_url: name, location, genre and public ratings are filled in automatically, and one link is enough (the other site is looked up by name and location). Without links, name + lat + lng are required. Returns the existing place if it's already on the list (a tabelog_url it lacks is attached to it). The answer is the place as saved, so there is no need to check it with get_place. " +
      "The server can load one Tabelog page every 10 seconds, for everyone together: when it isn't free the call is refused with the seconds to wait and nothing is saved; call again then. To avoid that, read the page yourself and pass tabelog_url with tabelog (plus name, lat and lng, or a Google link): this also fills in the rating of a place on the list that has that link but no rating. " +
      "Once the day's page loads are used up places are saved without the Tabelog rating, which is filled in later. " +
      "Read the warnings in the answer: a Google place that is too far from lat / lng or isn't a place to eat is dropped, one with another name and a missing Tabelog genre are pointed out; correct those with update_place. " +
      "For a place the user hasn't eaten at yet and wants to try, pass want: true (saves it to their 想吃 list, also when it was already on the map) and don't add a review.",
    inputSchema: {
      type: "object",
      properties: {
        google_maps_url: { type: "string" },
        google_place_id: { type: "string", description: "From search_google_places, as an alternative to google_maps_url. Only when you are sure it is this very shop and branch; otherwise leave it out, and the server looks it up by name and position" },
        tabelog_url: { type: "string" },
        tabelog: TABELOG_INPUT,
        name: { type: "string" },
        lat: { type: "number" },
        lng: { type: "number" },
        address: { type: "string" },
        prefecture: { type: "string", description: "e.g. 東京都 — detected automatically if omitted" },
        area: { type: "string", description: "Municipality, e.g. 渋谷区, 京都市 — detected automatically if omitted" },
        genre: {
          type: "string",
          description: "Tabelog-style genre, e.g. ラーメン, 焼肉, 寿司. Not needed with a Tabelog link: Tabelog's own genre is used (and filled in with the ratings if the page can't be read right away).",
        },
        want: { type: "boolean", description: "Also save it to your 想吃 (want to eat) list" },
        as: {
          type: "integer",
          description:
            "Admins only: a virtual account id from list_virtual_accounts. Puts the place on that account's list instead of the friends' list (also when it already exists). Then post its note with add_review + the same as.",
        },
      },
    },
  },
  {
    name: "set_want",
    description:
      "Save a place to your 想吃 (want to eat) list, or take it off (want: false). Posting a review there takes it off automatically, since you've then eaten there.",
    inputSchema: {
      type: "object",
      properties: { place_id: { type: "string" }, want: { type: "boolean", default: true } },
      required: ["place_id"],
    },
  },
  {
    name: "update_place",
    description:
      "Fix details of a place or attach a Google Maps / Tabelog link to it (ratings refresh automatically; a Tabelog link also brings Tabelog's genre unless the genre was set by hand). To set the Tabelog rating without the server loading the page, pass tabelog (tabelog_url can be left out when the place has it). A genre given here is kept from then on. A Google place that is too far away or isn't a place to eat is refused (if the saved name or position is what's wrong, pass the right name, lat and lng along); google_maps_url: \"\" removes the Google place. Only the person who added the place (see can_edit in search_places) and admins can do this.",
    inputSchema: {
      type: "object",
      properties: {
        place_id: { type: "string" },
        name: { type: "string" },
        google_maps_url: { type: "string" },
        google_place_id: { type: "string", description: "From search_google_places: the most reliable way to attach the Google place" },
        tabelog_url: { type: "string" },
        tabelog: TABELOG_INPUT,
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
    name: "upload_photos",
    description:
      "Get a one-time upload link for photos (valid 30 minutes). Upload local image files with curl, then pass the returned photo_ids to add_review / update_review:\n" +
      "  curl -F file=@a.jpg -F file=@b.jpg '<upload_url>'\n" +
      "The response is JSON with photo_ids. At most 2 MB each, stored as sent (nothing is re-compressed on the server). " +
      "Preferred: AVIF, about 2000 px on the long edge, e.g. `magick a.jpg -resize '2000x2000>' -quality 60 a.avif` (also converts HEIC) " +
      "or `avifenc -q 60 a.jpg a.avif` after resizing; that is usually a few hundred KB. JPEG / PNG / WebP / AVIF are accepted.",
    inputSchema: {
      type: "object",
      properties: { count: { type: "integer", minimum: 1, maximum: MAX_REVIEW_PHOTOS, description: "How many files you will upload" } },
      required: ["count"],
    },
  },
  {
    name: "add_review",
    description:
      "Post to a place. Admins can post as a virtual account by passing as (its id from list_virtual_accounts): the note is shown as that account's, puts the place on its list, and is not announced in the group. " +
      "Everything is optional except it can't be empty: you can post only photos now and add the verdict / comment later with update_review. " +
      "verdict is one of 必吃 (must eat), 可吃 (fine), 果腹 (just fills you up), 拉完了 (terrible) — only set it when the user said what they thought. " +
      "Photos: photo_ids from upload_photos (best), or public image URLs, or small base64 images (max 6 per call, under 1.5 MB each, and the whole request under 6 MB). Every photo must be 2 MB or less: preferably AVIF, about 2000 px on the long edge (see upload_photos).",
    inputSchema: {
      type: "object",
      properties: {
        place_id: { type: "string" },
        as: { type: "integer", description: "Admins only: post as this virtual account (id from list_virtual_accounts)" },
        verdict: { type: "string", enum: VERDICT_ENUM },
        comment: { type: "string" },
        photo_ids: { type: "array", items: { type: "string" }, maxItems: MAX_REVIEW_PHOTOS },
        photo_urls: { type: "array", items: { type: "string" }, maxItems: 6 },
        photos: {
          type: "array",
          maxItems: 6,
          items: {
            type: "object",
            properties: {
              data: { type: "string", description: "base64 encoded image bytes" },
              mime_type: { type: "string", description: "image/avif (preferred), image/webp, image/jpeg or image/png" },
            },
            required: ["data", "mime_type"],
          },
        },
      },
      required: ["place_id"],
    },
  },
  {
    name: "update_review",
    description:
      "Edit one of your own posts (see `mine: true` in get_place; admins can also edit a virtual account's posts): set or change the verdict, rewrite the comment, add or remove photos. Omitted fields stay as they are. verdict \"\" clears it.",
    inputSchema: {
      type: "object",
      properties: {
        review_id: { type: "string" },
        verdict: { type: "string", enum: [...VERDICT_ENUM, ""] },
        comment: { type: "string", description: "Replaces the whole comment" },
        add_photo_ids: { type: "array", items: { type: "string" } },
        add_photo_urls: { type: "array", items: { type: "string" }, maxItems: 6 },
        remove_photo_ids: { type: "array", items: { type: "string" } },
      },
      required: ["review_id"],
    },
  },
  {
    name: "delete_review",
    description: "Delete one of your own posts and its photos (admins: also a virtual account's).",
    inputSchema: { type: "object", properties: { review_id: { type: "string" } }, required: ["review_id"] },
    annotations: { destructiveHint: true },
  },
  {
    name: "whoami",
    description: "Show which account this token belongs to, and today's usage against the daily limits.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
];

function brief(p: PlaceSummary, origin: string, me: Me, accounts: VirtualAccount[]) {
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
    lat: p.lat,
    lng: p.lng,
    google_url: p.google_url,
    tabelog_url: p.tabelog_url,
    verdict: p.verdict ? VERDICT_LABEL[p.verdict] : null,
    friends: counts || "还没有评价",
    on_friends_list: p.friend,
    listed_by: Object.entries(p.from).map(([id, m]) => ({
      account_id: Number(id),
      name: accounts.find((a) => a.id === Number(id))?.name ?? id,
      verdict: m.verdict ? VERDICT_LABEL[m.verdict] : null,
    })),
    google_rating: p.google_rating,
    google_count: p.google_count,
    tabelog_rating: p.tabelog_rating,
    tabelog_count: p.tabelog_count,
    want_count: p.want_by.length,
    i_want: p.want_by.includes(me.user.id),
    can_edit: canEditPlace(p, me.user, me.admin),
    url: `${origin}/p/${p.id}`,
  };
}

function detail(p: Awaited<ReturnType<typeof getPlace>>, origin: string, me: Me, accounts: VirtualAccount[]) {
  return {
    ...brief(p, origin, me, accounts),
    wanted_by: p.wanters.map((w) => w.user.name),
    added_by: p.creator?.name ?? null,
    reviews: p.reviews.map((r) => ({
      id: r.id,
      by: r.user.name,
      ...(r.user.id < 0 ? { virtual_account_id: r.user.id } : {}),
      mine: r.user.id === me.user.id,
      verdict: r.verdict ? VERDICT_LABEL[r.verdict] : null,
      comment: r.body,
      date: new Date(r.created_at * 1000).toISOString().slice(0, 10),
      photos: r.photos.map((ph) => ({ id: ph.id, url: origin + ph.url })),
    })),
  };
}

interface Me {
  user: User;
  admin: boolean;
  /** ADMIN_TELEGRAM_IDS: can make and unmake admins */
  owner: boolean;
}

const list = (v: unknown, max: number): unknown[] => (Array.isArray(v) ? v.slice(0, max) : []);
const MAX_B64_CHARS = 2_000_000; // ≈1.5 MB of image

/** What each tool costs against the daily quota (see limits.ts). */
function toolCost(name: string, a: any): Cost {
  switch (name) {
    // Google lookups are counted by google.ts (real calls against the daily budget), not here
    case "add_place":
    case "update_place":
      return { writes: 1 };
    case "add_review":
      return { writes: 1, photos: list(a.photo_urls, 6).length + list(a.photos, 6).length };
    case "update_review":
      return { writes: 1, photos: list(a.add_photo_urls, 6).length };
    case "delete_review":
    case "set_want":
    case "delete_virtual_account":
    case "unlist_place":
    case "set_admin":
      return { writes: 1 };
    case "save_virtual_account":
      return { writes: 1, photos: a.avatar_url ? 1 : 0 };
    default:
      return {};
  }
}

async function photosFromArgs(env: Env, user: User, urls: unknown[], b64: unknown[]) {
  const ids: string[] = [];
  for (const url of urls) ids.push((await storePhotoFromUrl(env, user, String(url))).id);
  for (const ph of b64 as any[]) {
    const data = String(ph?.data ?? "");
    if (data.length > MAX_B64_CHARS) throw new HttpError(413, "base64 图片太大了，请用 upload_photos 上传");
    ids.push((await storePhoto(env, user, decodeBase64(data), String(ph?.mime_type ?? ""), undefined, true)).id);
  }
  return ids;
}

async function callTool(
  env: Env,
  me: Me,
  origin: string,
  name: string,
  args: any,
  later: (p: Promise<unknown>) => void,
): Promise<unknown> {
  const site = siteOrigin(env, origin);
  const user = me.user;
  if (!TOOLS.some((t) => t.name === name)) throw new RpcError(-32602, `Unknown tool: ${name}`);
  const cost = toolCost(name, args);
  if (cost.writes || cost.photos) await burst(env, `u:${user.id}`, "write");
  await meter(env, user.id, cost, me.admin);
  const accounts = name === "whoami" || name === "upload_photos" || name === "lookup_link" ? [] : await listAccounts(env);
  const needAdmin = () => {
    if (!me.admin) throw new HttpError(403, "只有管理员可以操作");
  };
  // Writes answer with the place's summary, not every review: cheaper to read, and enough to check the result
  const saved = async (id: string) => brief(await getSummary(env, id), origin, me, accounts);

  switch (name) {
    case "whoami":
      return { id: user.id, name: user.name, username: user.username, admin: me.admin, usage_today: await usageToday(env, user.id, me.admin) };
    case "list_virtual_accounts":
      return { accounts: accounts.map((a) => ({ ...a, avatar_url: a.avatar_url && origin + a.avatar_url })), you_can_post_as_them: me.admin };
    case "save_virtual_account": {
      needAdmin();
      const id = args.account_id === undefined || args.account_id === null ? undefined : Number(args.account_id);
      const a = await saveAccount(env, user, id, args);
      return { ...a, avatar_url: a.avatar_url && origin + a.avatar_url };
    }
    case "delete_virtual_account":
      needAdmin();
      await deleteAccount(env, Number(args.account_id));
      return { deleted: Number(args.account_id) };
    case "unlist_place": {
      needAdmin();
      const res = await removeListing(env, Number(args.as), String(args.place_id));
      later(res.deleted ? retirePage(env, site, res.page) : refreshPage(env, site, String(args.place_id)));
      return { unlisted: true, place_deleted: res.deleted };
    }
    case "list_admins":
      return listAdmins(env);
    case "set_admin": {
      if (!me.owner) throw new HttpError(403, "只有站长（配置里的 ADMIN_TELEGRAM_IDS）可以设置管理员");
      const u = await setAdmin(env, args.user, args.admin !== false);
      return { user: u, admin: args.admin !== false, ...(await listAdmins(env)) };
    }
    case "search_places": {
      const verdict = args.verdict ? parseVerdict(args.verdict) ?? undefined : undefined;
      const scope = args.list !== undefined && String(args.list).trim() ? String(args.list).trim() : "friends";
      if (scope !== "friends" && scope !== "all" && !accounts.some((a) => String(a.id) === scope)) {
        throw new HttpError(400, `Unknown list: use "friends", "all" or a virtual account id from list_virtual_accounts`);
      }
      const places = await listPlaces(env, {
        q: args.query?.trim() || undefined,
        verdict,
        // Your own 想吃 list is yours wherever the places came from
        scope: args.wanted === true ? "all" : scope,
        wantedBy: args.wanted === true ? user.id : undefined,
      });
      const limit = Math.min(Math.max(Math.floor(Number(args.limit)) || 20, 1), 100);
      const offset = Math.max(Math.floor(Number(args.offset)) || 0, 0);
      const end = offset + limit;
      return { total: places.length, next_offset: end < places.length ? end : null, places: places.slice(offset, end).map((p) => brief(p, origin, me, accounts)) };
    }
    case "get_place":
      return detail(await getPlace(env, String(args.place_id)), origin, me, accounts);
    case "lookup_link": {
      const url = String(args.url ?? "");
      const isTabelog = /tabelog\.com/.test(url);
      const info = await resolveLinks(env, isTabelog ? { tabelog_url: url } : { google_url: url }, { ratings: false });
      const existing = await env.DB.prepare(
        "SELECT id FROM places WHERE (google_place_id IS NOT NULL AND google_place_id = ?1) OR (tabelog_url IS NOT NULL AND tabelog_url = ?2)",
      )
        .bind(info.google_place_id ?? null, info.tabelog_url ?? null)
        .first<{ id: string }>();
      return { ...info, already_listed_as: existing?.id ?? null };
    }
    case "search_google_places": {
      if (!googleKeys(env).length) throw new HttpError(400, "Server has no GOOGLE_MAPS_API_KEY configured");
      return { results: await googleSearch(env, String(args.query ?? ""), undefined, 8) };
    }
    case "add_place": {
      const actor = await actingAs(env, user, me.admin, args.as);
      const res = await createPlace(env, actor, {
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
        tabelog: args.tabelog,
        want: args.want === true,
      });
      return { created: res.created, warnings: res.warnings, place: await saved(res.id) };
    }
    case "set_want": {
      const placeId = String(args.place_id);
      await setWant(env, user, placeId, args.want !== false);
      return saved(placeId);
    }
    case "update_place": {
      const warnings = await updatePlace(
        env,
        user,
        String(args.place_id),
        {
          name: args.name,
          prefecture: args.prefecture,
          lat: args.lat,
          lng: args.lng,
          address: args.address,
          area: args.area,
          genre: args.genre,
          google_url: args.google_maps_url ?? args.google_url,
          google_place_id: args.google_place_id,
          tabelog_url: args.tabelog_url,
          tabelog: args.tabelog,
        },
        me.admin,
      );
      later(refreshPage(env, site, String(args.place_id)));
      const place = await saved(String(args.place_id));
      return warnings.length ? { warnings, ...place } : place;
    }
    case "upload_photos": {
      const t = await createUploadTicket(env, user, Number(args.count) || 1);
      const url = origin + t.path;
      return {
        upload_url: url,
        uploads_allowed: t.remaining,
        expires_in_minutes: TICKET_TTL / 60,
        how: `curl -F file=@photo1.jpg -F file=@photo2.jpg '${url}'`,
        then: "Pass the photo_ids from the response to add_review (photo_ids) or update_review (add_photo_ids).",
      };
    }
    case "add_review": {
      const uploaded = await photosFromArgs(env, user, list(args.photo_urls, 6), list(args.photos, 6));
      const ids = [...(Array.isArray(args.photo_ids) ? args.photo_ids : []), ...uploaded];
      const author = await actingAs(env, user, me.admin, args.as);
      const id = await createReview(env, { author, uploader: user }, String(args.place_id), {
        verdict: args.verdict,
        body: args.comment ?? args.body,
        photo_ids: ids,
      });
      later(afterReviewSaved(env, site, id));
      return { review_id: id, place: await saved(String(args.place_id)) };
    }
    case "update_review": {
      const uploaded = await photosFromArgs(env, user, list(args.add_photo_urls, 6), []);
      const placeId = await updateReview(env, user, String(args.review_id), {
        verdict: args.verdict,
        body: args.comment ?? args.body,
        add_photo_ids: [...(Array.isArray(args.add_photo_ids) ? args.add_photo_ids : []), ...uploaded],
        remove_photo_ids: args.remove_photo_ids,
      }, me.admin);
      later(afterReviewSaved(env, site, String(args.review_id)));
      return { review_id: args.review_id, place: await saved(placeId) };
    }
    case "delete_review":
      later(refreshPage(env, site, await deleteReview(env, user, String(args.review_id), me.admin)));
      return { deleted: args.review_id };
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
  const me: Me = { user: c.get("user")!, admin: !!c.get("access")?.admin, owner: !!c.get("access")?.owner };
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
          serverInfo: { name: "gohan", title: "Go飯", version: "0.5.0" },
          instructions:
            "Go飯 (Gohan) is a friends-only restaurant map for Japan. Verdicts are 必吃 (must eat) > 可吃 (fine) > 果腹 (fills you up) > 拉完了 (terrible). " +
            "To log a meal: search_places first to avoid duplicates, add_place with a Google Maps or Tabelog link, then add_review. " +
            "Posts can start as just photos (upload_photos → add_review with photo_ids) and get a verdict / comment later via update_review. " +
            "Places the user hasn't eaten at yet go on their 想吃 (want to eat) list: add_place with want: true, or set_want; search_places with wanted: true lists them. " +
            "Write tools answer with the place as saved, and search_places pages through whole lists: don't call get_place for each place, only to read its reviews. " +
            "Adding many places: read the Tabelog pages yourself and pass their data in add_place's tabelog, since the server can only load one page every 10 seconds. " +
            "Calls are rate limited (free hosting): avoid polling, and call whoami to see today's usage.",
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
          const data = await callTool(c.env, me, origin, params?.name, params?.arguments ?? {}, (p) => c.executionCtx.waitUntil(p));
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
  if (Number(c.req.header("content-length") ?? 0) > 6 * 1024 * 1024) {
    return c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request too large: upload photos with upload_photos" } }, 413);
  }
  setCaller("mcp", c.get("user")!.id, !!c.get("access")?.admin);
  try {
    await burst(c.env, `u:${c.get("user")!.id}`);
  } catch (e) {
    return c.json({ jsonrpc: "2.0", id: null, error: { code: -32029, message: (e as Error).message } }, 429, { "retry-after": "60" });
  }
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }
  if (Array.isArray(body)) {
    if (body.length > 10) return c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "At most 10 messages per batch" } }, 400);
    const out = (await Promise.all(body.map((m) => handleMessage(c, m)))).filter(Boolean);
    return out.length ? c.json(out) : c.body(null, 202);
  }
  const res = await handleMessage(c, body);
  return res ? c.json(res) : c.body(null, 202);
}
