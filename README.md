# Gohan · 吃饭地图 🍚

一个小圈子版的 Tabelog / 大众点评：朋友们把在日本吃过的店记到同一张地图上。

- **打开就是地图**：店铺按大家的评价着色（🔥必吃 / 👌可吃 / 🍙果腹 / 💩拉完了），可搜索、按评价筛选
- **加店**：贴 Google Maps / 食べログ 链接自动识别店名、位置，并抓取 **Google 评分** 和 **食べログ 评分**（每天自动刷新）；也可以用 Google 搜索或在地图上手动选点
- **点评**：不打星，只有四档；可带多张图（浏览器端压缩成 WebP 并去除 EXIF/GPS 后上传）
- **登录**：Telegram 官方 OpenID Connect（Authorization Code + PKCE）
- **MCP**：每个人可以在「设置」里生成令牌，让 Claude 等 AI 助手帮你搜店 / 加店 / 写带图点评
- **Serverless**：一个 Cloudflare Worker（静态资源 + API + MCP + Cron），数据在 D1，图片在 R2

## 技术栈

| 部分 | 选型 |
| --- | --- |
| 前端 | React 19 + Vite，MapLibre GL + [OpenFreeMap](https://openfreemap.org) 矢量瓦片（免费、无需 key） |
| 后端 | Cloudflare Workers（Static Assets）+ Hono |
| 数据 | D1（SQLite），R2（照片） |
| 登录 | Telegram Login（OIDC），`jose` 校验 id_token |
| 外部评分 | Google Places API (New)，食べログ 页面解析（JSON-LD） |

## 部署

需要 Node 20+ 和一个 Cloudflare 账号。

```bash
npm install
npx wrangler login
```

1. **创建 D1 和 R2**

   ```bash
   npx wrangler d1 create gohan          # 把输出的 database_id 填进 wrangler.jsonc
   npx wrangler r2 bucket create gohan-photos
   npm run db:migrate:remote
   ```

2. **Telegram 登录**
   - 在 [@BotFather](https://t.me/BotFather) 用 `/newbot` 建一个 bot（已有的也行）。
   - 打开 bot 的 **Bot Settings → Web Login**，把站点域名和回调地址 `https://<你的域名>/auth/callback` 加进去，拿到 **Client Secret**。
   - `wrangler.jsonc` 里 `TELEGRAM_CLIENT_ID` 填 bot 的数字 id（bot token 冒号前那段）。
   - `npx wrangler secret put TELEGRAM_CLIENT_SECRET`
   - 想限制只有朋友能登录：`ALLOWED_TELEGRAM_IDS` 填逗号分隔的 Telegram 用户 id（留空 = 任何人都能登录）。

3. **Google 评分（推荐）**
   - 在 Google Cloud 启用 **Places API (New)**，建一个只允许 Places API 的 key。
   - `npx wrangler secret put GOOGLE_MAPS_API_KEY`
   - 没有 key 也能用：仍会从链接里解析店名和坐标，只是没有 Google 评分和搜索。

4. **上线**

   ```bash
   npm run deploy
   ```

   如果绑定自定义域名，记得 BotFather 里的回调地址要和实际访问的域名一致。

## 本地开发

```bash
cp .dev.vars.example .dev.vars   # 里面 DEV_LOGIN=1
npm run db:migrate:local
npm run dev
```

本地不配 Telegram 时，访问 `/auth/dev?name=小明&id=1` 直接以假用户登录（只有 `DEV_LOGIN=1` 时可用，**不要在线上开启**）。

## MCP

登录后在右上角头像 → 设置 → MCP 接入 生成令牌。Claude Code：

```bash
claude mcp add --transport http gohan https://<你的域名>/mcp --header "Authorization: Bearer gohan_xxx"
```

提供的工具：`search_places`、`get_place`、`lookup_link`、`search_google_places`、`add_place`、`update_place`、`add_review`（照片可传公开 URL 或 base64）、`whoami`。

REST API 也接受同样的 `Authorization: Bearer` 令牌，方便写脚本。

## 目录

```
worker/        Cloudflare Worker
  index.ts     路由 + cron
  auth.ts      Telegram OIDC、会话、令牌
  links.ts     Google / 食べログ 链接解析与评分
  service.ts   店铺 / 点评 / 照片业务逻辑（REST 与 MCP 共用）
  mcp.ts       MCP（Streamable HTTP，无状态）
src/           前端
migrations/    D1 schema
```

## 已知限制

- 食べログ 没有公开 API，评分靠解析店铺页面；如果被限流或页面改版，会保留上一次的评分并在第二天重试。
- 评分刷新是每天一次 Cron，每次刷新最旧的 25 家（6 天以内刷新过的跳过）。
