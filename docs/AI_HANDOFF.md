# wx-score-room 项目交接文档（AI Handoff Guide）

> **适用对象**：接手本项目日常迭代、修复与小功能开发的 AI 助手。  
> **最后更新**：2026-12-10

---

## 1. 项目概览与技术栈

本项目是一套三端联动的**微信小程序打牌记分与对账系统**，仓库为 Monorepo 结构（`packages/`）：

| 模块路径 | 角色 | 技术栈 | 部署方式 |
| :--- | :--- | :--- | :--- |
| `packages/server` | 后端 API + WebSocket 实时推送 + 定时任务 | Cloudflare Workers + TypeScript + Hono + D1 (SQLite) + R2 + Durable Objects (`RoomDO`) | 推送 GitHub `main` 分支触发 Cloudflare 自动部署 |
| `packages/miniprogram` | 微信小程序客户端 | 原生小程序（WXML/WXSS/JS）+ `@vant/weapp` + `ec-canvas` (ECharts) | 微信开发者工具本地编译、自测、上传提审 |
| `packages/admin` | 运营管理后台 | Vue 3 + Vite 5 + Vue Router + Arco Design Vue + SVG | 推送 GitHub `main` 分支触发 Cloudflare Pages 自动部署 |

---

## 2. 线上环境与核心资源标识

- **Git 仓库**：`git@github.com:As-Care/wx-score-room.git`（默认分支 `main`）
- **微信小程序 AppID**：`wx4681bcb28c372453`
- **Cloudflare Worker 名称**：`wx-score-room`（配置文件：`packages/server/wrangler.toml`）
- **Cloudflare D1 数据库**：`wx_score_room_db`（Binding: `DB`，ID: `2858e78d-5e9a-40bd-8593-68ee660e7187`）
- **Cloudflare R2 存储桶**：`wx-score-room-bucket`（Binding: `AVATARS`）
- **Durable Object**：`RoomDO`（Binding: `ROOM_DO`，采用 WebSocket Hibernation API）
- **Cron 定时任务**：`*/30 * * * *`（每 30 分钟清理单人超时空房 + 处理多人超时不活跃房间）
- **线上域名**（静态资源与管理后台前置腾讯云 EdgeOne 国内加速节点，动态 API 直连 CF Worker，详见 [`docs/EDGEONE_CDN_SOP.md`](./EDGEONE_CDN_SOP.md)）：
  - 后端 API / WS：`https://wx-score-room.carelife.top`（`wss://wx-score-room.carelife.top/api/room/ws`，**直连 Cloudflare Worker，不走 EdgeOne**）
  - 静态资源 / 头像 / 小程序码：`https://score-room.carelife.top`（EdgeOne 国内节点加速回源 R2）
  - 管理后台：`https://wx-score-room-admin.carelife.top`（EdgeOne 国内节点加速回源 CF Pages）

---

## 3. 代码目录与职责速查

### 3.1 后端 (`packages/server`)
- `schema.sql`：完整 D1 建表 SQL 与索引参考。
- `src/index.ts`：Hono 入口、CORS、`/api/health`、路由挂载、`scheduled()` Cron 处理器。
- `src/types.ts`：Bindings、DB Row TypeScript 类型定义。
- `src/db/schema.ts`：`ensureSchema()` 冷启动自动补齐存量库缺失列（`tea_mode`、`has_viewed_settle`、`users.status`、`users.is_guest`）、`system_configs` 表与查询索引。
- `src/utils/response.ts`：`AppError`、`jsonOk`、`jsonErr`、`handleRouteError`（所有 JSON 接口强制返回 `Cache-Control: no-store, no-cache, must-revalidate`）。
- `src/utils/math.ts`：`roundScore`、`parsePositiveScore`、`parseNonNegativeScore`、`parsePositiveInt`。
- `src/utils/auth.ts`：
  - Admin 鉴权：支持环境变量 `ADMIN_USERNAME` / `ADMIN_PASSWORD` / `ADMIN_TOKEN_SECRET`，签发 7 天有效期的 HMAC-SHA256 Token；
  - 小程序用户鉴权：`authenticateUser()`（严格拒绝 `id=0` 系统虚拟账号与 `is_guest=1` 虚拟牌友，拒绝凭空注册未知 Token）、`dbGetOrCreateUser()`、`fetchOpenId()`。
  - 正式登录需要 `WX_APPID` 和 `WX_SECRET`。本地联调如需测试账号，在 `packages/server/.dev.vars` 设置 `ALLOW_LOCAL_MOCK_LOGIN=true` 并通过本机回环地址访问 Wrangler。公网接口拒绝测试登录和此前签发给测试账号的会话。
