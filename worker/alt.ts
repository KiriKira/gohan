import type { Env } from "./env";
import { BrowserSkipped, browserAction } from "./browser";

/*
 * WebP copies of AVIF photos, for browsers without AVIF (iOS < 16, old desktops) and for
 * Telegram link previews / Instant View, which can't show AVIF either.
 *
 * The web app uploads the copy together with the photo. Photos sent by agents (MCP, upload links)
 * come alone: the hourly cron converts those in Browser Run's Chrome, since Workers can't decode
 * AVIF within the free plan's CPU limit and Cloudflare Images only takes AVIF on Enterprise.
 * One quick action takes a few photos as data URLs, draws each on a canvas and returns WebP.
 */

/** Formats every browser and crawler can show as they are */
export const COMPATIBLE = /\.(jpe?g|png|gif|webp)$/i;
export const needsAlt = (key: string) => /\.avif$/i.test(key);
export const altKey = (key: string) => `alt/${key.replace(/\.\w+$/, "")}.webp`;

/** Base64 in and out costs Worker CPU time (10 ms per invocation on the free plan): stay small */
const BATCH = 4;

const SCRIPT = `(async () => {
  const out = {};
  for (const im of [...document.images]) {
    try {
      await im.decode();
      const c = document.createElement("canvas");
      c.width = im.naturalWidth;
      c.height = im.naturalHeight;
      c.getContext("2d").drawImage(im, 0, 0);
      out[im.dataset.id] = c.toDataURL("image/webp", 0.8).split(",")[1];
    } catch (e) {
      out[im.dataset.id] = null;
    }
  }
  const pre = document.createElement("pre");
  pre.id = "out";
  pre.textContent = JSON.stringify(out);
  document.body.replaceChildren(pre);
})();`;

interface Pending {
  id: string;
  r2_key: string;
}

async function setAlt(env: Env, id: string, key: string) {
  await env.DB.batch([
    env.DB.prepare("UPDATE photos SET alt_key = ?1 WHERE id = ?2").bind(key, id),
    // The cached list and page don't know the copy yet (see touch() in service.ts)
    env.DB.prepare("INSERT INTO changes (place_id) SELECT r.place_id FROM photos ph JOIN reviews r ON r.id = ph.review_id WHERE ph.id = ?1").bind(id),
  ]);
}

/** Returns the ids of the photos that got a copy. */
async function convert(env: Env, todo: Pending[]): Promise<string[]> {
  const imgs: string[] = [];
  for (const p of todo) {
    const obj = await env.PHOTOS.get(p.r2_key);
    if (!obj) {
      await setAlt(env, p.id, "");
      continue;
    }
    const b64 = Buffer.from(await obj.arrayBuffer()).toString("base64");
    imgs.push(`<img data-id="${p.id}" src="data:${obj.httpMetadata?.contentType ?? "image/avif"};base64,${b64}">`);
  }
  if (!imgs.length) return [];

  const res = await browserAction(env, "content", {
    html: `<!doctype html><body>${imgs.join("")}<script>${SCRIPT}</script></body>`,
    waitForSelector: { selector: "#out", timeout: 20_000 },
  }).catch((e) => {
    if (e instanceof BrowserSkipped) return null;
    throw e;
  });
  if (!res) return [];
  const data = (await res.json()) as { success: boolean; result?: string };
  const json = data.result?.match(/<pre id="out">([^<]*)<\/pre>/)?.[1];
  if (!json) {
    console.warn("alt: no result");
    return [];
  }
  const out = JSON.parse(json.replace(/&quot;/g, '"').replace(/&amp;/g, "&")) as Record<string, string | null>;
  const done: string[] = [];
  for (const p of todo) {
    if (!(p.id in out)) continue;
    const webp = out[p.id];
    if (!webp) {
      await setAlt(env, p.id, "");
      continue;
    }
    const key = altKey(p.r2_key);
    await env.PHOTOS.put(key, Buffer.from(webp, "base64"), {
      httpMetadata: { contentType: "image/webp", cacheControl: "public, max-age=31536000, immutable" },
    });
    await setAlt(env, p.id, key);
    done.push(p.id);
  }
  return done;
}

/** Cron: one batch of AVIF photos in posts that have no copy yet, newest first. Returns the converted ids. */
export async function backfillAlts(env: Env): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT id, r2_key FROM photos WHERE review_id IS NOT NULL AND alt_key IS NULL AND lower(r2_key) LIKE '%.avif'
     ORDER BY created_at DESC LIMIT ?1`,
  )
    .bind(BATCH)
    .all<Pending>();
  if (!results.length) return [];
  const done = await convert(env, results);
  console.log("alt backfill", done.length, "of", results.length);
  return done;
}
