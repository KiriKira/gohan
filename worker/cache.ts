/* Small shared cache (Cache API, per data centre). The entries can't be requested from outside. */

const CACHE_ORIGIN = "https://cache.gohan.internal/";
const cache = () => caches.open("gohan");

export async function cacheGet<T>(key: string): Promise<T | null> {
  try {
    const hit = await (await cache()).match(CACHE_ORIGIN + encodeURIComponent(key));
    return hit ? ((await hit.json()) as T) : null;
  } catch {
    return null;
  }
}

export async function cachePut(key: string, value: unknown, ttlSeconds: number) {
  try {
    await (await cache()).put(
      CACHE_ORIGIN + encodeURIComponent(key),
      new Response(JSON.stringify(value), {
        headers: { "content-type": "application/json", "cache-control": `max-age=${ttlSeconds}` },
      }),
    );
  } catch (e) {
    console.warn("cache put", e);
  }
}