- `src/do/RoomDO.ts`：房间实时广播网关，维护在线用户 ID（WebSocket Tags）、`ping/pong` 心跳、`online_status` 与 `update` 广播。
- `src/services/ledger.ts` 和 `src/services/billPage.ts` 负责记分、撤销、账单分页与按局走势。新房间的总笔数、有效笔数和玩家收支随流水在同一个 D1 批次内更新。旧房间的计数列为 `NULL`，继续查询原始流水，无需回填。
- `src/services/room.ts`：
  - `getSystemConfigs()` / `parseTimeoutMinutes()`（默认单人空房 30 分钟、多人不活跃 60 分钟，均可通过后台配置）；
  - `fetchRoomFullState()`（房间、成员含 `is_guest`/`has_tx`、流水统一快照）；
  - `broadcastRoomUpdate()`；
  - `deleteRoomCascade()`（级联删流水、成员、房间及仅属该房间的 `guest_r{roomId}_*` 虚拟牌友）；
  - 建房和战绩首页调用 `maintainRooms(env, userId)`，仅检查本人创建或参与的房间。定时任务不传用户 ID，按活跃房间 ID 分批处理，每批最多 8 间。处理前复核版本号和过期条件。超时空房删除，多人房有有效流水时结算并广播。后台手动清理 `cleanupExpiredRooms()` 只删除过期单人空房。
  - `getWechatAccessToken()`（实例级内存缓存）。
- `src/routes/user.ts`：登录、`/api/user/me`（带 `active_room`）、资料更新、R2 头像上传/代理、`/api/user/history`（支持 `range=all|week|month|year`）、`/api/user/friend-detail`（两人交手详情与共同房间）、`/api/config`（免登录公开公告与维护开关）。
- `src/routes/room.ts`：小程序码（R2 缓存）、建房、进房、茶水配置、记分（支持房主代虚拟牌友出分）、原子防并发撤销、轮询、结算、确认查看结算单、房主删房、添加/改名虚拟牌友、成员退房、房主移出成员、转让房主、手动广播、WS 握手。
- `/api/user/history` 第 2 页起可带 `history_only=1`，客户端保留首屏的统计、好友排行与备注。不带参数的旧客户端仍会收到完整响应。
- `/api/room/trend` 仅供已结算房间成员调用。按时间和 ID 倒序返回每页最多 1,000 笔有效流水，每项为 `[出分人ID, 收分人ID, 扣分, 实得]`，后两项以 0.01 分为单位。跨页必须核对房间版本。
- `src/routes/admin.ts`：后台登录、大盘总览（含近 7 天趋势）、用户列表/封禁/对局明细、房间列表（状态筛选/排序）/详情（`/api/admin/room/detail`）/流水/强结/删除/一键清理过期房、系统配置读写。

