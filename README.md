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

- Node.js 22+（无额外 npm 依赖；`node:sqlite` 可选用于缓存持久化）
- [Lightpanda](https://github.com/lightpanda-io/browser) 可执行文件（默认 `/usr/local/bin/lightpanda`，可通过 `LIGHTPANDA_BIN`、插件配置 `lightpandaBin` 或 `lightpandaCdpUrl` 修改）
- 可选：Playwright + Chromium，作为 Lightpanda 失败/受限时的保底引擎（通过 `PLAYWRIGHT_MODULE` 或标准 node_modules 解析）

## 配置

在 bundle 的 `cordis.patch.yml` 中可调整：`browserEngine`、`lightpandaCdpUrl`、`lightpandaBin`、`lightpandaAutoStart`、`lightpandaFailThreshold`、`lightpandaCooldownMs`、`timeoutMs`、`fetchTimeoutMs`、`maxConcurrency`、`idleMs`。

缓存默认位于 `~/.cache/dsh-web-search-lightpanda/pages.db`，可用 `WEB_SEARCH_CACHE_DB` 覆盖。
