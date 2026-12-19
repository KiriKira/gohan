import type { Env } from "./env";
import { getViewMode } from "./settings";
import { VERDICT_BADGE as VERDICT, type Verdict } from "./util";
import { COMPATIBLE } from "./alt";

/*
 * Link previews (Open Graph) for Telegram, Discord, iMessage & co.
 *
 * The site is a single-page app, so `/` and `/p/:id` are plain index.html. Link-preview crawlers
 * don't run JavaScript: for them (and only them, picked by User-Agent) the Worker fills in the
 * page's og:* tags, and on a place page also renders the place and its reviews as HTML (hidden,
 * outside the app's root) for Telegram Instant View. Browsers get the static file as before,
 * without touching D1.
 *
 * Privacy: in "members" mode a preview only shows what is public anyway (name, area, genre,
 * Tabelog / Google ratings and Tabelog's photo); friends' verdicts, reviews and photos are only
 * shown when the site is in "public" mode.
 */

const CRAWLER =
  /bot\b|bot\/|crawler|spider|facebookexternalhit|embedly|whatsapp|line-poker|skypeuripreview|vkshare|pinterest|slack|discord|telegram|preview/i;

export function isCrawler(req: Request): boolean {
  return CRAWLER.test(req.headers.get("user-agent") ?? "");
}


const SITE = "Go飯";
const HOME_DESC = "朋友们在日本吃过的店：🔥必吃 / 👌可吃 / 🍙果腹 / 💩拉完了";

interface Meta {
  title: string;
  description: string;
  image: string;
  url: string;
  type: "website" | "article";
  /** Rendered for Instant View, public mode only */
  article?: string;
}

/** Serves `/` and `/p/:id`. */
export async function pageResponse(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const shell = await env.ASSETS.fetch(new Request(new URL("/", url), req));
  if (!isCrawler(req) || req.method !== "GET" || !shell.headers.get("content-type")?.includes("text/html")) return shell;

  const meta: Meta = {
    title: SITE,
    description: HOME_DESC,
    image: new URL("/og.png", url).href,
    url: new URL("/", url).href,
    type: "website",
  };
  const id = url.pathname.match(/^\/p\/([\w-]{1,40})\/?$/)?.[1];
  if (id) {
    try {
      Object.assign(meta, await placeMeta(env, id, url));
    } catch (e) {
      console.error("og", e);
    }
  }

  const set = (content: string) => ({ element: (el: Element) => void el.setAttribute("content", content) });
  let rewriter = new HTMLRewriter()
    .on("title", { element: (el) => void el.setInnerContent(meta.title === SITE ? SITE : `${meta.title} · ${SITE}`) })
    .on('meta[name="description"]', set(meta.description))
    .on('meta[property="og:title"]', set(meta.title))
    .on('meta[property="og:description"]', set(meta.description))
    .on('meta[property="og:image"]', set(meta.image))
    .on('meta[property="og:url"]', set(meta.url))
    .on('meta[property="og:type"]', set(meta.type))
    .on("head", { element: (el) => void el.append(`<link rel="canonical" href="${esc(meta.url)}">`, { html: true }) });
  if (meta.article) {
    const html = meta.article;
    rewriter = rewriter.on("body", { element: (el) => void el.append(html, { html: true }) });
  }
  const res = rewriter.transform(shell);
  const headers = new Headers(res.headers);
  headers.delete("etag");
  headers.set("cache-control", "public, max-age=300");
  headers.set("vary", "user-agent");
  return new Response(res.body, { status: 200, headers });
}

/** "拉面 · 東京都 渋谷 ｜ 食べログ 3.58 · Google 4.1" */
export function placeFacts(place: Record<string, any>): string {
  const where = [place.genre, [place.prefecture, place.area].filter(Boolean).join(" ")].filter(Boolean).join(" · ");
  const ratings = [
    place.tabelog_rating ? `食べログ ${Number(place.tabelog_rating).toFixed(2)}` : null,
    place.google_rating ? `Google ${Number(place.google_rating).toFixed(1)}` : null,
  ].filter(Boolean);
  return [where, ratings.join(" · ")].filter(Boolean).join(" ｜ ");
}

/** "🔥 必吃×2 👌 可吃×1": each friend's latest verdict counts, as on the map. Reviews newest first. */
export function verdictTally(reviews: { user_id: number; verdict: Verdict | null }[]): string {
  const latest = new Map<number, Verdict>();
  // 网络来源 (negative ids) don't count: they aren't friends
  for (const r of reviews) if (r.verdict && r.user_id > 0 && !latest.has(r.user_id)) latest.set(r.user_id, r.verdict);
  const counts: Record<string, number> = {};
  for (const v of latest.values()) counts[v] = (counts[v] ?? 0) + 1;
  return (Object.keys(VERDICT) as Verdict[])
    .filter((v) => counts[v])
    .map((v) => `${VERDICT[v]}×${counts[v]}`)
    .join(" ");
}

