import { normalizeCity, parseJpAddress, prefectureByCode } from "../shared/jp";

/*
 * Reverse geocoding for places that have coordinates but no usable address (manual pins).
 * Uses OpenStreetMap Nominatim: free, no key, max ~1 request/second — we only call it
 * when adding such a place and when back-filling, so volume stays tiny.
 */

export interface JpArea {
  prefecture?: string;
  city?: string;
  address?: string;
}

export async function reverseGeocode(lat: number, lng: number): Promise<JpArea> {
  const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=14&addressdetails=1&accept-language=ja&lat=${lat}&lon=${lng}`;
  try {
    const res = await fetch(url, { headers: { "user-agent": "gohan-self-hosted/1.0 (restaurant map)" } });
    if (!res.ok) return {};
    const data = (await res.json()) as { display_name?: string; address?: Record<string, string> };
    const a = data.address ?? {};
    const iso = a["ISO3166-2-lvl4"]?.match(/^JP-(\d{2})$/)?.[1];
    const prefecture = (iso && prefectureByCode(iso)) || a.province || a.state;
    const city = normalizeCity(a.city ?? a.town ?? a.village ?? a.municipality);
    // display_name is "…, 新宿区, 東京都, 160-0023, 日本": reverse it into a Japanese-order address
    const address = data.display_name
      ?.split(/,\s*/)
      .filter((p) => p !== "日本" && !/^\d{3}-?\d{4}$/.test(p))
      .reverse()
      .join("");
    const parsed = parseJpAddress(address);
    return { prefecture: prefecture ?? parsed.prefecture, city: city ?? parsed.city, address };
  } catch (e) {
    console.warn("reverse geocode failed", e);
    return {};
  }
}
