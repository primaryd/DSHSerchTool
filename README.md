# dsh-web-search-lightpanda

独立的 DSH 本地联网搜索插件，默认使用 [Lightpanda](https://github.com/lightpanda-io/browser)（失败时回落 Playwright Chromium）。

## 安全可关闭

- 不覆盖 DSH 官方 `web` 配置，不强制替换 `web_search` / `web_fetch`。
- 启用后仅注册两个可选提供方：`lightpanda-search`（搜索）与 `lightpanda-article`（正文抓取），以及独立工具 `lightpanda_search`。
- 关闭插件后，这些提供方与工具立即注销；DSH 官方搜索保持原样。

## 使用

1. 在「设置 → 网页搜索与获取设置」中把搜索提供方选为 `Lightpanda local search (Bing / 360)`（id: `lightpanda-search`），或在 agent 中直接调用 `lightpanda_search` 工具。
2. 需要本地抓取正文时可选择 `Lightpanda article text`（id: `lightpanda-article`）。

## 依赖

搜索与抓取正文**优先走纯 HTTP**（只需宿主自带 `fetch`，Node 18+），不需要浏览器可执行文件。下面两项仅在页面需要 JS 渲染 / 过验证码时才会用到，缺失不会影响提供方注册与大部分搜索：

- Node.js 22+（无额外 npm 依赖；`node:sqlite` 可选用于缓存持久化）
- [Lightpanda](https://github.com/lightpanda-io/browser) 可执行文件（默认 `/usr/local/bin/lightpanda`，可通过 `LIGHTPANDA_BIN`、插件配置 `lightpandaBin` 或 `lightpandaCdpUrl` 修改）
- 可选：Playwright + Chromium，作为 Lightpanda 失败/受限时的保底引擎（通过 `PLAYWRIGHT_MODULE` 或标准 node_modules 解析）

## 配置

在 bundle 的 `cordis.patch.yml` 中可调整：`browserEngine`、`lightpandaCdpUrl`、`lightpandaBin`、`lightpandaAutoStart`、`lightpandaFailThreshold`、`lightpandaCooldownMs`、`timeoutMs`、`fetchTimeoutMs`、`maxConcurrency`、`idleMs`。

所有配置在每次 `apply()`（含 HMR 重载）时从零重新推导，非法值会被夹到安全区间，旧的 CDP 地址 / 冷却状态不会残留：

| 配置 | 默认值 | 有效范围 / 说明 |
| --- | --- | --- |
| `browserEngine` | `lightpanda` | `lightpanda` 或 `chromium`，其它值回落到 `lightpanda` |
| `lightpandaCdpUrl` | `http://127.0.0.1:9222/` | 仅接受带端口的 http(s) URL |
| `lightpandaPort` | — | 1–65535，用于从端口构造 CDP 地址 |
| `lightpandaBin` | `LIGHTPANDA_BIN` 或 `/usr/local/bin/lightpanda` | 非空字符串 |
| `lightpandaAutoStart` | `true` | 端点未监听时自动拉起 serve |
| `lightpandaFailThreshold` | `3` | 1–100，连续失败多少次后降级到 Chromium |
| `lightpandaCooldownMs` | `600000` | 0–3600000，降级后多久重试 Lightpanda |
| `timeoutMs` | 插件默认 | 1000–120000，单次搜索总预算 |
| `fetchTimeoutMs` | 插件默认 | 1000–120000，单次正文抓取预算 |
| `maxConcurrency` | 插件默认 | 1–16，并发搜索上限 |
| `idleMs` | 插件默认 | 0–3600000，空闲多久关闭浏览器 |

单次请求的 `maxResults`（搜索提供方与 `lightpanda_search` 工具）会夹到 1–20，默认 8；超出会截断并标记 `truncated: true`，返回来源仅包含 `url`、`title`、`snippet`、`summary`、`publishedAt` 字段。

两个引擎（Lightpanda 的 CDP 连接与 Playwright Chromium）各自持有独立的浏览器句柄与启动 Promise，互不覆盖；连续失败降级时只丢弃 Lightpanda 连接，不会误关正在工作的 Chromium。

缓存默认位于 `~/.cache/dsh-web-search-lightpanda/pages.db`，可用 `WEB_SEARCH_CACHE_DB` 覆盖。
