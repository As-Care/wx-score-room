# Cloudflare + 腾讯云 EdgeOne (EO) 新增子域名 CDN 加速 SOP（AI 协作指引）

> **用途**：将本文档直接提供给任意 AI，用于指导或协助给 `carelife.top`（或同架构域名）新增子域名接入 **腾讯云 EdgeOne 免费版 CDN**，回源到 **Cloudflare Workers / Pages / R2**。

---

## 1. 当前网络架构与不可违背的红线

### 1.1 现有拓扑
- **域名注册商**：腾讯云（`carelife.top`）
- **权威 DNS（NS）**：**托管在 Cloudflare**
- **CDN 加速层**：腾讯云 EdgeOne 免费版（站点 `carelife.top`，站点 ID：`zone-3ybgs8h9op5e`，接入方式：**CNAME 接入**）
- **源站层**：Cloudflare Workers / Cloudflare Pages / Cloudflare R2
- **流量路径**：
  `用户请求 -> 公共域名 (CF 灰云 CNAME) -> 腾讯云 EdgeOne 边缘节点 -> 专用回源域名 (CF 橙云自定义域) -> CF Worker / Pages / R2`

### 1.2 绝对红线（AI 指导时严禁违反）
1. **绝对不要把 NS 从 Cloudflare 切回腾讯云**：Cloudflare Worker / Pages / R2 的自定义域名绑定强依赖 CF 权威 DNS，切 NS 会导致全部回源域名失效。必须始终使用 EdgeOne **CNAME 模式**。
2. **公共域名在 CF DNS 中必须是「灰云（仅 DNS / DNS Only）」**：绝不能对指向 `*.eo.dnse1.com` 的 CNAME 开启 CF 小黄云（橙云），否则会形成双层代理环路或 525/522 报错。
3. **回源 Host 头部（回源域名）必须显式填写 CF 专用回源域名**：Cloudflare Workers / Pages / R2 依赖 TLS SNI 与 HTTP `Host` 路由到对应服务；若不修改回源 Host，EdgeOne 默认带公共域名回源，CF 会返回 404 / 522 / 1001。
4. **免费版勿碰付费项**：
   - `HTTP/3 (QUIC)` 标记「增值付费」，免费版不要开；
   - `站点级 DDoS 防护级别` 显示「未授权 / 不可编辑」属免费版正常现象（已自带基础平台 DDoS 防护），不要建议用户花钱升级。
5. **主域名 `carelife.top` 在 ICP 备案通过前保持原状不动**：目前主域名直连 CF R2 桶 `assets`，备案审核期间勿动主域名解析。

---

## 2. 已接入子域名清单（参考模板）

| 对外公共域名 | 业务类型 | 接入方式 / 源站 | EO 缓存规则 / 备注 |
| :--- | :--- | :--- | :--- |
| `wx-score-room.carelife.top` | 后端 API + WebSocket（CF Worker） | **直连 CF Worker（不走 EdgeOne）** | 实测 EdgeOne 免费版回源 CF 动态 API 反而变慢，已切回直连，**切勿再迁回 EdgeOne** |
| `score-room.carelife.top` | 静态图片/头像/二维码（CF R2） | EO -> `wx-score-room-cf-cdn.carelife.top` | 规则引擎：**自定义 30 天 + 强制缓存**（国内节点提速明显） |
| `wx-score-room-admin.carelife.top` | 管理后台 SPA（CF Pages） | EO -> `wx-score-room-cf-admin.carelife.top` | 遵循源站 `Cache-Control`（国内节点提速明显） |
| `resume-simple.carelife.top` | 静态展示页（CF Pages） | EO -> `resume-simple-cf.carelife.top` | 遵循源站 `Cache-Control`（国内节点提速明显） |

---

## 3. 新增子域名 CDN 加速标准执行顺序（Step-by-Step）

假设需要新增一个对外访问域名：`<pub>.carelife.top`（例如 `blog.carelife.top`）。

### Step 0：确定两个域名
- **对外公共域名**：`<pub>.carelife.top`（给用户/前端访问，走 EdgeOne）
- **CF 专用回源域名**：`<pub>-cf.carelife.top`（或 `<project>-cf-<role>.carelife.top`，仅给 EdgeOne 回源用，不对外暴露）

### Step 1：在 Cloudflare 绑定「专用回源域名」并自测通
1. 进入对应 Cloudflare 服务：
   - **CF Workers**：Worker → `设置` → `域和路由` → `添加` → `自定义域`
   - **CF Pages**：项目 → `自定义域` → `设置自定义域`
   - **CF R2**：存储桶 → `设置` → `自定义域` → `添加`
2. 填入 **CF 专用回源域名** `<pub>-cf.carelife.top` 并保存。
3. 等待状态变为绿色 **活动 / Active**（CF 会自动在 DNS 里创建橙云解析并签发 SSL 证书，通常 1~2 分钟）。
4. **必须先验证源站可访问**再进入下一步：
   ```bash
   curl -sI https://<pub>-cf.carelife.top
   ```
   确认返回正常状态码（如 `200` / `304` / 预期路由响应），无 SSL 报错。

