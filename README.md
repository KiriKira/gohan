# Go飯 · 食べた？🍚

一个小圈子版的 Tabelog / 大众点评：朋友们把在日本吃过的店记到同一张地图上。

- **打开就是地图**：店铺按大家的评价着色（🔥必吃 / 👌可吃 / 🍙果腹 / 💩拉完了）
- **搜索 + 筛选**：输入店名 / 地区 / 类型（简体中文也能搜，例如「关西」「拉面」「东京」）；或用 📍地区 逐级下钻（関東 → 東京都 → 渋谷区，每层都能停下），每次选择后地图平滑缩放到筛选结果；🍽️类型 按食べログ 的分类（ラーメン → つけ麺…）
- **🎲 随便**：搜索框最右边的骰子，在当前筛选结果里按评价加权随机挑一家（必吃概率最高，拉完了不会被抽到）
- **加店**：贴 Google Maps / 食べログ 链接自动识别店名、位置，并抓取 **Google 评分** 和 **食べログ 评分**（每天自动刷新）；也可以用 Google 搜索或在地图上手动选点
- **点评**：不打星，只有四档；可带多张图（浏览器端压缩成 WebP 并去除 EXIF/GPS 后上传）
- **登录**：Telegram 官方 OpenID Connect（Authorization Code + PKCE）
- **准入**：朋友群里的人登录即通过；群外的人自动生成申请，bot 发到群里，群管理员点「✅ 通过 / ❌ 拒绝」即可（网页设置里也能审批）；白名单可以额外手动放行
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

需要 Node 20+ 和一个 Cloudflare 账号（免费套餐即可：Workers、D1、R2 都在免费额度内）。

**清单**（下面逐条展开）：

| 步骤 | 做什么 | 必需？ |
| --- | --- | --- |
| 1 | 创建 D1 数据库、R2 桶，把 `database_id` 填进 `wrangler.jsonc`，跑迁移 | ✅ |
| 2 | BotFather 开 Web Login，设置 `TELEGRAM_CLIENT_SECRET` / `TELEGRAM_BOT_TOKEN` | ✅ |
| 2 | 拿到群 chat id 填 `TELEGRAM_GROUP_ID`（或用白名单 `ALLOWED_TELEGRAM_IDS`） | 建议 |
| 3 | 设置 `GOOGLE_MAPS_API_KEY` | 可选 |
| 4 | `npm run deploy`，绑定自定义域名 | ✅ |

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

   以后更新代码时也要先跑一次 `npm run db:migrate:remote`（例如 `0004_prefecture.sql` 给店铺加了都道府県字段）。

