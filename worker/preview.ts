import type { Env } from "./env";
import { browserAction } from "./links";

/*
 * JPEG copies of photos for link previews and Telegram Instant View, which can't show AVIF.
 *
 * Workers can't decode AVIF within the free plan's CPU limit, and Cloudflare Images only takes
 * AVIF input on Enterprise, so the conversion runs in Browser Run's Chrome: one quick action takes
 * a batch of photos as data URLs, draws each on a canvas and hands back JPEGs. Copies are stored
 * next to the originals in R2 (jpg/<key>.jpg) and kept for good, so each photo is converted once.
 * Only photos Telegram actually asks for are converted (see og.ts); nothing is converted ahead.
 */

/** Formats every crawler can show as they are */
export const PREVIEWABLE = /\.(jpe?g|png|gif)$/i;
export const previewKey = (key: string) => `jpg/${key}.jpg`;

/** Batch size: base64 in and out costs Worker CPU time (10 ms per request on the free plan) */
export const PREVIEW_BATCH = 4;
const MAX_EDGE = 1280;

const SCRIPT = `(async () => {
  const out = {};
  for (const im of [...document.images]) {
    try {
      await im.decode();
      const s = Math.min(1, ${MAX_EDGE} / Math.max(im.naturalWidth, im.naturalHeight));
      const c = document.createElement("canvas");
      c.width = Math.round(im.naturalWidth * s);
      c.height = Math.round(im.naturalHeight * s);
      c.getContext("2d").drawImage(im, 0, 0, c.width, c.height);
      out[im.dataset.id] = [c.toDataURL("image/jpeg", 0.82).split(",")[1], c.width, c.height];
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

/**
 * Converts up to one batch of the given photos (those still without a copy).
 * Returns the ids that now have a JPEG copy.
 */
export async function convertPreviews(env: Env, photos: Pending[], budgetMs: number): Promise<string[]> {
  const todo = photos.slice(0, PREVIEW_BATCH);
  if (!todo.length || !env.BROWSER) return [];
  const objects = await Promise.all(todo.map((p) => env.PHOTOS.get(p.r2_key)));
  const imgs: string[] = [];
  const missing: string[] = [];
  for (let i = 0; i < todo.length; i++) {
    const obj = objects[i];
    if (!obj) {
      missing.push(todo[i].id);
      continue;
    }
    const type = obj.httpMetadata?.contentType ?? "image/avif";
    const b64 = Buffer.from(await obj.arrayBuffer()).toString("base64");
    imgs.push(`<img data-id="${todo[i].id}" src="data:${type};base64,${b64}">`);
  }
  if (missing.length) await mark(env, missing, 2);
  if (!imgs.length) return [];

  const res = await browserAction(env, budgetMs, "content", {
    html: `<!doctype html><body>${imgs.join("")}<script>${SCRIPT}</script></body>`,
    waitForSelector: { selector: "#out", timeout: 20_000 },
    cacheTTL: 0,
  });
  if (!res) return [];
  const data = (await res.json()) as { success: boolean; result?: string };
  const json = data.result?.match(/<pre id="out">([^<]*)<\/pre>/)?.[1];
  if (!json) {
    console.warn("preview: no result");
    return [];
  }
  const out = JSON.parse(json.replace(/&quot;/g, '"').replace(/&amp;/g, "&")) as Record<string, [string, number, number] | null>;

  const done: string[] = [];
  const failed: string[] = [];
  await Promise.all(
    todo.map(async (p) => {
      if (!(p.id in out)) return; // wasn't sent (missing original)
      const r = out[p.id];
      if (!r) return void failed.push(p.id);
      await env.PHOTOS.put(previewKey(p.r2_key), Buffer.from(r[0], "base64"), {
        httpMetadata: { contentType: "image/jpeg", cacheControl: "public, max-age=31536000, immutable" },
      });
      done.push(p.id);
    }),
  );
  if (done.length) await mark(env, done, 1);
  if (failed.length) await mark(env, failed, 2);
  return done;
}

async function mark(env: Env, ids: string[], value: 1 | 2 | 3) {
  await env.DB.prepare(`UPDATE photos SET preview = ?1 WHERE id IN (${ids.map((_, i) => `?${i + 2}`).join(",")})`)
    .bind(value, ...ids)
    .run();
}

/** Photos Telegram asked for that didn't fit in the first batch: the cron converts them. */
export const queuePreviews = (env: Env, ids: string[]) => mark(env, ids, 3);

/** Cron: one batch of the queued photos per run. */
export async function backfillPreviews(env: Env, budgetMs: number) {
  const { results } = await env.DB.prepare("SELECT id, r2_key FROM photos WHERE preview = 3 ORDER BY created_at DESC LIMIT ?1")
    .bind(PREVIEW_BATCH)
    .all<Pending>();
  if (results.length) console.log("preview backfill", (await convertPreviews(env, results, budgetMs)).length, "of", results.length);
}
