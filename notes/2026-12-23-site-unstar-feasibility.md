# 站点内 Unstar 功能可行性调研

日期：2026-12-23
问题：静态站点（GitHub Pages）里直接对某个 repo 执行 unstar，可行吗？

## 结论（TL;DR）

**可行，且比预期干净。** 推荐方案 A：站点内运行时输入 fine-grained PAT（仅 Starring 权限），浏览器直连 `DELETE /api.github.com/user/starred/{owner}/{repo}`。零后端、CORS 已实测通过、权限爆炸半径极小（最坏=别人替你 star/unstar），且项目现有的周级 prune 逻辑自动完成后续数据对账。估计 1–2 小时实现，只动 `site/index.html`。

## 关键事实（全部一手验证，2026-12-23 实测）

### 1. CORS 无障碍（决定性证据，curl 实测）

浏览器从 `coreycao.github.io` 直连 api.github.com 的预检请求**直接通过**：

```
OPTIONS https://api.github.com/user/starred/octocat/Hello-World
  Origin: https://coreycao.github.io
  Access-Control-Request-Method: DELETE
  Access-Control-Request-Headers: authorization
→ HTTP 204
  access-control-allow-origin: *
  access-control-allow-methods: GET, POST, PATCH, PUT, DELETE
  access-control-allow-headers: Authorization, Content-Type, ...
```

带 `Authorization` 头的非简单请求（DELETE）正好落在 allow-headers/methods 内，`*` origin 对任意站点生效。**结论：静态站点无需任何代理即可调用鉴权 API。**（GET 响应同样带 `access-control-allow-origin: *`。）

### 2. Unstar 端点与最小权限（官方 REST 文档确认）

`DELETE /user/starred/{owner}/{repo}` → 204。fine-grained token 要求：

- **"Starring" user permission (write)** —— 这是账户级权限，与 repo 访问无关
- "Metadata" (read) —— 所有 fine-grained token 强制自带，无需单独勾选

即用户可以建一个**只会 star/unstar、其他什么都做不了**的 token。经典 PAT 则需要 `public_repo`（或 `repo`）这种宽 scope，不推荐。

站点数据里的 repo 全部来自公开 star 列表（CI 用 GITHUB_TOKEN 拉 `/users/{owner}/starred`，本来就只见公开 repo），所以 unstar 目标全是公开 repo，无权限边界问题。

### 3. OAuth 替代路线被 CORS 堵死（实测）

纯静态页想"免贴 token"，唯一思路是 OAuth Device Flow（为 public client 设计，理论上可无 client_secret）。但实测：

```
OPTIONS https://github.com/login/device/code        → 404, 无任何 access-control-* 头
OPTIONS https://github.com/login/oauth/access_token  → 404, 无任何 access-control-* 头
```

浏览器会拦截这两个跨域调用 → device flow 无法在纯静态页完成。走标准 OAuth 就必须加一个 serverless 函数（Cloudflare Worker/Vercel）持有 client_secret，对个人自用项目过重。

## 方案对比

| 方案 | 思路 | 后端 | Token | 评价 |
|---|---|---|---|---|
| **A. 浏览器直连 + 运行时 PAT** ✅ | 用户在站点设置面板粘贴 fine-grained PAT（仅 Starring RW），存 localStorage；点 unstar 时浏览器直接 DELETE | 无 | 仅 Starring RW，泄露爆炸半径≈"别人替你点星" | 推荐。工作量 ~1–2h，只改 `site/index.html` |
| B. 跳转 GitHub 原生 star 按钮 | 卡片链接到 `github.com/{owner}/{repo}`，用户自己去点星 | 无 | 无 | 零风险但只是导流，不满足"站内 unstar"；且 repo 名本来就链接过去，≈没有功能 |
| C. 标准 OAuth + serverless 函数 | Worker 持 client_secret 完成 web/device flow 换 token | 需要 | OAuth token | 体验最好但引入外部依赖和运维，个人项目不值 |
| D. 本地隐藏（假 unstar） | localStorage 黑名单把卡片藏掉 | 无 | 无 | 需求偏离：用户想真 unstar，不是眼不见为净 |

## 推荐设计（方案 A）

**数据流**：点 unstar → `DELETE` 成功 → 卡片乐观移除 → `localStorage` 记 `unstarred:{full_name}` → 下一次周级 CI 跑 `pruneUnstarredRepos`（已存在）把该 repo 从 `data/classifications.json` 里清掉并重新部署 → localStorage 标记随数据自然对齐（加载时忽略已被 prune 的 key，避免无限残留）。

**UI**：
- header 加 ⚙️ 设置面板：粘贴 token（输入框 `type=password`），"验证并保存"按钮
- 验证方式：用站点自身数据里的第一个 repo 调 `GET /user/starred/{owner}/{repo}`（预期 204，因为它必然在 star 列表里）——一次调用同时验证 token 有效 + Starring scope 生效，不用碰 `GET /user`（它有额外的 Profile 权限问题）
- 没配 token 时卡片不显示 unstar 按钮（或点击时提示），避免无 token 的访客困惑
- 卡片上 ☆ 按钮 → confirm（或撤销式 toast，防误触）→ DELETE → 移除
- 设置面板提供"清除 token"入口

**安全分析与缓解**：
- token 只存浏览器 localStorage，永不进仓库/CI/日志
- 泄露面 = localStorage + 页面 XSS。缓解：a) 权限最小化（仅 Starring RW，泄露最坏后果是别人替你 star/unstar，无代码/数据访问）；b) 建议用户设 90 天过期；c) 站点渲染已全程 `esc()`，可再加 CSP `<meta>` 标签（GitHub Pages 不支持响应头，meta 表达式可行：`connect-src api.github.com`）
- 不需要 localStorage 以外的持久化，浏览器一清就没了

**边界情况**：
- fine-grained token 的 Repository access 若选 "Only select repositories"，unstar 公开 repo 理论上不受限（Starring 是账户权限），但未逐一验证——文档建议直接选 All repositories，反正权限只有 Starring，无额外风险
- 限流：fine-grained PAT 5,000 req/h，手动 unstar 场景远够
- 未配 token/访客 = 纯浏览，现有行为完全不变——功能是渐进增强

**工作量**：`site/index.html` 约 +100–150 行 JS + 一个设置面板；`src/`、CI、workflow 均无需改动。

## 开放问题（实现时再验）

1. fine-grained token 选 "Only select repositories" 时 unstar 是否 403（见上，选 All 可绕开）
2. 撤销式 toast vs confirm 对话框的取舍（防误触 vs 实现简单）
3. 是否顺带在站点加"刷新现在跑一次 CI"按钮——**不建议**：workflow_dispatch 需要远宽于 Starring 的 token，违背权限最小化原则