2. **Telegram 登录 + 群组准入**
   - 在 [@BotFather](https://t.me/BotFather) 用 `/newbot` 建一个 bot（已有的也行）。
   - 打开 bot 的 **Bot Settings → Web Login**，把站点域名和回调地址 `https://<你的域名>/auth/callback` 加进去，拿到 **Client Secret**。
   - 设置两个 secret：

     ```bash
     npx wrangler secret put TELEGRAM_CLIENT_SECRET   # Web Login 的 Client Secret
     npx wrangler secret put TELEGRAM_BOT_TOKEN       # bot token，用来查群成员、发审批消息
     ```

     （`TELEGRAM_CLIENT_ID` 可以留空，会自动取 bot token 冒号前的数字。）
   - 部署后**先自己登录一次**（这会把 bot 的 webhook 指向你的站点），然后把 bot 拉进朋友群。bot 进群时会自动发出本群的 chat id；之后也可以在群里发 `/chatid` 获取。
   - 把 chat id 填到 `wrangler.jsonc` 的 `TELEGRAM_GROUP_ID`，重新 `npm run deploy`。

   准入规则（按顺序）：

   | 情况 | 结果 |
   | --- | --- |
   | 在 `ALLOWED_TELEGRAM_IDS` 白名单里 | 直接通过（额外的手动放行） |
   | 是群成员 | 直接通过；每 6 小时复查一次，退群后失去权限 |
   | 被管理员审批通过过 | 通过（即使不在群里） |
   | 都不是 | 生成申请，bot 把带「通过 / 拒绝」按钮的消息发到群里 |

   - 只有**群管理员**（以及 `ADMIN_TELEGRAM_IDS` 里的人）能点审批按钮，网页「设置 → 成员审批」里也能操作、撤销。
   - 申请人等待期间可以浏览地图，也可以补一段自我介绍（会更新到群里那条消息上）；申请人进群后几分钟内会自动通过。
   - 不想把申请发到群里，可以用 `TELEGRAM_NOTIFY_CHAT_ID` 指定别的聊天（比如管理员小群）。
   - 如果 `TELEGRAM_GROUP_ID` 和白名单都没配，网站对所有 Telegram 用户开放。
   - bot 只需要在群里，查成员一般不需要管理员权限；如果查询失败，把 bot 设为管理员再试。

   **浏览权限开关**：管理员在「设置 → 站点设置」里切换：

   - 🔒 **仅成员**（默认）：只有能通过上面准入规则的人才能看店铺、点评和照片。未登录的请求在 Worker 里直接返回 401，不查数据库、不读 R2。
   - 🌏 **所有人**：任何人都能浏览，加店和点评仍需准入。

   `wrangler.jsonc` 里的 `VIEW_MODE` 只是默认值，在网页里改过之后以网页为准。切换后其他边缘节点最多 30 秒内生效。

3. **Google 评分（推荐）**
   - 在 Google Cloud 启用 **Places API (New)**，建一个只允许 Places API 的 key。
   - `npx wrangler secret put GOOGLE_MAPS_API_KEY`
   - 没有 key 也能用：仍会从链接里解析店名和坐标，只是没有 Google 评分和搜索。

4. **上线**

   ```bash
   npm run deploy
   ```

   - 默认会部署到 `https://gohan.<你的子域>.workers.dev`。想用自己的域名，在 Cloudflare 后台 Workers → gohan → Settings → Domains & Routes 添加 Custom Domain。
   - BotFather 里登记的域名和回调地址要和实际访问的域名一致（换域名后记得改）。
   - 部署后自己登录一次，确认右上角头像能进「设置」。`ADMIN_TELEGRAM_IDS` 里填你自己的 Telegram 数字 id，才能看到站点设置和成员审批。
   - Cron（`wrangler.jsonc` 里的 `17 19 * * *`，即日本时间每天 04:17）会自动刷新评分、补全店铺地区，无需额外配置。

5. **以后更新**

   ```bash
   git pull
   npm install
   npm run db:migrate:remote   # 有新迁移时才会执行，多跑无害
   npm run deploy
   ```

### 配置项一览

`wrangler.jsonc` 的 `vars`（明文，改完重新 deploy）：

| 变量 | 说明 |
| --- | --- |
| `TELEGRAM_CLIENT_ID` | Web Login 的 client id，留空则取 bot token 冒号前的数字 |
| `TELEGRAM_GROUP_ID` | 朋友群的 chat id（形如 `-100…`），群成员自动通过 |
| `TELEGRAM_NOTIFY_CHAT_ID` | 审批消息发到哪里，留空则发到上面的群 |
| `ALLOWED_TELEGRAM_IDS` | 白名单，逗号分隔的 Telegram 数字 id |
| `ADMIN_TELEGRAM_IDS` | 网站管理员，逗号分隔 |
| `VIEW_MODE` | `members`（仅成员可看）或 `public`，网页里改过后以网页为准 |
| `DEV_LOGIN` | 仅本地开发用，线上保持空 |

Secrets（`npx wrangler secret put <名字>`）：`TELEGRAM_CLIENT_SECRET`、`TELEGRAM_BOT_TOKEN`、`GOOGLE_MAPS_API_KEY`（可选）。

## 本地开发

```bash
cp .dev.vars.example .dev.vars   # 里面 DEV_LOGIN=1
npm run db:migrate:local
npm run dev
```

本地不配 Telegram 时，访问 `/auth/dev?name=小明&id=1` 直接以假用户登录（会照常走群组/审批检查）（只有 `DEV_LOGIN=1` 时可用，**不要在线上开启**）。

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
  access.ts    准入：群成员 / 白名单 / 审批
  telegram.ts  Bot API（查群成员、发审批消息、webhook）
  webhook.ts   Telegram webhook：审批按钮、/chatid
  settings.ts  站点设置（浏览权限开关）
  links.ts     Google / 食べログ 链接解析与评分
  geocode.ts   Nominatim 反向地理编码（坐标 → 都道府県 / 市区町村）
  service.ts   店铺 / 点评 / 照片业务逻辑（REST 与 MCP 共用）
  mcp.ts       MCP（Streamable HTTP，无状态）
shared/jp.ts   地区 / 都道府県 数据与地址解析（前后端共用）
src/           前端（genres.ts 为食べログ 类型表）
migrations/    D1 schema
```

## 已知限制

- 「仅成员」能让被刷时每个请求都很便宜（不碰 D1/R2），但请求仍会计入 Worker 调用次数。想在 Worker 之前就挡住，请绑定自定义域名并在 Cloudflare 后台加一条 **WAF 速率限制规则**（例如对 `/api/*` 每 IP 每分钟 60 次）。前端静态文件不经过 Worker，不计次数。
- 食べログ 没有公开 API，评分靠解析店铺页面；如果被限流或页面改版，会保留上一次的评分并在第二天重试。
- 评分刷新是每天一次 Cron，每次刷新最旧的 25 家（6 天以内刷新过的跳过）。
- 店铺的都道府県 / 市区町村 优先从 Google、食べログ 或地址里解析，都没有时才用 OpenStreetMap Nominatim 按坐标反查（每秒最多 1 次）。旧数据会在每天的 Cron 和首页加载时逐步自动补全。
