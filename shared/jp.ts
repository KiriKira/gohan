/* Japanese geography shared by the Worker and the frontend. */

export interface Region {
  key: string;
  name: string;
  /** Extra search aliases (simplified Chinese, romaji…) */
  aliases: string[];
}

export const REGIONS: Region[] = [
  { key: "hokkaido", name: "北海道", aliases: ["hokkaido"] },
  { key: "tohoku", name: "東北", aliases: ["东北", "tohoku"] },
  { key: "kanto", name: "関東", aliases: ["关东", "kanto"] },
  { key: "chubu", name: "中部", aliases: ["chubu", "东海", "北陆"] },
  { key: "kansai", name: "関西", aliases: ["关西", "近畿", "kansai"] },
  { key: "chugoku", name: "中国地方", aliases: ["chugoku", "山阳", "山阴"] },
  { key: "shikoku", name: "四国", aliases: ["shikoku"] },
  { key: "kyushu", name: "九州・沖縄", aliases: ["九州", "冲绳", "kyushu", "okinawa"] },
];

/** JIS X 0401 order: index + 1 = prefecture code. */
export const PREFECTURES: { name: string; region: string; aliases: string[] }[] = [
  ["北海道", "hokkaido", "hokkaido"],
  ["青森県", "tohoku", "aomori"],
  ["岩手県", "tohoku", "iwate"],
  ["宮城県", "tohoku", "miyagi 仙台"],
  ["秋田県", "tohoku", "akita"],
  ["山形県", "tohoku", "yamagata"],
  ["福島県", "tohoku", "fukushima"],
  ["茨城県", "kanto", "ibaraki"],
  ["栃木県", "kanto", "tochigi"],
  ["群馬県", "kanto", "gunma"],
  ["埼玉県", "kanto", "saitama"],
  ["千葉県", "kanto", "chiba"],
  ["東京都", "kanto", "tokyo"],
  ["神奈川県", "kanto", "kanagawa 横滨"],
  ["新潟県", "chubu", "niigata"],
  ["富山県", "chubu", "toyama"],
  ["石川県", "chubu", "ishikawa 金泽"],
  ["福井県", "chubu", "fukui"],
  ["山梨県", "chubu", "yamanashi"],
  ["長野県", "chubu", "nagano"],
  ["岐阜県", "chubu", "gifu"],
  ["静岡県", "chubu", "shizuoka"],
  ["愛知県", "chubu", "aichi 名古屋"],
  ["三重県", "kansai", "mie"],
  ["滋賀県", "kansai", "shiga"],
  ["京都府", "kansai", "kyoto"],
  ["大阪府", "kansai", "osaka"],
  ["兵庫県", "kansai", "hyogo 神户"],
  ["奈良県", "kansai", "nara"],
  ["和歌山県", "kansai", "wakayama"],
  ["鳥取県", "chugoku", "tottori"],
  ["島根県", "chugoku", "shimane"],
  ["岡山県", "chugoku", "okayama"],
  ["広島県", "chugoku", "hiroshima"],
  ["山口県", "chugoku", "yamaguchi"],
  ["徳島県", "shikoku", "tokushima"],
  ["香川県", "shikoku", "kagawa"],
  ["愛媛県", "shikoku", "ehime"],
  ["高知県", "shikoku", "kochi"],
  ["福岡県", "kyushu", "fukuoka"],
  ["佐賀県", "kyushu", "saga"],
  ["長崎県", "kyushu", "nagasaki"],
  ["熊本県", "kyushu", "kumamoto"],
  ["大分県", "kyushu", "oita"],
  ["宮崎県", "kyushu", "miyazaki"],
  ["鹿児島県", "kyushu", "kagoshima"],
  ["沖縄県", "kyushu", "okinawa"],
].map(([name, region, aliases]) => ({ name, region, aliases: aliases.split(" ") }));

const PREF_NAMES = PREFECTURES.map((p) => p.name);

export function prefectureByCode(code: number | string) {
  return PREFECTURES[Number(code) - 1]?.name;
}

export function regionOf(prefecture: string | null | undefined) {
  const p = PREFECTURES.find((x) => x.name === prefecture);
  return p ? REGIONS.find((r) => r.key === p.region)! : null;
}

