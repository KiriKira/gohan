import type { Env } from "./env";
import { getViewMode } from "./settings";
import type { Verdict } from "./util";
import { BROWSER_DAILY_MS } from "./links";
import { convertPreviews, PREVIEW_BATCH, PREVIEWABLE, previewKey, queuePreviews } from "./preview";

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

/** Only Telegram (link preview / Instant View) gets AVIF photos converted on demand */
const isTelegram = (req: Request) => /telegram/i.test(req.headers.get("user-agent") ?? "");

const SITE = "Go飯";
const HOME_DESC = "朋友们在日本吃过的店：🔥必吃 / 👌可吃 / 🍙果腹 / 💩拉完了";
const VERDICT: Record<Verdict, string> = { must: "🔥 必吃", ok: "👌 可吃", filler: "🍙 果腹", bad: "💩 拉完了" };
/** How long a crawler waits for photos to be converted before the page goes out without them */
const CONVERT_WAIT_MS = 7_000;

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
export async function pageResponse(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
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
      Object.assign(meta, await placeMeta(env, ctx, id, url, isTelegram(req)));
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

async function placeMeta(env: Env, ctx: ExecutionContext, id: string, url: URL, convert: boolean): Promise<Partial<Meta>> {
  const place = await env.DB.prepare(
    `SELECT id, name, genre, area, prefecture, address, google_rating, google_count, tabelog_rating, tabelog_count,
            tabelog_image, tabelog_url, google_url
     FROM places WHERE id = ?1`,
  )
    .bind(id)
    .first<Record<string, any>>();
  if (!place) return {};
  const pageUrl = new URL(`/p/${place.id}`, url).href;
  const where = [place.genre, [place.prefecture, place.area].filter(Boolean).join(" ")].filter(Boolean).join(" · ");
  const ratings = [
    place.tabelog_rating ? `食べログ ${Number(place.tabelog_rating).toFixed(2)}` : null,
    place.google_rating ? `Google ${Number(place.google_rating).toFixed(1)}` : null,
  ].filter(Boolean);

  const facts = [where, ratings.join(" · ")].filter(Boolean).join(" ｜ ");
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
      `SELECT ph.id, ph.review_id, ph.r2_key, ph.preview FROM photos ph JOIN reviews r ON r.id = ph.review_id
       WHERE r.place_id = ?1 ORDER BY r.created_at DESC, ph.position LIMIT 100`,
    ).bind(id),
  ]) as [D1Result<any>, D1Result<any>];

  // Each friend's latest verdict counts, as on the map
  const latest = new Map<number, Verdict>();
  for (const r of reviews) if (r.verdict && !latest.has(r.user_id)) latest.set(r.user_id, r.verdict);
  const counts: Record<string, number> = {};
  for (const v of latest.values()) counts[v] = (counts[v] ?? 0) + 1;
  const tally = (Object.keys(VERDICT) as Verdict[])
    .filter((v) => counts[v])
    .map((v) => `${VERDICT[v]}×${counts[v]}`)
    .join(" ");
  const quote = reviews.find((r) => r.body?.trim());
  meta.description = [
    tally,
    facts,
    quote ? `「${truncate(quote.body.trim().replace(/\s+/g, " "), 80)}」— ${quote.user_name}` : null,
  ]
    .filter(Boolean)
    .join(" ｜ ") || HOME_DESC;

  // AVIF / WebP photos are shown through their JPEG copy. When Telegram asks for the page, missing
  // copies are made: one batch now (waited for briefly), the rest queued for the hourly cron.
  const pending = convert ? photos.filter((p) => !PREVIEWABLE.test(p.r2_key) && (p.preview === 0 || p.preview === 3)) : [];
  if (pending.length) {
    const job = convertPreviews(env, pending, BROWSER_DAILY_MS);
    const later = pending.slice(PREVIEW_BATCH).filter((p) => p.preview === 0);
    ctx.waitUntil(
      Promise.all([job, later.length ? queuePreviews(env, later.map((p) => p.id)) : null]).catch((e) => console.error("preview", e)),
    );
    const done = await Promise.race([job.catch(() => [] as string[]), new Promise<string[]>((r) => setTimeout(() => r([]), CONVERT_WAIT_MS))]);
    for (const p of photos) if (done.includes(p.id)) p.preview = 1;
  }

  const photoUrl = (key: string) => new URL(`/photos/${key.split("/").map(encodeURIComponent).join("/")}`, url).href;
  const shareable = (p: any): string | null =>
    PREVIEWABLE.test(p.r2_key) ? photoUrl(p.r2_key) : p.preview === 1 ? photoUrl(previewKey(p.r2_key)) : null;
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
      // Photos without a JPEG copy yet (Instant View can't load AVIF) become a link to the site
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
