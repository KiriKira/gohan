# Go飯 · 食べた？🍚

[Preview](https://gohan.openkiri.zip)

一个小圈子版的 Tabelog / 大众点评：朋友们把在日本吃过的店记到同一张地图上。

- **打开就是地图**：店铺按大家的评价着色（🔥必吃 / 👌可吃 / 🍙果腹 / 💩拉完了）
- **搜索 + 筛选**：输入店名 / 地区 / 类型（简体中文也能搜，例如「关西」「拉面」「东京」）；或用 📍地区 逐级下钻（関東 → 東京都 → 渋谷区，每层都能停下），每次选择后地图平滑缩放到筛选结果；🍽️类型 按食べログ 的分类（ラーメン → つけ麺…）
- **🎲 随便**：搜索框最右边的骰子，在当前筛选结果里按评价加权随机挑一家（必吃概率最高，拉完了不会被抽到）
- **加店**：贴 Google Maps / 食べログ 链接自动识别店名、位置，并抓取 **Google 评分** 和 **食べログ 评分**（存进数据库，后台定期刷新，打开页面不会触发抓取）；只贴一个链接也行，另一边会按店名和位置自动匹配（连锁店分不清哪家分店时让你选）；也可以用 Google 搜索或在地图上手动选点。有食べログ 链接时类型用食べログ 的（ラーメン、つけ麺），没有才用 Google 的店铺类型（ラーメン屋）；类型和评分一起更新：加店时、之后补上食べログ 链接时（编辑，或再次添加同一家店时带上链接）、后台刷新评分时，都会换成食べログ 的类型；页面一时抓不到的话，这家店排到下一次 Cron（一小时内）优先重抓。只有编辑店铺时手动改过的类型保持不动
- **🤤 想吃**：还没吃过的店先加到地图，在店铺页点 🤤 收藏。筛选栏右边的 🤤（灰色是关，彩色是开；加过想吃之后才出现）只看自己的想吃清单（地图上这些店的图钉是粉色边），🎲 也能只在想吃里抽；店铺页能看到还有谁想吃。吃过之后写点评，会自动从想吃里移除
- **小众点评 / 网上的清单**：默认只显示群友自己吃过、想吃的店（小众点评）。管理员可以通过 MCP 建「虚拟账号」（名字、头像、简介、链接），比如某个 UP 主，再以它的身份收录店、写点评，把网上看到的店单记下来却不混进群友的榜；列表右上角的「🍚 小众点评 · N 家」可以切换到某个虚拟账号的清单或「全部」。群友去吃过并点评（或 🤤 想吃）后，这家店也会出现在小众点评里；虚拟账号的评价不计入群友的评价，也不推送到 TG 群
- **管理员**：`ADMIN_TELEGRAM_IDS` 里的人是站长，始终是管理员，并且只有站长能通过 MCP 的 `set_admin` 授予或撤销别人的管理员（TG 群管不再自动成为管理员）
- **列表宽度**：电脑上侧栏随窗口变宽（约 30%，400–720px），拖右边缘可以调宽窄，双击边缘恢复自动
- **点评**：不打星，只有四档；可带多张图（浏览器端缩到 2048px、压成 AVIF（不支持时退回 WebP）并去除 EXIF/GPS 后上传）。评价、文字、照片都可以先空着（至少要有一样），之后随时回来补评价、改文字、增删照片
- **店铺信息**：只有添加这家店的人和管理员能修改；管理员可以删除任何店
- **登录**：Telegram 官方 OpenID Connect（Authorization Code + PKCE）
- **准入**：朋友群里的人登录即通过；群外的人自动生成申请，bot 发到群里，管理员点「✅ 通过 / ❌ 拒绝」即可（网页设置里也能审批）；白名单可以额外手动放行
- **MCP**：每个人可以在「设置」里生成令牌，让 Claude 等 AI 助手帮你搜店 / 加店 / 传图 / 写点评；按 Cloudflare 免费额度做了限流
- **Serverless**：一个 Cloudflare Worker（静态资源 + API + MCP + Cron），数据在 D1，图片在 R2

## 技术栈

| 部分 | 选型 |
| --- | --- |
| 前端 | React 19 + Vite，MapLibre GL + [OpenFreeMap](https://openfreemap.org) 矢量瓦片（免费、无需 key） |
| 后端 | Cloudflare Workers（Static Assets）+ Hono |
| 数据 | D1（SQLite），R2（照片） |
| 登录 | Telegram Login（OIDC），`jose` 校验 id_token |
| 外部评分 | Google Places API (New)，食べログ 页面解析（JSON-LD，经 Browser Run 抓取） |

## 部署

需要 Node 20+ 和一个 Cloudflare 账号（免费套餐即可：Workers、D1、R2 都在免费额度内）。

**清单**（下面逐条展开）：

| 步骤 | 做什么 | 必需？ |
| --- | --- | --- |
| 1 | 创建 D1 数据库、R2 桶，把 `database_id` 填进 `wrangler.jsonc`，跑迁移 | ✅ |
| 2 | BotFather 里打开 Login Widget 的 OIDC 模式，设置 `TELEGRAM_CLIENT_SECRET` / `TELEGRAM_BOT_TOKEN` | ✅ |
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

   以后更新代码时也要先跑一次 `npm run db:migrate:remote`（例如 `0004_prefecture.sql` 给店铺加了都道府県字段，`0005_reviews_quota.sql` 让评价变成可选并加了用量表）。

2. **Telegram 登录 + 群组准入**
   - 在 [@BotFather](https://t.me/BotFather) 用 `/newbot` 建一个 bot（已有的也行）。
   - 打开 [@BotFather](https://t.me/BotFather) 的 mini app，选中这个 bot → **Login Widget** → **Switch to OpenID Connect Login**，在 **Redirect URIs** 里加 `https://<你的域名>/auth/callback`（必须精确匹配，**不带尾斜杠**）。同一页会显示 **Client ID** 和 **Client Secret**。
   - 站点用的是 OIDC（Authorization Code + PKCE），不要停留在旧的 Login Widget 模式：旧模式只填一个域名，也拿不到 Client Secret。
   - 设置两个 secret：

     ```bash
     npx wrangler secret put TELEGRAM_CLIENT_SECRET   # 上面 OIDC 页面给的 Client Secret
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

   - 只有**管理员**（`ADMIN_TELEGRAM_IDS` 里的站长，以及站长用 MCP `set_admin` 设的人）能点审批按钮，网页「设置 → 成员审批」里也能操作、撤销。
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
   - 可选：再放几把 key，数量不限：`GOOGLE_MAPS_API_KEY_FALLBACK`、`GOOGLE_MAPS_API_KEY_FALLBACK_2`、`GOOGLE_MAPS_API_KEY_FALLBACK_3` …
   - 在 `wrangler.jsonc` 的 `GOOGLE_KEY_TYPES` 里按上面的顺序写明每把是什么，逗号分开，例如 `"demo, billed"`（本仓库的设置，按你自己的 key 改）：

     | 写法 | 是什么 | 上限 |
     | --- | --- | --- |
     | `demo` | [Maps Demo Key](https://developers.google.com/maps/demo-key)，免费，每天约 100 次 | 两个接口每天各 90 次 |
     | `demo 90` / `demo details=50` | 同上 | 每天合计 90 次 / 单独改某个接口 |
     | `billed` | 绑了结算的正式 key | Google 的每月免费额度：每个 Enterprise SKU 1000 次、每个 Pro SKU 5000 次，不会产生费用 |
     | `billed enterprise=2000` | 同上 | 自己定：`enterprise=`、`pro=` 管一类，`details.enterprise=` 这样管一个 SKU，`0` = 不用 |
     | `billed none` | 同上 | 不限，超出免费额度按 Google 的价格计费 |

     没写类型的 key 当作 `billed`，也就是不管它是什么都不会产生费用。
   - 用哪把跟顺序无关：先用 Demo Key（当天不用就作废），再用各把正式 key 里剩得最多的那份免费额度，要付费的调用排在最后（先用便宜的 Place Details）。Google 只说 Demo Key 是「每个 API 每天 100 次」，没说 Places 的两个接口是不是合着算；真是合着算的话，超出的那次会被拒，自动换别的 key。
   - 免费额度按结算账号算：同一个结算账号下放两把 key 不会多出额度，要自己把上限分开（比如各写 `billed enterprise=500 pro=2500`），否则会超出免费额度；账号下的其他项目也会用掉它。Google 的条款不允许为了躲费用而多开账号。
   - 评分怎么查：Place Details 和 Text Search 是两个 SKU，免费额度各算各的，都能拿到评分，两边都会用到。有正式 key 时先用不限量的 `searchText.ids` 找到店铺 ID（找不到、或店已经在清单里，就不花评分额度）；只有 Demo Key 时一次 Text Search 直接拿全。不带评分的查询（搜索框、预览）优先用正式 key 的 Pro 免费额度，不占 Demo Key 当天的次数。Enterprise 都用完后退到 Pro 字段：店照样能存（店名、地址、坐标、店铺 ID），评分由 Cron 之后补上。
   - key 被拒时：Google 的配额按接口算，429 只暂停那把 key 的那个接口（10 分钟；Google 说是每日额度用完时停到太平洋时间当天结束），403 停整把 key 到当天结束。
   - 网页、MCP、API 令牌共用这些额度。Cron 最多用 Demo Key 当天的 30 %（其余留给人用），正式 key 的免费额度可以随便用，但从不做付费调用。非管理员的令牌每人每天最多 60 次真实的 Google 调用（`TOKEN_DAILY_QUOTA` 第 4 个数），管理员不设个人上限。
   - 计数按 key 的位置、按太平洋时间的天和月，换了 key 也接着算。管理员在 设置 › Google 查询额度 里能看到每把 key 的用量，以及最近 7 天按接口和 SKU 分开的调用数；每次调用在 Workers 日志里还有一行 `places call`。
   - 没有 key 也能用：仍会从链接里解析店名和坐标，只是没有 Google 评分和搜索。

4. **上线**

   ```bash
   npm run deploy
   ```

   - `wrangler.jsonc` 顶层的 `routes` 已经用 `custom_domain: true` 绑了 `gohan.openkiri.zip`：每次 deploy 都会自动建好 DNS 记录和证书，不用手动加。换域名就改这一条，也可以到 Workers → gohan → Settings → Domains & Routes 手动添加。
   - 没配 `routes` 时会部署到 `https://gohan.<你的子域>.workers.dev`；只用自定义域名的话记得加 `"workers_dev": false`，否则那个地址仍然能访问、并且绕过 zone 上的 WAF 规则。
   - BotFather 里登记的域名和回调地址要和实际访问的域名一致（换域名后记得改）。
   - 部署后自己登录一次，确认右上角头像能进「设置」。`ADMIN_TELEGRAM_IDS` 里填你自己的 Telegram 数字 id，才能看到站点设置和成员审批。
   - Cron（`wrangler.jsonc` 里的 `17 * * * *`，每小时一次）每次小批量刷新评分、补全店铺地区、清理 3 天没用上的上传图片，无需额外配置。
   - `wrangler.jsonc` 里的 `ratelimits` 用了 `namespace_id` 4301 / 4302，它们只需要在你的 Cloudflare 账号里不重复；如果和你别的 Worker 冲突，改成别的整数即可。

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
| `TELEGRAM_CLIENT_ID` | OIDC 的 client id，留空则取 bot token 冒号前的数字 |
| `TELEGRAM_GROUP_ID` | 朋友群的 chat id（形如 `-100…`），群成员自动通过 |
| `TELEGRAM_NOTIFY_CHAT_ID` | 审批消息发到哪里，留空则发到上面的群 |
| `TELEGRAM_FEED_CHAT_ID` | 新点评通知发到哪里（群或私聊的 chat id），留空 = 不发，见「Telegram 新点评通知」 |
| `SITE_URL` | 站点地址，如 `https://gohan.openkiri.zip`，通知和 Telegraph 页面里的链接用 |
| `ALLOWED_TELEGRAM_IDS` | 白名单，逗号分隔的 Telegram 数字 id |
| `ADMIN_TELEGRAM_IDS` | 站长（始终是管理员，可以用 MCP 设置其他管理员），逗号分隔 |
| `VIEW_MODE` | `members`（仅成员可看）或 `public`，网页里改过后以网页为准 |
| `DEV_LOGIN` | 仅本地开发用，线上保持空 |
| `GOOGLE_KEY_TYPES` | 每把 Google key 是 `demo` 还是 `billed`（可带自定上限），按 key 的顺序用逗号分开，见上面的「Google 评分」 |
| `TOKEN_DAILY_QUOTA` | 每人每天令牌额度 `调用,写入,照片,Google`，留空 = `1000,300,200,60`；Google 是非管理员每个太平洋日的真实 Google 调用次数，管理员不限 |
| `TOKEN_ADMIN_QUOTA` | 管理员每人每天的 `调用,写入,照片`，留空 = `10000,3000,600` |
| `TOKEN_GLOBAL_QUOTA` | 全站每天令牌调用次数，留空 = `20000` |
| `D1_DAILY_LIMIT` | 这个应用每天（UTC）最多用多少 D1 行，格式 `读,写`，留空 = `3000000,60000`（免费额度的 60 %，免费额度是整个 Cloudflare 账号共用的）。用完后只拒绝令牌请求，网页照常；`none` = 不限（Workers Paid） |
| `BROWSER_DAILY_MINUTES` / `BROWSER_GAP_SECONDS` | Browser Run 每天最多用几分钟、两次调用隔几秒，留空 = `8` / `10`（免费版上限是 10 分钟、10 秒） |

Secrets（`npx wrangler secret put <名字>`）：`TELEGRAM_CLIENT_SECRET`、`TELEGRAM_BOT_TOKEN`、`GOOGLE_MAPS_API_KEY`、`GOOGLE_MAPS_API_KEY_FALLBACK`（、`_2`、`_3` …）（都可选）。

### 自动部署（Workers Builds）

线上已经接好了 Cloudflare Workers Builds：`main` 分支有新提交时，Cloudflare 自动执行 `npm run build`，然后 `npm run deploy:ci`（先应用新的 D1 迁移，再 `wrangler deploy`）。所以平时只要把改动合并到 `main` 就会上线，迁移也不用手动跑。构建日志在 Cloudflare 后台 Workers → gohan → Deployments。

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

| 工具 | 用途 |
| --- | --- |
| `search_places` / `get_place` | 搜店（结果带链接、坐标和评分，`can_edit` 表示你能不能改这家店；清单长时用 `offset` / `next_offset` 翻页）、看一家店大家的点评（`mine: true` 是你自己的帖子）。写操作返回保存后的店铺摘要，不带点评 |
| `lookup_link` / `search_google_places` | 预览 Google / 食べログ 链接（不查 Google 评分），或在 Google 上搜店 |
| `add_place` / `update_place` | 加店（`want: true` 同时加到想吃）；修改店铺信息（只限添加者和管理员）。带 `tabelog_url` 时可以用 `tabelog`（`rating`、`review_count`、`genre`、`image_url`）把页面上的数据一起传，服务器就不再抓取，批量加店建议这样；不传就由服务器抓，每 10 秒一家，没轮到会返回要等的秒数。令牌请求传来的 Google 店铺会和店名、坐标核对：离得太远（店名对得上 1 公里，对不上 300 米）或不是餐饮店时，加店会改按店名和位置查找，修改会拒绝；店名对不上、没传食べログ 类型时在 `warnings` 里提醒 |
| `set_want` | 把店加到 / 移出自己的想吃清单；`search_places` 带 `wanted: true` 列出想吃清单 |
| `upload_photos` | 拿一个 30 分钟有效的一次性上传链接，agent 用 `curl -F file=@a.jpg <链接>` 直接传本地图片，返回 `photo_ids` |
| `add_review` | 发帖：评价、文字、照片都可选（至少一样），所以可以先只放图 |
| `update_review` / `delete_review` | 之后补评价、改文字、加图删图；删除自己的帖子 |
| `whoami` | 当前账号和今天的用量 |

典型流程：「这家看着不错，先记到想吃」→ `add_place`（带 `want: true`）；「帮我把这家店记上，这几张图先放上去」→ `add_place` → `upload_photos` + `curl` → `add_review`（只带 `photo_ids`）；过几天「给那家拉面补个必吃，写一句汤很浓」→ `get_place` 找到 `mine` 的帖子 → `update_review`。

### 限流（按 Cloudflare 免费额度设计）

只限制**令牌**请求（MCP 和用令牌调用的 REST 脚本），朋友们在网页上的操作不计。

| 免费额度 | 对应的设计 |
| --- | --- |
| Workers 每天 10 万次请求 | 全站令牌请求每天最多 2 万次，给网页留出 8 成；每人每天 1000 次调用、300 次写入（管理员 10000 / 3000） |
| 每次请求 10 ms CPU、50 个外部子请求 | 图片走一次性上传链接直接 `curl`，不在 JSON 里传大段 base64（base64 每次最多 6 张、每张约 1.5 MB，整个请求不超过 6 MB）；agent / 脚本上传的图服务器不会再压缩，所以每张上限 2 MB（网页上传在浏览器里压成 AVIF，上限 12 MB）；每次最多 6 个图片 URL；MCP 请求体上限 6 MB、批量最多 10 条；Cron 每小时只刷新 4 家食べログ、1 家 Google（还没拿到过评分的另外最多 6 家） |
| D1 每天 500 万行读 / 10 万行写 | 额度是整个账号共用的，所以应用自己数每条查询读写了多少行（`d1_usage`），用到 60 %（`D1_DAILY_LIMIT`）就停掉令牌请求，网页照常；店铺列表和店铺页缓存在 Worker 内存和 Cache API 里，每次写入在 `changes` 表记下改了哪家店，之后只重读这几家，不用重读整个清单；网页登录状态在内存里留 30 秒（只用于读取）；令牌的“上次使用时间”最多 10 分钟写一次 |
| R2 每月 100 万次写、10 GB 存储 | 每人每天最多 200 张照片；3 天没用上的上传自动清理；建议 agent 先把图缩到 2000 px 左右并转成 AVIF |
| Browser Run 每天 10 分钟浏览器时间、每 10 秒 1 次 | 食べログ 拒绝 Workers 直接抓取（403），所以用 Browser Run 打开页面（关掉 JS 和图片，约 2 秒/页）。用量和下一次可用的时间记在 D1，所有请求共用；每天到 8 分钟就停，Cron 只用前 4 分钟。没轮到时，令牌请求直接返回 429 和要等的秒数（什么都不保存），网页最多等 20 秒；当天额度用完后不再拒绝，店先存下来，评分由 Cron 补（没有评分的优先）。Agent 自己读了店铺页面的话，可以用 `tabelog` 参数把评分一起传上来，不占这个额度；食べログ 页面、搜索结果和短链接展开结果都放进 Cache API（预览和真正添加只抓一次） |
| Google Places API 的额度和计费 | 每把 key 都有上限（见上面的 `GOOGLE_KEY_TYPES`），用完后不再调用 Google，提示什么时候恢复；令牌的 Google 查询只按真正调了 Google 的次数计（命中缓存、被拦下的不算；非管理员每人每天 60 次，管理员不限）；网页上的查询每人每分钟最多 15 次。Google 评分每 30 天刷新一次（Cron 每小时最多 1 家），食べログ 14 天一次；搜索框只列候选、不取评分（Pro SKU 而不是 Enterprise），评分在真正添加时查一次；Places 结果在 Cache API 里留 1 小时，预览和添加只查一次；链接对应哪家 Google 店铺记在 D1（`google_matches`，只存店铺 ID，180 天），同一个链接以后再用不用重搜；已经在清单里的店直接用现有数据；MCP 的 `lookup_link` 不查 Google 评分 |

另有每分钟的突发限制（Cloudflare Rate Limiting 绑定，按机房计数，所以只是近似值）：每人每分钟 60 次请求、15 次写入，带 `Authorization` 头的请求每个 IP 每分钟 60 次（有人拿瞎编的令牌狂刷时，超出部分在查库之前就被挡掉）。如果部署时 Cloudflare 提示不支持 `ratelimits`，删掉 `wrangler.jsonc` 里这一段即可，每日额度照常生效。

超限时返回 429 和中文提示。调用 / 写入 / 照片在 UTC 0 点（日本时间 09:00）重置，Google 查询和 Google 一样按太平洋时间（日本时间约 17:00）重置。用量可以在「设置 → MCP 接入」或 `whoami` 里看到；额度可以用上面的 `TOKEN_DAILY_QUOTA` / `TOKEN_ADMIN_QUOTA` / `TOKEN_GLOBAL_QUOTA` 调整。

REST API 也接受同样的 `Authorization: Bearer` 令牌，方便写脚本（`POST /api/places` 也认 `tabelog`）。

## 链接预览（Telegram 等）

分享首页或店铺链接（`/p/<id>`）时，Telegram、Discord、iMessage 等会显示带图的预览卡片（Open Graph）。

- 首页：标题、简介和 `public/og.png`。
- 店铺：店名，类型 · 地区，食べログ / Google 评分，图用食べログ 的店铺照片。
- 站点为「公开」时，再加上朋友们的评价分布和最新一条点评的摘录。没有食べログ 照片时，用朋友上传的照片。
- 「仅成员」模式下只出现本来就公开的信息：朋友的评价、点评和照片都不会出现在预览里。

只有爬虫（按 User-Agent 识别）的请求会让 Worker 查 D1 并改写页面。浏览器拿到的还是原来的静态 `index.html`。

### Telegram Instant View（可选，仅「公开」模式）

站点为「公开」时，给爬虫的店铺页里还有一段隐藏的 `<article id="gohan-iv">`：店名、封面、评分、地址、链接，以及全部点评和照片。

照片的 WebP 副本：AVIF 照片另存一份 WebP（`alt/<原 key>.webp`），给不支持 AVIF 的浏览器（iOS 16 以前、老电脑）和 Telegram 用。

- 网页上传时浏览器顺手编码一份，一起上传。
- 页面用 `<picture>` 让浏览器自己选，不需要脚本。
- Agent 上传（MCP / 上传链接）只有原图，每小时的 cron 用 Browser Run 里的 Chrome 每次转 4 张。Cloudflare Images 只在 Enterprise 套餐接受 AVIF 输入，Worker 本身在免费套餐的 CPU 限制内解不了 AVIF。
- 还没有副本的照片在 Instant View 里显示为「📷 N 张照片，在 Go飯 上看」的链接。

1. 打开 *My Templates*，输入任意一个店铺链接，例如 `https://gohan.openkiri.zip/p/xxxx`。
2. 把下面的规则贴进去，看右侧预览没问题就保存。
3. 点 *View in Telegram*，拿到带 `rhash` 的链接 `https://t.me/iv?url=<店铺链接>&rhash=<…>`。

在 Telegram 里发这种链接，预览上会出现 INSTANT VIEW 按钮。直接发店铺链接不会有这个按钮，除非模板提交给 Telegram 并被收录。

```
~version: "2.1"
?exists: //article[@id="gohan-iv"]
body: //article[@id="gohan-iv"]
title: $body//h1
site_name: "Go飯"
author: "Go飯"
cover: $body//figure[has-class("cover")]
@remove: $body//h1
@remove: $body//address
```

## Telegram 新点评通知（Telegraph + Instant View）

Telegram 只给有 Instant View 模板的域名显示 INSTANT VIEW 按钮，我们的域名还没被收录，但 telegra.ph 一直有。所以有新点评时，bot 往 `TELEGRAM_FEED_CHAT_ID` 发一条消息：

- 文字：店名、类型 · 地区、评价和点评人、点评原文（可展开的引用）、照片数，末尾两个链接「在 Go飯 打开」和「⚡ Instant View」。
- 链接预览固定用 Telegraph 页面，所以消息下面的卡片带 INSTANT VIEW 按钮。

细节：

- 每家店一个 Telegraph 页面（`places.telegraph_path`），在第一次发通知时创建。以后店铺或点评有改动就编辑同一页，所以旧消息里的链接打开的也是最新内容。删除店铺后页面会被清空（Telegraph 不能删页）。
- 页面包括封面、评价分布、评分、地址、链接，以及全部点评和照片（最多约 60 KB，放不下的点评显示为一个回到 Go飯 的链接）。
- **Telegraph 页面不受「仅成员」限制**：有链接的人都能看到朋友的点评和照片。照片走签名链接 `/pub/photos/<签名>/<key>`，不用登录就能打开；签名由 bot token 派生，换 token 后旧链接失效，页面下次更新时会换成新链接。
- 一条点评只通知一次（`reviews.announced_at`）。只有照片、还没有评价和文字的点评先不发，等第一次补上评价或文字时再发。上线前的点评都算已通知。
- 发送失败的通知由每小时的 cron 重试（14 天内的点评，每次最多 2 条）。agent 上传的 AVIF 照片转好 WebP 后，cron 也会顺手更新对应的页面。
- Telegraph 账号在第一次用时自动创建，access token 存在 D1 `settings` 表的 `telegraph_token` 里。
- 管理员给 bot 发 `/preview [店铺链接或 id]`，bot 会在当前聊天里发一条该店最新点评的通知样式（不带参数则用全站最新一条），不算正式通知。
- `TELEGRAM_FEED_CHAT_ID` 留空即关闭通知；`SITE_URL` 是消息和页面里链接用的站点地址。

## 目录

```
worker/        Cloudflare Worker
  index.ts     路由 + cron
  auth.ts      Telegram OIDC、会话、令牌
  access.ts    准入：群成员 / 白名单 / 审批
  telegram.ts  Bot API（查群成员、发审批消息、webhook）
  webhook.ts   Telegram webhook：审批按钮、/chatid、/preview
  feed.ts      新点评通知：Telegraph 页面、群消息、签名照片链接
  settings.ts  站点设置（浏览权限开关）
  og.ts        链接预览（Open Graph）与 Instant View 用的 HTML
  alt.ts       AVIF 照片的 WebP 副本（老浏览器和 Telegram 用；agent 上传的由 Browser Run 转换）
  links.ts     Google / 食べログ 链接解析与评分
  google.ts    Google key、预算和计数
  browser.ts   Browser Run：每天的时间和排队
  d1.ts        D1 行数统计和每日上限
  cache.ts     Cache API 小工具
  geocode.ts   Nominatim 反向地理编码（坐标 → 都道府県 / 市区町村）
  service.ts   店铺 / 点评 / 照片业务逻辑（REST 与 MCP 共用）
  mcp.ts       MCP（Streamable HTTP，无状态）
  limits.ts    令牌请求的限流与每日额度
shared/jp.ts   地区 / 都道府県 数据与地址解析（前后端共用）
src/           前端（genres.ts 为食べログ 类型表）
migrations/    D1 schema
```

## 已知限制

- 「仅成员」能让被刷时每个请求都很便宜（不碰 D1/R2），但请求仍会计入 Worker 调用次数。想在 Worker 之前就挡住，请绑定自定义域名并在 Cloudflare 后台加一条 **WAF 速率限制规则**（例如对 `/api/*` 每 IP 每分钟 60 次）。前端静态文件不经过 Worker，不计次数；`/` 和 `/p/*` 会先进 Worker：浏览器的请求直接转给静态文件，只有爬虫的请求才查 D1。
- 食べログ 没有公开 API，评分靠解析店铺页面。它会对 Cloudflare 的直接请求返回 403，所以 Worker 先直连、失败后用 Browser Run（`browser` 绑定，免费版可用，无需额外配置）。浏览器额度用完、被限流或页面改版时，会保留上一次的评分并稍后重试。
- 只贴 Google 链接时，会用 Places API 给出的店名去搜 食べログ（一次搜索页，搜索结果里已经有评分），名字互相包含才算同一家；连锁店有多家分店时，按 Google 地址里的町名 / 区名（如「上野」→「上野広小路店」「上野御徒町駅」）挑，还分不清就把候选列出来让人选。只贴 食べログ 时反过来，在店铺坐标 300 m 内搜 Google。
- Google 链接支持：浏览器地址栏里的 `google.com/maps/place/店名/@纬度,经度…`、App「分享」得到的 `maps.app.goo.gl/…`、`?q=店名` / `?query=…&query_place_id=…` 这类链接。短链接先由 Worker 带浏览器导航头展开，Google 不给跳转时再用 Browser Run 打开取最终地址。Worker 只展开短链接，不会去加载 Google Maps 页面本身（Google 会把数据中心来的请求跳到同意页 / 验证页），店名和坐标直接从链接里读，再用 Places API 搜索拿到评分。`?cid=` 链接里没有店名：添加时用填的店名、编辑时用店铺现有的名字和坐标去搜，只认 cid 完全一致的结果。
- 不管贴的是哪种 Google 链接，解析到 Google 店铺后一律存成官方的统一格式 `https://www.google.com/maps/search/?api=1&query=店名&query_place_id=…`（网页和 App 都能直接打开那家店）。解析失败时先存原链接；之后每小时的 Cron（每次最多 8 家，只调 Google API、不占 Browser Run，失败的 7 天后再试）或点「刷新评分」会用店名和坐标再解析一次（离店铺超过 500 米、或已属于别的店的结果不要），成功后换成统一格式。食べログ 链接一律存成店铺首页 `https://tabelog.com/…/数字/`。
- 评分刷新是每小时一次 Cron，每次刷新最旧的 4 家（14 天以内刷新过的跳过，还没有评分的优先），一天最多覆盖约 96 家。
- 店铺的都道府県 / 市区町村 优先从 Google、食べログ 或地址里解析，都没有时才用 OpenStreetMap Nominatim 按坐标反查（每秒最多 1 次）。旧数据会在 Cron 和首页加载时逐步自动补全。
