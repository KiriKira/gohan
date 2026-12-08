/// <reference lib="webworker" />
/*
 * Photo encoder, off the main thread: decode (EXIF orientation applied, metadata incl. GPS
 * dropped), downscale, encode AVIF with libavif (WASM, single-threaded: the site isn't
 * cross-origin isolated, which threads would need), plus a WebP copy for browsers without AVIF.
 * Loaded only when someone adds photos.
 */
import factory from "@jsquash/avif/codec/enc/avif_enc.js";
import wasmUrl from "@jsquash/avif/codec/enc/avif_enc.wasm?url";
import { defaultOptions } from "@jsquash/avif/meta.js";

export interface EncodeRequest {
  id: number;
  file: Blob;
  maxEdge: number;
}
export type EncodeResponse =
  | { id: number; blob: Blob; alt?: Blob; width: number; height: number }
  | { id: number; error: string };

type AvifModule = { encode(data: BufferSource, w: number, h: number, opts: typeof defaultOptions): Uint8Array | null };
let mod: Promise<AvifModule> | null = null;

self.onmessage = async (e: MessageEvent<EncodeRequest>) => {
  const { id, file, maxEdge } = e.data;
  try {
    mod ??= (factory as unknown as (o: object) => Promise<AvifModule>)({ noInitialRun: true, locateFile: () => wasmUrl });
    const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
    const scale = Math.min(1, maxEdge / Math.max(bmp.width, bmp.height));
    const width = Math.round(bmp.width * scale);
    const height = Math.round(bmp.height * scale);
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(bmp, 0, 0, width, height);
    bmp.close();
    // WebP copy for browsers without AVIF (and Telegram); Safari can't encode WebP, the server's cron makes it then
    const alt = await canvas.convertToBlob({ type: "image/webp", quality: 0.8 }).catch(() => null);
    const pixels = ctx.getImageData(0, 0, width, height);
    const out = (await mod).encode(new Uint8Array(pixels.data.buffer), width, height, {
      ...defaultOptions,
      // ~same look as WebP q84 at roughly half the size; speed 7 keeps a 12 MP photo to a few seconds
      quality: 60,
      speed: 7,
      subsample: 1,
    });
    if (!out) throw new Error("AVIF encoding failed");
    (self as DedicatedWorkerGlobalScope).postMessage({
      id,
      blob: new Blob([out as BlobPart], { type: "image/avif" }),
      alt: alt?.type === "image/webp" ? alt : undefined,
      width,
      height,
    } satisfies EncodeResponse);
  } catch (err) {
    (self as DedicatedWorkerGlobalScope).postMessage({ id, error: String(err) } satisfies EncodeResponse);
  }
};
