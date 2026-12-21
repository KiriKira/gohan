import { normalizeText } from "../shared/jp";

/*
 * Tabelog-style genre taxonomy (大ジャンル › ジャンル). A place's free-text genre
 * (from Tabelog's servesCuisine, Google's type name or typed by hand) is matched by keywords.
 */

export interface Genre {
  key: string;
  name: string;
  keywords: string[];
  /** Chinese / English search aliases */
  aliases?: string[];
  exclude?: string[];
}
export interface GenreGroup {
  key: string;
  name: string;
  emoji: string;
  aliases?: string[];
  genres: Genre[];
}

const g = (key: string, name: string, keywords: string[], aliases: string[] = [], exclude?: string[]): Genre => ({
  key,
  name,
  keywords: [name, ...keywords],
  aliases,
  exclude,
});

export const GENRE_GROUPS: GenreGroup[] = [
  {
    key: "washoku",
    name: "和食",
    emoji: "🍣",
    aliases: ["日料", "日本菜"],
    genres: [
      g("nihon", "日本料理", ["和食", "割烹", "懐石", "会席", "料亭", "小料理"], ["日料", "怀石", "割烹"]),
      g("sushi", "寿司", ["鮨", "すし", "回転寿司"], ["sushi"]),
      g("kaisen", "海鮮", ["魚介", "シーフード", "海鮮丼", "かに", "ふぐ"], ["海鲜", "螃蟹", "河豚"]),
      g("tempura", "天ぷら", ["天麩羅", "天丼"], ["天妇罗"]),
      g("tonkatsu", "とんかつ", ["豚カツ", "かつ丼", "串揚げ", "串カツ"], ["炸猪排", "炸串"]),
      g("yakitori", "焼き鳥", ["焼鳥", "やきとり", "鶏料理"], ["烤鸡串", "鸡肉串"]),
      g("unagi", "うなぎ", ["鰻", "ひつまぶし"], ["鳗鱼"]),
      g("udon", "うどん", ["讃岐"], ["乌冬"]),
      g("don", "丼・定食", ["丼", "定食", "食堂", "牛丼", "親子丼", "おにぎり"], ["盖饭", "定食", "饭团"], ["天丼", "海鮮丼", "かつ丼"]),
      g("konamon", "お好み焼き・たこ焼き", ["お好み焼き", "もんじゃ", "たこ焼き", "鉄板焼"], ["大阪烧", "章鱼烧", "文字烧", "铁板烧"]),
      g("shabu", "しゃぶしゃぶ・すき焼き", ["しゃぶしゃぶ", "すき焼き"], ["涮涮锅", "寿喜烧"]),
      g("kyodo", "郷土料理", ["おでん", "沖縄料理", "郷土"], ["关东煮", "乡土菜"]),
    ],
  },
  {
    key: "ramen",
    name: "ラーメン・そば",
    emoji: "🍜",
    aliases: ["拉面", "ramen", "荞麦"],
    genres: [
      g("ramen", "ラーメン", ["らーめん", "拉麺", "中華そば", "ラーメン屋"], ["拉面", "ramen"]),
      g("tsukemen", "つけ麺", ["つけめん"], ["沾面"]),
      g("mazesoba", "まぜそば・油そば", ["まぜそば", "油そば", "汁なし"], ["拌面", "油面"]),
      g("tantan", "担々麺", ["坦々麺", "担担麺"], ["担担面"]),
      g("soba", "そば", ["蕎麦"], ["荞麦"], ["中華そば", "油そば", "まぜそば", "焼きそば"]),
    ],
  },
  {
    key: "yakiniku",
    name: "焼肉・鍋",
    emoji: "🥩",
    aliases: ["烤肉", "火锅"],
    genres: [
      g("yakiniku", "焼肉", ["焼き肉", "焼肉店"], ["烤肉", "yakiniku"]),
      g("horumon", "ホルモン", ["もつ焼き", "もつ"], ["内脏", "烤内脏"], ["もつ鍋"]),
      g("jingisukan", "ジンギスカン", ["羊肉"], ["成吉思汗", "烤羊肉"]),
      g("nabe", "鍋", ["もつ鍋", "水炊き", "ちゃんこ", "火鍋"], ["火锅", "锅"]),
    ],
  },
  {
    key: "yoshoku",
    name: "洋食・西洋料理",
    emoji: "🍝",
    aliases: ["西餐"],
    genres: [
      g("yoshoku", "洋食", ["ハンバーグ", "オムライス", "グリル"], ["洋食", "汉堡排", "蛋包饭"]),
      g("steak", "ステーキ", ["ステーキハウス", "鉄板"], ["牛排"]),
      g("french", "フレンチ", ["フランス料理", "ビストロ"], ["法餐", "法国菜"]),
      g("italian", "イタリアン", ["イタリア料理", "パスタ", "ピザ", "ピッツァ", "トラットリア"], ["意大利", "意面", "披萨"]),
      g("spanish", "スペイン料理", ["スペイン", "バル"], ["西班牙"]),
      g("burger", "ハンバーガー", ["バーガー"], ["汉堡"]),
      g("innovative", "イノベーティブ", ["創作料理", "フュージョン"], ["创意菜", "融合菜"]),
    ],
  },
  {
    key: "chuka",
    name: "中華",
    emoji: "🥟",
    aliases: ["中餐", "中国菜"],
    genres: [
      g("chuka", "中華料理", ["中国料理", "四川", "広東", "上海", "台湾", "中華"], ["中餐", "中华", "川菜", "粤菜"], ["中華そば"]),
      g("gyoza", "餃子", ["ぎょうざ", "ギョーザ"], ["饺子", "煎饺"]),
      g("dimsum", "点心・飲茶", ["点心", "飲茶", "小籠包"], ["早茶", "小笼包"]),
    ],
  },
  {
    key: "asian",
    name: "アジア・エスニック",
    emoji: "🍛",
    aliases: ["东南亚", "民族料理"],
    genres: [
      g("korean", "韓国料理", ["韓国", "サムギョプサル", "冷麺"], ["韩国", "韩餐", "烤五花"]),
      g("thai", "タイ料理", ["タイ"], ["泰国", "泰餐"]),
      g("vietnam", "ベトナム料理", ["ベトナム", "フォー"], ["越南", "河粉"]),
      g("indian", "インド料理", ["インド", "ネパール", "スリランカ"], ["印度", "尼泊尔"]),
      g("curry", "カレー", ["スープカレー", "カレー店"], ["咖喱"]),
    ],
  },
  {
    key: "izakaya",
    name: "居酒屋・バー",
    emoji: "🍺",
    aliases: ["喝酒"],
    genres: [
      g("izakaya", "居酒屋", ["立ち飲み", "酒場", "大衆酒場", "立呑"], ["居酒屋", "立饮"]),
      g("bar", "バー", ["ダイニングバー", "ワインバー", "ビアバー", "日本酒バー"], ["酒吧", "bar"], ["ハンバーガー", "バーガー", "ハンバーグ"]),
    ],
  },
  {
    key: "cafe",
    name: "カフェ・スイーツ",
    emoji: "☕",
    aliases: ["甜品", "咖啡"],
    genres: [
      g("cafe", "カフェ", ["喫茶店", "喫茶", "コーヒー", "珈琲"], ["咖啡", "咖啡馆", "cafe"]),
      g("bakery", "パン", ["ベーカリー", "サンドイッチ"], ["面包", "三明治"]),
      g("sweets", "スイーツ", ["ケーキ", "パフェ", "和菓子", "甘味", "かき氷", "ジェラート", "アイス", "ドーナツ", "チョコレート", "洋菓子"], ["甜品", "甜点", "蛋糕", "冰淇淋"]),
    ],
  },
];