### Step 2：在腾讯云 EdgeOne 添加加速域名
1. 登录腾讯云 EdgeOne 控制台 → 进入站点 `carelife.top` → 左侧 **`域名服务 -> 域名管理`** → 点击 **`添加域名`**。
2. 按下表精确填写：
   - **加速域名**：`<pub>.carelife.top`
   - **源站类型**：`IP / 域名`
   - **源站地址**：`<pub>-cf.carelife.top`
   - **回源协议**：`HTTPS`（端口 `443`）
   - **回源 HOST（自定义回源 Host 头）**：**开启 / 指定为 `<pub>-cf.carelife.top`**（⚠️ 关键项，切勿留默认！）
   - **IPv6 访问**：保持开启（跟随全局或按需开启）
3. 提交保存，记下 EdgeOne 分配的 **CNAME 地址**（格式通常为 `<pub>.carelife.top.eo.dnse1.com`）。

### Step 3：在 Cloudflare 切换公共域名 DNS（指向 EdgeOne）
1. **如果 `<pub>.carelife.top` 之前已经直接绑定在 CF Worker / Pages / R2 的自定义域里**：
   - 先回到对应 CF Worker / Pages / R2 的自定义域列表，**解绑/删除旧的 `<pub>.carelife.top`**（否则 CF 会锁定该域名记录，不允许你手动改 CNAME）。
   - 注意：只删旧的公共域名 `<pub>.carelife.top`，**千万不要删 Step 1 新建的 `<pub>-cf.carelife.top`**！
2. 打开 Cloudflare → `carelife.top` → 左侧 **`DNS -> 记录`**：
   - 点击 `添加记录`（或编辑已有记录）：
     - **类型**：`CNAME`
     - **名称**：`<pub>`
     - **目标**：`<pub>.carelife.top.eo.dnse1.com`（从 Step 2 复制的完整 EO CNAME）
     - **代理状态**：**关闭小黄云（显示灰色「仅 DNS / DNS Only」）**
   - 保存。

### Step 4：在 EdgeOne 签发免费 HTTPS 证书并确认生效
1. 回到腾讯云 EdgeOne → `域名管理`，等待 1~2 分钟刷新，直到 `<pub>.carelife.top` 状态变为绿色 **`已生效`**。
2. 点击该行 **`HTTPS 配置 -> 配置`**：
   - 选择 **`申请免费证书`**（或自动部署免费证书），等待变为绿色 **`已部署`**。
   - 确认已开启 **强制 HTTPS 跳转**（全局配置已开启时自动继承）。

### Step 5：按业务类型配置 EdgeOne 缓存规则（规则引擎）
进入 EdgeOne → 左侧 **`站点加速 -> 规则引擎`** → 编辑或新增规则（如 `wx-score-room缓存策略`），点击 `保存并发布`：

- **场景 A：动态 API / WebSocket 接口**
  - 条件：`HOST` `等于` `<pub>.carelife.top`
  - 操作：`节点缓存 TTL` → `行为：不缓存`
  - 同时确认站点全局配置 **`网络优化 -> WebSocket`** 为开启状态（当前全局已开，超时 5 分钟）。
- **场景 B：R2 对象存储 / 纯静态图片资源（文件名带时间戳或哈希、不可变）**
  - 条件：`HOST` `等于` `<pub>.carelife.top`
  - 操作：`节点缓存 TTL` → `行为：自定义时间` → `30 天` → **`强制缓存：开启`**
- **场景 C：CF Pages 前端 SPA / 静态站点（含 `index.html`）**
  - 默认可不加强制缓存，让其 **`遵循源站 Cache-Control`**（CF Pages 会自动对带哈希的 `assets/*` 长缓存，对 `index.html` 短验证，防止发新版后用户一直看到旧页面）。

### Step 6：终端验收（必须全部通过）
```bash
# 1. 检查 CNAME 已指向 EdgeOne（不可是 CF IP 直连）
dig +short CNAME <pub>.carelife.top

# 2. 检查 HTTPS 响应头，确认含 eo-log-uuid 且状态码正常
curl -sI https://<pub>.carelife.top

# 3. 若为静态资源，连续请求两次检查命中（第二次应出现 eo-cache-status: HIT）
curl -sI https://<pub>.carelife.top/<sample-asset> | grep -iE "http/|cache-control|eo-"

# 4. 若为动态 API，确认不被缓存（Cache-Control: no-store / eo-cache-status: MISS）
curl -sI https://<pub>.carelife.top/api/health | grep -iE "http/|cache-control|eo-"
```

---

## 4. 备案与国内加速上线结论（2026-12-10 已完成）

`carelife.top` 已完成 ICP 备案并在腾讯云 EdgeOne 切换为 **全球可用区（含中国大陆加速节点）**，上线后实测结论如下：
1. **静态资源（R2）、管理后台与静态站点（CF Pages）**：走 EdgeOne 国内节点提速明显，保持现状。
2. **动态 API（`wx-score-room.carelife.top`）**：走 EdgeOne 免费版回源 Cloudflare Worker 反而比直连更慢，**已切回直连 CF Worker**；后续切勿再将动态 API 迁回 EdgeOne。