### 3.2 小程序 (`packages/miniprogram`)
- `app.js` / `app.json` / `app.wxss`：全局请求封装（支持 `silent` 静默模式、鉴权防抖）、`wx.getUpdateManager()` 自动更新提示、全局夜间护眼模式（`theme: 'light' | 'dark'` + `applySystemTheme` + `.theme-dark` 样式体系）。
- `utils/format.js`：UTC 时间解析、对局时长格式化、浮点精度修正 `sanitizeScore`、流水局数标（`R1/R2...`）与扫码提取 6 位房号。
- `shared/score.js` 提供分值换算、茶水预览、同分排序和结算方案。为适应微信打包范围，纯计算模块放在小程序目录内，后台和 Worker 直接引用。各端的 `utils/format.js` 和 `utils/settle.js` 保留原调用入口。
- `utils/upload.js`：头像上传封装。
- `pages/index/*`：首页（公告栏、进行中房间快捷恢复横幅、头像昵称设置卡、建房/输房号/扫码三卡片、战绩中心入口、下拉刷新、护眼模式切换）。
- `pages/offline/*`、`pages/offline-history/*`、`utils/offlineLedger.js`：首页「离线记分本」与底部「离线战绩」入口。支持自定义玩家、点击即切玩家选择器、成对加减分、按笔撤销、清分/清空双模式重开、本局结算存档（含复制文字结算单）及独立离线战绩查看与删除。数据仅存于微信本地缓存 `offlineScoreLedger` 与 `offlineScoreHistory`，0 网络依赖且不计入联机战绩。
- `pages/room/index.js` 管理页面状态、生命周期和快照。连接、账单、成员、备注、茶水、记分、结算和走势分别由同目录的 `connection`、`bills`、`members`、`remarks`、`tea`、`scoring`、`settlement`、`trend` 模块提供。模板由 `index.wxml` 按原顺序引入，样式由 `index.wxss` 从 `styles/` 引入。
- 已结算房间首次展开走势才初始化 ECharts。优先复用已加载的完整总账，否则读取走势接口。旧服务端缺少该接口时回退到账单分页。曲线按房间版本缓存，退出页面释放图表。
- `pages/profile/*`：战绩中心（时间筛选 `全部/本周/本月/今年`；历史对局列表支持房主左滑删除；我的战友排行 + 点击查看两人交手详情弹窗）。

### 3.3 管理后台 (`packages/admin`)
- `src/utils/request.js`：统一请求封装、401 自动跳转登录。
- `src/utils/format.js` / `src/utils/settle.js`：分数/时间格式化、极简结算方案算法。
- `src/components/ThemeSwitch.vue`：亮/暗主题切换。
- `src/views/Login.vue` / `Dashboard.vue`：登录与框架布局。
- 后台各路由按需导入 Arco 组件、图标和样式。`src/views/Overview.vue` 使用 `src/components/ActivityChart.vue` 绘制近 7 天 SVG 双轴趋势，支持图例切换、每日明细、键盘焦点与深色模式。
- `src/views/Rooms.vue`：房间管理、状态筛选、一键清理过期房、强制结算、响应式房间对账详情抽屉（玩家积分榜含紫色「虚拟牌友」标签 + 极简结算方案 + 记账流水 + 导出 UTF-8 BOM CSV），支持路由 `?room_id=...` 直达展开。
- `src/views/Users.vue`：用户列表、排序、封禁开关、战绩对账单弹窗（点击房间号 `↗` 直达房间详情抽屉）。
- `src/views/Settings.vue`：小程序公告、单用户最大活跃房间数、单人空房超时清理时间、多人无活动自动结算/清理时间、系统维护模式。

---

## 4. 数据库核心约定与不变量

1. **系统虚拟茶水账号**：`users.id = 0, openid = 'system_tea_vault'` 仅作纯缴茶水的外键占位，**所有用户统计、登录鉴权、后台列表、战友榜都必须排除 `id = 0`**（`WHERE id > 0`）。
2. **房内虚拟牌友**：`users.is_guest = 1, openid = 'guest_r{roomId}_{ts}_{rand}'`：
   - 严禁登录或连 WS（`COALESCE(is_guest, 0) = 0`）；
   - 后台大盘人数、用户统计表、小程序「我的战友」排行均排除 `is_guest = 1`；
   - 仅允许**当前房主**在 `/api/room/score` 中以 `from_user_id` 代本房虚拟牌友出分；
   - 不允许将房主转让给虚拟牌友。
3. **有效已结算对局统计口径**（小程序与后台必须保持完全一致）：
   - `r.status = 1`
   - `EXISTS (SELECT 1 FROM transactions t WHERE t.room_id = r.id AND t.is_undone = 0)`
   - `(SELECT COUNT(1) FROM room_users ru WHERE ru.room_id = r.id) > 1`
4. **分数精度与并发安全**：
   - 所有写入/读取均用 `ROUND(..., 2)` 与 `roundScore()`；
   - 撤销在同一 D1 批次内用相同的有效流水条件更新玩家分值、房间茶水和计数，最后标记撤销。重复请求不应再次改变余额。新房间与成员初始化时需显式写入零计数，存量库由 `ensureSchema()` 增补可空字段与索引。

---

## 5. 接手开发的红线与避坑清单（MUST READ）

Git 忽略 `node_modules/`、`.wrangler/` 和微信私有配置 `project.private.config.json`。保留微信编译依赖 `packages/miniprogram/miniprogram_npm/`、小程序 Yarn 锁文件和服务端 npm 锁文件。