const TOKYO_WARDS = [
  "千代田区", "中央区", "港区", "新宿区", "文京区", "台東区", "墨田区", "江東区", "品川区", "目黒区", "大田区", "世田谷区",
  "渋谷区", "中野区", "杉並区", "豊島区", "北区", "荒川区", "板橋区", "練馬区", "足立区", "葛飾区", "江戸川区",
];
// Cities whose name itself contains 市
const TRICKY_CITIES = ["四日市市", "廿日市市", "野々市市"];

/** "大阪市北区" → "大阪市": the filter works on municipalities, not wards of designated cities. */
export function normalizeCity(city: string | null | undefined): string | undefined {
  if (!city) return undefined;
  const c = city.trim();
  const m = c.match(/^(.+?市).+区$/);
  return m && !TRICKY_CITIES.some((t) => c.startsWith(t)) ? m[1] : c;
}

/** Extracts prefecture + municipality from a Japanese address. */
export function parseJpAddress(address: string | null | undefined): { prefecture?: string; city?: string } {
  if (!address) return {};
  const s = address
    .replace(/^日本[、,\s]*/, "")
    .replace(/〒?\s*\d{3}-?\d{4}\s*/, "")
    .trim();
  let idx = -1;
  let prefecture: string | undefined;
  for (const name of PREF_NAMES) {
    const i = s.indexOf(name);
    if (i >= 0 && (idx < 0 || i < idx)) {
      idx = i;
      prefecture = name;
    }
  }
  if (!prefecture) return {};
  const rest = s.slice(idx + prefecture.length).trim();
  let city: string | undefined;
  if (prefecture === "東京都") city = TOKYO_WARDS.find((w) => rest.startsWith(w));
  city ??= TRICKY_CITIES.find((t) => rest.startsWith(t));
  if (!city) {
    const shi = rest.match(/^(.+?市)/);
    const gun = rest.match(/^(.+?郡)(.+?[町村])/);
    if (shi && (!gun || shi[1].length <= gun[1].length)) city = shi[1];
    else if (gun) city = gun[2];
    else city = rest.match(/^(.+?[町村区])/)?.[1];
  }
  return { prefecture, city: normalizeCity(city) };
}

/* ---------- fuzzy matching for Chinese / Japanese input ---------- */

const KANJI_TO_SIMPLIFIED: Record<string, string> = {
  東: "东", 関: "关", 島: "岛", 嶋: "岛", 岡: "冈", 広: "广", 児: "儿", 縄: "绳", 長: "长", 馬: "马", 葉: "叶",
  愛: "爱", 賀: "贺", 庫: "库", 鳥: "鸟", 徳: "德", 宮: "宫", 県: "县", 浜: "滨", 濱: "滨", 渋: "涩", 銀: "银",
  駅: "站", 麺: "面", 焼: "烧", 鍋: "锅", 飯: "饭", 蕎: "荞", 鰻: "鳗", 揚: "扬", 鶏: "鸡", 華: "华", 韓: "韩",
  餃: "饺", 楽: "乐", 気: "气", 戸: "户", 沢: "泽", 澤: "泽", 滝: "泷", 恵: "惠", 鉄: "铁", 黒: "黑", 豊: "丰",
  静: "静", 歳: "岁", 雑: "杂", 輪: "轮", 橋: "桥", 樽: "樽", 舗: "铺", 様: "样", 塩: "盐", 醤: "酱", 魚: "鱼",
  鮮: "鲜", 貝: "贝", 蟹: "蟹", 酔: "醉", 図: "图", 堀: "堀", 蔵: "藏", 園: "园", 線: "线", 門: "门", 開: "开",
  間: "间", 際: "际", 陽: "阳", 陰: "阴", 帯: "带", 頭: "头", 風: "风", 灣: "湾", 湾: "湾", 楼: "楼", 樓: "楼",
};

/** Lower-case, full-width → half-width, Japanese kanji → simplified Chinese. */
export function normalizeText(s: string): string {
  return s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[　\s・·]/g, "")
    .replace(/./gu, (ch) => KANJI_TO_SIMPLIFIED[ch] ?? ch);
}
