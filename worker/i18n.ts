/*
 * Server messages stay written in Chinese in the code; they are translated at the response
 * boundary (API errors, link warnings, the login error page) into the caller's language.
 *
 * Language: the x-lang header the web app sends with every API call, else the `lang` cookie
 * it sets (for pages the Worker renders itself), else Accept-Language. Telegram messages and
 * MCP errors are left in Chinese: they go to the admins and to agents.
 */

export type Lang = "zh" | "ja" | "en";

const isLang = (s: string | null | undefined): s is Lang => s === "zh" || s === "ja" || s === "en";

export function requestLang(req: Request): Lang {
  const h = req.headers.get("x-lang");
  if (isLang(h)) return h;
  const cookie = req.headers.get("cookie")?.match(/(?:^|;\s*)lang=(\w+)/)?.[1];
  if (isLang(cookie)) return cookie;
  const accept = req.headers.get("accept-language");
  for (const part of (accept ?? "").split(",")) {
    const l = part.trim().slice(0, 2).toLowerCase();
    if (isLang(l)) return l;
  }
  // Same default as the web app: English for other languages, Chinese for bare API clients
  return accept ? "en" : "zh";
}

/** Exact messages: [日本語, English] */
const EXACT: Record<string, [string, string]> = {
  // virtual accounts
  "虚拟账号不存在": ["仮想アカウントが見つかりません", "Virtual account not found"],
  "请填写名字": ["名前を入力してください", "Please give it a name"],
  "链接必须以 http(s):// 开头": ["リンクは http(s):// で始めてください", "The link must start with http(s)://"],
  "这个虚拟账号还收录着店或留着点评，先移除它们才能删除": ["この仮想アカウントにはまだお店や記録があります。先に外してください", "This virtual account still lists places or has notes: remove them first"],
  "只有管理员可以用虚拟账号发布": ["仮想アカウントとして投稿できるのは管理者だけです", "Only admins can post as a virtual account"],
  "格式不对": ["形式が正しくありません", "Invalid format"],
  // auth & access
  登录失败: ["ログインに失敗しました", "Login failed"],
  回到首页: ["トップに戻る", "Back to the home page"],
  "服务器还没有配置 TELEGRAM_CLIENT_ID": ["サーバーに TELEGRAM_CLIENT_ID が設定されていません", "The server has no TELEGRAM_CLIENT_ID configured"],
  "登录会话已过期，请重试": ["ログインのセッションが切れました。もう一度お試しください", "The login session expired, please try again"],
  "登录会话无效，请重试": ["ログインのセッションが無効です。もう一度お試しください", "Invalid login session, please try again"],
  "state 校验失败，请重试": ["state の検証に失敗しました。もう一度お試しください", "State check failed, please try again"],
  "与 Telegram 交换令牌失败": ["Telegram とのトークン交換に失敗しました", "Token exchange with Telegram failed"],
  "Telegram 没有返回 id_token": ["Telegram から id_token が返ってきませんでした", "Telegram returned no id_token"],
  身份令牌校验失败: ["ID トークンの検証に失敗しました", "ID token verification failed"],
  "nonce 校验失败": ["nonce の検証に失敗しました", "Nonce check failed"],
  "无法识别 Telegram 用户 id": ["Telegram のユーザー ID を判別できません", "Couldn't determine the Telegram user id"],
  请先登录: ["ログインしてください", "Please log in first"],
  你的申请没有通过: ["申請は承認されませんでした", "Your request was declined"],
  还在等待管理员审批: ["管理者の承認待ちです", "Waiting for an admin to approve you"],
  只有管理员可以操作: ["管理者だけが操作できます", "Only admins can do this"],
  用户不存在: ["ユーザーが見つかりません", "User not found"],
  审批通过后才能查看: ["承認されると閲覧できます", "You can browse once you're approved"],
  登录后才能查看: ["ログインすると閲覧できます", "Log in to browse"],
  服务器出错了: ["サーバーでエラーが発生しました", "Something went wrong on the server"],
  不需要申请: ["申請の必要はありません", "No request needed"],
  "view_mode 只能是 public 或 members": ["view_mode は public か members のみです", "view_mode must be public or members"],
  未知操作: ["不明な操作です", "Unknown action"],
  缺少文件: ["ファイルがありません", "No file"],
  "没有收到文件：用 -F file=@照片.jpg": ["ファイルが届いていません：-F file=@photo.jpg を使ってください", "No file received: use -F file=@photo.jpg"],

  // limits
  "写得太快了，歇一分钟再继续": ["書き込みが速すぎます。1 分ほど待ってください", "Writing too fast, wait a minute"],
  "请求太频繁了，歇一分钟再继续": ["リクエストが多すぎます。1 分ほど待ってください", "Too many requests, wait a minute"],
  "查得太快了，歇一分钟再继续": ["検索が速すぎます。1 分ほど待ってください", "Looking things up too fast, wait a minute"],
  "今天的 Google 查询额度用完了，北京时间约 16:00 / 日本时间约 17:00 重置": [
    "今日の Google 検索枠を使い切りました。日本時間 17:00 ごろにリセットされます",
    "Today's Google lookups are used up; they reset around 17:00 Japan time",
  ],
  "这个月的 Google 免费查询额度用完了，每月 1 日（太平洋时间）重置": [
    "今月の Google 無料検索枠を使い切りました。毎月 1 日（太平洋時間）にリセットされます",
    "This month's free Google lookups are used up; they reset on the 1st (Pacific time)",
  ],
  "Google 查询暂时被限流了，过几分钟再试": ["Google の検索が一時的に制限されています。数分後にもう一度お試しください", "Google lookups are rate-limited right now, try again in a few minutes"],

  "今天留给 AI 助手和脚本的数据库额度用完了，北京时间 08:00 / 日本时间 09:00 重置（网页不受影响）": [
    "AI アシスタントとスクリプト用の今日のデータベース枠を使い切りました。日本時間 9:00 にリセットされます（ウェブ版は使えます）",
    "Today's database share for AI assistants and scripts is used up; it resets at 09:00 JST (the website keeps working)",
  ],
  "全站今天的 API 额度用完了，明天再来": ["今日のサイト全体の API 枠を使い切りました。また明日どうぞ", "The site's API quota for today is used up, try again tomorrow"],


  // links
  "未配置 GOOGLE_MAPS_API_KEY，无法获取 Google 评分": ["GOOGLE_MAPS_API_KEY が未設定のため Google の評価を取得できません", "No GOOGLE_MAPS_API_KEY configured, so no Google rating"],
  "Google 上没找到这家店": ["Google でこのお店が見つかりませんでした", "Couldn't find this place on Google"],
  "这个 Google 链接里读不出店名，换成「分享」里的链接或直接搜店名试试": [
    "この Google のリンクから店名を読み取れません。「共有」のリンクを使うか、店名で検索してみてください",
    "Couldn't read a place name from this Google link: try the link from “Share”, or search by name",
  ],
  "看不懂这个食べログ链接，需要是店铺页面": ["この食べログのリンクは読み取れません。お店のページのリンクを貼ってください", "That Tabelog link isn't a restaurant page"],
  "食べログ页面抓取失败（可能被限流），稍后会自动重试": [
    "食べログのページを取得できませんでした（制限中かもしれません）。後で自動的に再試行します",
    "Couldn't load the Tabelog page (possibly rate-limited); it will be retried automatically",
  ],
  "今天的食べログ 抓取额度用完了，先保存，评分之后会自动补上": [
    "今日の食べログ取得枠を使い切りました。評価は後で自動的に追加されます",
    "Today's Tabelog page loads are used up; the rating will be filled in automatically later",
  ],
  "今天的食べログ 抓取额度用完了，这次没有自动匹配食べログ 页面": [
    "今日の食べログ取得枠を使い切ったため、食べログのページは探していません",
    "Today's Tabelog page loads are used up, so no Tabelog page was looked for",
  ],
  "今天的食べログ 抓取额度用完了：请一起传店名和坐标（或 Google Maps 链接），评分之后会自动补上": [
    "今日の食べログ取得枠を使い切りました。店名と位置（または Google マップのリンク）を付けてください。評価は後で自動的に追加されます",
    "Today's Tabelog page loads are used up: add a name and location (or a Google Maps link), the rating will be filled in later",
  ],
  "tabelog 参数要和店铺页面的 tabelog_url 一起传": ["tabelog はお店のページの tabelog_url と一緒に渡してください", "Pass tabelog together with the tabelog_url of the restaurant page"],
  "Google 链接解析失败": ["Google のリンクを解析できませんでした", "Couldn't read the Google link"],
  "Google 查询暂时不可用（今天的额度用完或被限流），这次没拿到 Google 评分，之后会自动补上": [
    "Google の検索が一時的に使えません（今日の枠切れか制限中）。Google の評価は後で自動的に取得します",
    "Google lookups are unavailable right now (today's quota is used up or rate-limited); the Google rating will be filled in automatically later",
  ],
  食べログ链接解析失败: ["食べログのリンクを解析できませんでした", "Couldn't read the Tabelog link"],

  // places, reviews, photos
  店铺不存在: ["お店が見つかりません", "Place not found"],
  "Google Maps 链接格式不对": ["Google マップのリンクの形式が正しくありません", "That doesn't look like a Google Maps link"],
  "食べログ 链接格式不对": ["食べログのリンクの形式が正しくありません", "That doesn't look like a Tabelog link"],
  "缺少店名（或链接无法识别）": ["店名がありません（またはリンクを読み取れません）", "Missing name (or the link couldn't be read)"],
  "缺少坐标：请附上 Google Maps 链接，或在地图上选点": ["位置がありません：Google マップのリンクを付けるか、地図で場所を選んでください", "Missing location: add a Google Maps link or pick a spot on the map"],
  只有添加这家店的人和管理员可以修改店铺信息: ["店舗情報を編集できるのは、このお店を追加した人と管理者だけです", "Only the person who added this place and admins can edit it"],
  这个链接已经属于另一家店了: ["このリンクは別のお店で使われています", "That link already belongs to another place"],
  "评分抓取失败，稍后再试": ["評価を取得できませんでした。後でもう一度お試しください", "Couldn't fetch the ratings, try again later"],
  "图片太大了（上限 12MB）": ["画像が大きすぎます（上限 12MB）", "Image too large (12 MB max)"],
  "图片太大了（上限 2MB）：请先把长边缩到 2000px 左右并转成 AVIF 再传（如 magick a.jpg -resize '2000x2000>' -quality 60 a.avif）": [
    "画像が大きすぎます（上限 2MB）：長辺を 2000px 程度に縮小し、AVIF に変換してからアップロードしてください（例：magick a.jpg -resize '2000x2000>' -quality 60 a.avif）",
    "Image too large (2 MB max): downscale it to about 2000 px on the long edge and convert it to AVIF first (e.g. magick a.jpg -resize '2000x2000>' -quality 60 a.avif)",
  ],
  "不是支持的图片格式（JPEG / PNG / WebP / AVIF / GIF / HEIC）": [
    "対応していない画像形式です（JPEG / PNG / WebP / AVIF / GIF / HEIC）",
    "Unsupported image format (JPEG / PNG / WebP / AVIF / GIF / HEIC)",
  ],
  "图片链接必须是 http(s)": ["画像のリンクは http(s) である必要があります", "Image links must be http(s)"],
  "评价必须是 必吃 / 可吃 / 果腹 / 拉完了 之一（或留空）": [
    "評価は 必食 / アリ / 腹ごしらえ / ハズレ のいずれか（または空欄）にしてください",
    "The verdict must be one of must-eat / good / filler / avoid (or empty)",
  ],
  "photo_ids 必须是数组": ["photo_ids は配列である必要があります", "photo_ids must be an array"],
  "点评至少要有评价、文字或照片中的一样": ["レビューには評価・本文・写真のいずれかが必要です", "A review needs a verdict, some text or a photo"],
  "点评至少要有评价、文字或照片中的一样；不要了就直接删除": [
    "レビューには評価・本文・写真のいずれかが必要です。不要なら削除してください",
    "A review needs a verdict, some text or a photo; delete it if you don't want it",
  ],
  点评不存在: ["レビューが見つかりません", "Review not found"],
  只能修改自己的点评: ["編集できるのは自分のレビューだけです", "You can only edit your own reviews"],
  只能删除自己的点评: ["削除できるのは自分のレビューだけです", "You can only delete your own reviews"],
  只有添加者和管理员可以删除: ["削除できるのは追加した人と管理者だけです", "Only the person who added it and admins can delete it"],
  "已经有朋友点评了，不能删除（可以找管理员）": ["ほかの人のレビューがあるため削除できません（管理者に相談してください）", "Friends have already reviewed it, so it can't be deleted (ask an admin)"],
  "上传链接无效、已过期或次数用完了，请重新获取": ["アップロード用リンクが無効、期限切れ、または回数を使い切りました。取得し直してください", "The upload link is invalid, expired or used up; get a new one"],
};

