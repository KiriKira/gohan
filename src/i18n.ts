/*
 * UI language: 中文 (source), 日本語, English.
 *
 * Source strings are the Chinese text itself: t("记一家店") looks it up in the ja / en
 * dictionaries and falls back to the Chinese when a translation is missing. Placeholders
 * use {name}: t("{n} 家", { n: 3 }). The language is fixed for a page load; switching
 * reloads the page so that everything (map labels included) follows.
 */
import { PREFECTURES, REGIONS } from "../shared/jp";
import { EN, JA } from "./i18n-dict";

export type Lang = "zh" | "ja" | "en";
export const LANGS: { key: Lang; label: string }[] = [
  { key: "zh", label: "中文" },
  { key: "ja", label: "日本語" },
  { key: "en", label: "English" },
];

const STORE_KEY = "gohan.lang";

function detect(): Lang {
  try {
    const saved = localStorage.getItem(STORE_KEY);
    if (saved === "zh" || saved === "ja" || saved === "en") return saved;
  } catch {
    /* private mode */
  }
  for (const l of navigator.languages ?? [navigator.language]) {
    const s = l.toLowerCase();
    if (s.startsWith("zh")) return "zh";
    if (s.startsWith("ja")) return "ja";
    if (s.startsWith("en")) return "en";
  }
  return "en";
}

const current: Lang = detect();
const DICT: Record<Lang, Record<string, string> | null> = { zh: null, ja: JA, en: EN };

export const lang = () => current;
/** BCP 47 tag for Intl formatting and <html lang> */
export const locale = () => ({ zh: "zh-CN", ja: "ja-JP", en: "en" })[current];

// The Worker reads this cookie for pages it renders itself (e.g. the login error page)
document.documentElement.lang = locale();
document.cookie = `lang=${current}; path=/; max-age=31536000; samesite=lax`;

export function setLang(l: Lang) {
  if (l === current) return;
  try {
    localStorage.setItem(STORE_KEY, l);
  } catch {
    /* ignore */
  }
  document.cookie = `lang=${l}; path=/; max-age=31536000; samesite=lax`;
  location.reload();
}

export function t(src: string, vars?: Record<string, string | number>): string {
  const dict = DICT[current];
  // Singular forms live under "<key>#one" (only English needs them)
  let s = (vars?.n === 1 && dict?.[`${src}#one`]) || dict?.[src] || src;
  if (vars) s = s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
  return s;
}

/* Place names: Japanese script reads fine in Chinese and Japanese; English gets romaji for
   regions and prefectures (municipalities stay as they are). */
const REGION_EN: Record<string, string> = {
  hokkaido: "Hokkaido",
  tohoku: "Tohoku",
  kanto: "Kanto",
  chubu: "Chubu",
  kansai: "Kansai",
  chugoku: "Chugoku",
  shikoku: "Shikoku",
  kyushu: "Kyushu & Okinawa",
};

export function areaName(name: string): string;
export function areaName(name: string | null | undefined): string | null | undefined;
export function areaName(name: string | null | undefined) {
  if (current !== "en" || !name) return name;
  const r = REGIONS.find((x) => x.name === name);
  if (r) return REGION_EN[r.key] ?? name;
  const p = PREFECTURES.find((x) => x.name === name);
  if (p) return p.aliases[0].charAt(0).toUpperCase() + p.aliases[0].slice(1);
  return name;
}