const ALL = GENRE_GROUPS.flatMap((grp) => grp.genres.map((gen) => ({ grp, gen })));
const NORM = new Map(ALL.map(({ gen }) => [gen.key, { kw: gen.keywords.map(normalizeText), ex: (gen.exclude ?? []).map(normalizeText) }]));

const cache = new Map<string, Set<string>>();
/** Genre keys (e.g. "ramen", "tsukemen") matching a place's genre text. */
export function genresOf(text: string | null | undefined): Set<string> {
  const key = text ?? "";
  let out = cache.get(key);
  if (out) return out;
  out = new Set();
  if (text) {
    const t = normalizeText(text);
    for (const { gen } of ALL) {
      const n = NORM.get(gen.key)!;
      if (n.kw.some((k) => t.includes(k))) {
        // Excluded phrases ("中華そば" isn't 中華料理): only skip when the match came from them
        const stripped = n.ex.reduce((s, e) => s.split(e).join(""), t);
        if (n.kw.some((k) => stripped.includes(k))) out.add(gen.key);
      }
    }
  }
  cache.set(key, out);
  return out;
}

export function groupOfGenre(key: string) {
  return GENRE_GROUPS.find((grp) => grp.genres.some((x) => x.key === key))!;
}

export function genreByKey(key: string) {
  return ALL.find(({ gen }) => gen.key === key)?.gen;
}

/** Map pin icon per genre: finer than the group emoji (焼き鳥 isn't 🍣). */
const GENRE_EMOJI: Record<string, string> = {
  nihon: "🍱", sushi: "🍣", kaisen: "🦐", tempura: "🍤", tonkatsu: "🐷", yakitori: "🍢", unagi: "🐟",
  soba: "🥢", udon: "🥢", don: "🍚", konamon: "🐙", shabu: "🍲", kyodo: "🏮",
  ramen: "🍜", tsukemen: "🍜", mazesoba: "🍜", tantan: "🍜",
  yakiniku: "🥩", horumon: "🥩", jingisukan: "🐑", nabe: "🍲",
  yoshoku: "🍳", steak: "🥩", french: "🍷", italian: "🍝", spanish: "🥘", burger: "🍔", innovative: "✨",
  chuka: "🥡", gyoza: "🥟", dimsum: "🥟",
  korean: "🌶️", thai: "🥥", vietnam: "🌿", indian: "🍛", curry: "🍛",
  izakaya: "🍶", bar: "🍸",
  cafe: "☕", bakery: "🥐", sweets: "🍰",
};
export const DEFAULT_PIN_EMOJI = "🍽️";

const mainCache = new Map<string, string | null>();
/** The genre a place is mostly about: the matching genre named first in its genre text. */
export function mainGenre(text: string | null | undefined): string | null {
  const k = text ?? "";
  if (mainCache.has(k)) return mainCache.get(k)!;
  const t = normalizeText(k);
  let best: string | null = null;
  let bestAt = Infinity;
  for (const key of genresOf(text)) {
    for (const kw of NORM.get(key)!.kw) {
      const at = t.indexOf(kw);
      if (at >= 0 && at < bestAt) {
        bestAt = at;
        best = key;
      }
    }
  }
  mainCache.set(k, best);
  return best;
}

export function genreEmoji(key: string | null): string {
  return (key && (GENRE_EMOJI[key] ?? groupOfGenre(key)?.emoji)) || DEFAULT_PIN_EMOJI;
}

/** All genre names, for the add / edit form suggestions. */
export const GENRE_NAMES = ALL.map(({ gen }) => gen.name);