async function placeMeta(env: Env, id: string, url: URL): Promise<Partial<Meta>> {
  const place = await env.DB.prepare(
    `SELECT id, name, genre, area, prefecture, address, google_rating, google_count, tabelog_rating, tabelog_count,
            tabelog_image, tabelog_url, google_url
     FROM places WHERE id = ?1`,
  )
    .bind(id)
    .first<Record<string, any>>();
  if (!place) return {};
  const pageUrl = new URL(`/p/${place.id}`, url).href;
  const facts = placeFacts(place);
  const meta: Partial<Meta> = { title: place.name, url: pageUrl, type: "article", description: facts || HOME_DESC };
  if (place.tabelog_image) meta.image = place.tabelog_image;

  if ((await getViewMode(env)) !== "public") return meta;

  // Public mode: friends' verdicts, the latest words and photos
  const [{ results: reviews }, { results: photos }] = await env.DB.batch([
    env.DB.prepare(
      `SELECT r.id, r.user_id, r.verdict, r.body, r.created_at, u.name AS user_name
       FROM reviews r JOIN users u ON u.id = r.user_id WHERE r.place_id = ?1 ORDER BY r.created_at DESC LIMIT 50`,
    ).bind(id),
    env.DB.prepare(
      `SELECT ph.review_id, ph.r2_key, ph.alt_key FROM photos ph JOIN reviews r ON r.id = ph.review_id
       WHERE r.place_id = ?1 ORDER BY r.created_at DESC, ph.position LIMIT 100`,
    ).bind(id),
  ]) as [D1Result<any>, D1Result<any>];

  const tally = verdictTally(reviews);
  const quote = reviews.find((r) => r.body?.trim());
  meta.description = [
    tally,
    facts,
    quote ? `「${truncate(quote.body.trim().replace(/\s+/g, " "), 80)}」— ${quote.user_name}` : null,
  ]
    .filter(Boolean)
    .join(" ｜ ") || HOME_DESC;

  const photoUrl = (key: string) => new URL(`/photos/${key.split("/").map(encodeURIComponent).join("/")}`, url).href;
  // Telegram can't show AVIF: those go through their WebP copy, or become a link until it exists
  const shareable = (p: any): string | null =>
    COMPATIBLE.test(p.r2_key) ? photoUrl(p.r2_key) : p.alt_key ? photoUrl(p.alt_key) : null;
  if (!meta.image) {
    const first = photos.map(shareable).find(Boolean);
    if (first) meta.image = first;
  }

  const byReview = new Map<string, (string | null)[]>();
  for (const p of photos) byReview.set(p.review_id, [...(byReview.get(p.review_id) ?? []), shareable(p)]);
  meta.article = renderArticle(place, meta.image, [tally, facts].filter(Boolean).join(" ｜ "), reviews, byReview, pageUrl);
  return meta;
}

/*
 * Plain HTML for Telegram Instant View. Kept out of #root and hidden, so the app never shows it;
 * an Instant View template picks it up with `//article[@id="gohan-iv"]` (see README).
 */
function renderArticle(
  place: Record<string, any>,
  image: string | undefined,
  summary: string,
  reviews: any[],
  photos: Map<string, (string | null)[]>,
  pageUrl: string,
): string {
  const day = (s: number) => new Date(s * 1000).toISOString().slice(0, 10);
  const links = [
    place.tabelog_url ? `<a href="${esc(place.tabelog_url)}">食べログ</a>` : "",
    place.google_url ? `<a href="${esc(place.google_url)}">Google Maps</a>` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const items = reviews
    .map((r) => {
      // Photos without a WebP copy yet (Instant View can't load AVIF) become a link to the site
      const all = photos.get(r.id) ?? [];
      const shown = all.filter((src): src is string => !!src);
      const hidden = all.length - shown.length;
      const imgs =
        shown.map((src) => `<figure><img src="${esc(src)}"></figure>`).join("") +
        (hidden ? `<p><a href="${esc(pageUrl)}">📷 ${shown.length ? "还有 " : ""}${hidden} 张照片，在 Go飯 上看</a></p>` : "");
      const head = [r.verdict ? VERDICT[r.verdict as Verdict] : "", esc(r.user_name), day(r.created_at)].filter(Boolean).join(" · ");
      const body = r.body?.trim() ? esc(r.body.trim()).replace(/\n/g, "<br>") : "";
      return `<section class="review"><h3>${head}</h3>${body ? `<p>${body}</p>` : ""}${imgs}</section>`;
    })
    .join("");
  return (
    `<article id="gohan-iv" hidden>` +
    `<h1>${esc(place.name)}</h1>` +
    `<address>${esc(SITE)}</address>` +
    (image ? `<figure class="cover"><img src="${esc(image)}"></figure>` : "") +
    (summary ? `<p class="summary">${esc(summary)}</p>` : "") +
    (place.address ? `<p class="address">📍 ${esc(place.address)}</p>` : "") +
    (links ? `<p class="links">${links}</p>` : "") +
    (reviews.length ? `<h2>点评（${reviews.length}）</h2>${items}` : "") +
    `</article>`
  );
}

function truncate(s: string, n: number) {
  const chars = [...s];
  return chars.length > n ? `${chars.slice(0, n).join("")}…` : s;
}

function esc(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