const LIMIT_LABEL: Record<string, [string, string]> = {
  调用: ["呼び出し", "call"],
  写入: ["書き込み", "write"],
  照片: ["写真", "photo"],
  外部评分查询: ["評価の取得", "rating lookup"],
};

/** Messages with values in them: [pattern, (match) => [日本語, English]] */
const PATTERNS: [RegExp, (m: RegExpMatchArray) => [string, string]][] = [
  [/^Telegram 返回错误：(.*)$/, (m) => [`Telegram がエラーを返しました：${m[1]}`, `Telegram returned an error: ${m[1]}`]],
  [
    /^Telegram 没有返回用户资料（id_token 签名算法：(.*?)）。/,
    (m) => [
      `Telegram からプロフィールが返ってきませんでした（id_token の署名アルゴリズム：${m[1]}）。BotFather › Bot Settings › Web Login › Advanced で ID token の署名アルゴリズムを RS256 にしてください。`,
      `Telegram returned no profile (id_token signing algorithm: ${m[1]}). In BotFather › Bot Settings › Web Login › Advanced, set the ID token signing algorithm to RS256.`,
    ],
  ],
  [
    /^今天的(.+?)额度用完了（(\d+) 次）/,
    (m) => {
      const [ja, en] = LIMIT_LABEL[m[1]] ?? [m[1], m[1]];
      return [`今日の${ja}の上限（${m[2]} 回）に達しました。日本時間 9:00 にリセットされます`, `Today's ${en} quota (${m[2]}) is used up; it resets at 09:00 JST`];
    },
  ],
  [
    /^你今天的 Google 查询次数用完了（(\d+) 次）/,
    (m) => [
      `今日の Google 検索の上限（${m[1]} 回）に達しました。日本時間 17:00 ごろにリセットされます`,
      `Your Google lookups for today (${m[1]}) are used up; they reset around 17:00 Japan time`,
    ],
  ],
  [
    /^食べログ 抓取太频繁了，(\d+) 秒后再试/,
    (m) => [
      `食べログの取得が混み合っています。${m[1]} 秒後にもう一度お試しください（自分で読んだ評価を tabelog で渡すこともできます）`,
      `Tabelog pages can only be loaded one at a time: try again in ${m[1]} seconds, or send the page's data yourself in tabelog`,
    ],
  ],
  [
    /^传来的 Google 店铺「(.*)」(?:离给的坐标 ([\d.]+) (米|公里)|不是餐饮店)，(没有采用|没有修改|没有保存)/,
    (m) => {
      const [ja, en] = {
        没有采用: ["使わずに店名と位置で探しました", "so it wasn't used; the place was looked up by name and position instead"],
        没有修改: ["変更しませんでした。店名や位置のほうが間違っている場合は、正しい name・lat・lng も渡してください", "so nothing was changed. If the saved name or position is wrong, pass the right name, lat and lng too"],
        没有保存: ["保存しませんでした。リンクと位置を確認し、店名も渡してください", "so nothing was saved. Check the link and position, and add the name"],
      }[m[4]]!;
      const km = m[3] === "米" ? "m" : "km";
      return m[2]
        ? [`Google の「${m[1]}」は指定の位置から ${m[2]} ${km} 離れているため、${ja}`, `The Google place "${m[1]}" is ${m[2]} ${km} from the given position, ${en}`]
        : [`Google の「${m[1]}」は飲食店ではないため、${ja}`, `The Google place "${m[1]}" isn't a place to eat, ${en}`];
    },
  ],
  [
    /^Google 上叫「(.*)」，和「(.*)」对不上/,
    (m) => [`Google では「${m[1]}」という名前で、「${m[2]}」と一致しません。同じお店か確認してください`, `Google calls it "${m[1]}", which doesn't match "${m[2]}": check that it's the same place`],
  ],
  [
    /^没有传食べログ 的类型（tabelog\.genre），(?:暂时用了 Google 的「(.*)」|现在是空的)/,
    (m) => [
      `食べログのジャンル（tabelog.genre）がありません（${m[1] ? `仮に Google の「${m[1]}」を使用` : "現在は空欄"}）。update_place でページの日本語ジャンルを追加してください`,
      `No Tabelog genre (tabelog.genre) was given (${m[1] ? `Google's "${m[1]}" is used for now` : "it's empty now"}): add the page's Japanese genre with update_place`,
    ],
  ],
  [/^坐标 (lat|lng) 不对/, (m) => [`${m[1]} が正しくありません。数値で指定してください`, `${m[1]} isn't valid: it has to be a number`]],
  [/^坐标缺少 (lat|lng)/, (m) => [`${m[1]} がありません。lat と lng は一緒に指定してください`, `${m[1]} is missing: pass lat and lng together`]],
  [/^食べログ 上有 (\d+) 家同名店，选一个关联吧$/, (m) => [`食べログに同じ名前のお店が ${m[1]} 件あります。リンクするお店を選んでください`, `Tabelog has ${m[1]} places with this name: pick the right one`]],
  [/^图片下载失败：(.*)$/, (m) => [`画像のダウンロードに失敗しました：${m[1]}`, `Image download failed: ${m[1]}`]],
  [/^一条点评最多 (\d+) 张照片$/, (m) => [`1 件のレビューに付けられる写真は ${m[1]} 枚までです`, `A review can have at most ${m[1]} photos`]],
  [
    /^这些照片不存在、不是你上传的或已经用在别的点评里：(.*)$/,
    (m) => [`次の写真は存在しないか、あなたのものではないか、別のレビューで使われています：${m[1]}`, `These photos don't exist, aren't yours or are used in another review: ${m[1]}`],
  ],
];

export function tr(msg: string, lang: Lang): string {
  if (lang === "zh") return msg;
  const i = lang === "ja" ? 0 : 1;
  const hit = EXACT[msg];
  if (hit) return hit[i];
  for (const [re, f] of PATTERNS) {
    const m = msg.match(re);
    if (m) return f(m)[i];
  }
  return msg;
}