1. **严禁提交 `packages/admin/package-lock.json`**：macOS 生成的 lockfile 会导致 Cloudflare Pages Linux 构建时 Rollup 平台二进制包解析失败（如果 `npm install` 生成了该文件，提交前务必删除）。
2. **不要在本地跑生产 `wrangler deploy`**：本地 Wrangler OAuth 已过期；**部署方式统一为 `git push origin main`**，由 Cloudflare Git 集成自动构建部署。
3. **小程序鉴权失败的 HTTP 状态码约定**：
   - 普通登录态失效（`authenticateUser`）必须返回 **HTTP `200` + JSON `code: 401`**（兼容老版本线上小程序，防止误触发死循环刷用户）；
   - 账号封禁返回 **HTTP `403`**（前端弹「账号已停用」）；
   - 管理后台鉴权失败返回 **HTTP `401`**。
4. **保护小程序经典布局**：未经用户明确要求，不要大幅重排 `pages/index`（大头像卡片 + 右对齐副标题 + 3 动作卡 + 底部历史入口 + 顶部活跃房横幅）和 `pages/room`（茶水卡片 + 在线状态条 + 玩家横向区 + 流水区）的视觉结构。
5. **微信审核文案合规**：小程序端涉及记分的功能统一使用**积分 / 分值 / 茶水费 / 对账**等中性趣味文案，**避免出现金额、元、现金、赌资、转账兑付等敏感词**。
6. **尊重用户已明确拒绝的功能**：
   - 不要加「记分震动反馈 / 实时到账弹窗气泡」；
   - 不要在后台设置页加「默认管理员密码安全提醒横幅」。
7. **深色模式联动**：若后续给小程序新增页面、卡片或弹窗，务必同步写 `.theme-dark` 样式；脱离 `.page-container` 的 `<van-popup>` 需在内部容器单独绑定 `{{theme === 'dark' ? 'theme-dark' : ''}}`。
8. **不要再将动态 API 迁往 EdgeOne**：`carelife.top` 已完成 ICP 备案并切完 EdgeOne 国内加速节点，实测静态站点 / 管理后台 / R2 提速明显，但动态 API（`wx-score-room.carelife.top`）走 EdgeOne 免费版回源 Cloudflare Worker 反而变慢，现已切回**直连 Cloudflare Worker**，后续切勿再把动态 API 迁回 EdgeOne。

---

## 6. 每次改动后的标准验证命令

在仓库根目录使用 Node.js 22.13 或以上版本。首次验证先在 `packages/server` 运行 `npm ci`，在 `packages/admin` 运行 `npm install --no-package-lock`。

```bash
# 本地打包，不部署
(cd packages/server && WRANGLER_SEND_METRICS=false npx wrangler deploy --dry-run)
(cd packages/admin && npm run build)

# 小程序语法、页面和模板事件、模拟画布、Vue 组件、D1 迁移及业务回归
node --check packages/miniprogram/app.js
find packages/miniprogram/pages packages/miniprogram/utils packages/miniprogram/shared -name '*.js' -exec node --check {} \;
node --test tests/*.cjs tests/*.mjs
```

---

## 7. 待完成的非代码事项（运维/发布）

- [ ] **微信小程序提审**：在微信开发者工具重新编译自测 → 点击上传 → 微信公众平台提交审核（确认服务器域名白名单包含 `wx-score-room.carelife.top` 与 `score-room.carelife.top`）。
- [ ] **Cloudflare R2 生命周期规则**：在 `wx-score-room-bucket` 的 `设置 -> 对象生命周期规则` 中为 `qrcodes/` 前缀添加 30 天自动删除规则。
- [x] **ICP 备案通过并切换 EdgeOne 国内加速**（2026-12-10 已完成：静态站点 / 管理后台 / R2 保留走 EdgeOne 国内节点提速显著；动态 API `wx-score-room.carelife.top` 因免费版回源 CF 反而变慢，已切回直连 CF Worker，不再迁往 EdgeOne）。
- [ ] **Cloudflare Workers Secrets 核对**：确认生产环境已配置 `WX_APPID`、`WX_SECRET`、`ADMIN_USERNAME`、`ADMIN_PASSWORD`、`ADMIN_TOKEN_SECRET`。
