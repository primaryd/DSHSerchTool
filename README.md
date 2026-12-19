# dsh-web-search-lightpanda

[![CI](https://github.com/primaryd/DSHSerchTool/actions/workflows/ci.yml/badge.svg)](https://github.com/primaryd/DSHSerchTool/actions/workflows/ci.yml)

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

- Node.js **20+**（`package.json` 声明 `engines.node >= 20`；无额外 npm 依赖）。缓存持久化用内置 `node:sqlite`，自 **Node 22.5** 起可用；更早的运行时自动降级为进程内缓存，功能不受影响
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

## 行为契约（2026-12-19 迭代后）

- **搜索**：`maxResults` 夹到 1–20（默认 8，负数夹到 1，`NaN` 回落默认）；结果统一为 `url/title/snippet/summary/publishedAt`，带 `truncated`；空查询抛 `WEB_INVALID_QUERY`。
- **抓取**：仅允许 http(s)、拒绝内嵌凭据与私有/回环/保留网段；重定向逐跳校验，最多 5 跳；HTTP 4xx/5xx 直接作为结果返回（不再升级浏览器）；成功结果带 `finalUrl` 与 `truncated`；响应有内容类型白名单、字符集探测、`Content-Length` 与流式字节上限、拦截页识别。
- **错误码**：`WEB_SEARCH_TIMEOUT` / `WEB_SEARCH_CANCELLED`（调用方取消统一用该码）/ `WEB_SEARCH_BLOCKED` / `WEB_SEARCH_FAILED`、`WEB_FETCH_TIMEOUT` / `WEB_FETCH_BLOCKED` / `WEB_FETCH_TOO_LARGE` / `WEB_FETCH_FAILED`、`WEB_INVALID_QUERY` / `WEB_INVALID_URL`。Playwright 原始错误文本不再直接外泄。
- **兼容**：`available()` 只依赖宿主 `fetch`，不要求浏览器二进制存在；搜索与抓取提供方可用性相互独立；`apply()` 每次（含 HMR）重置配置并按范围夹取；`dispose()` 幂等。
- **缓存与并发**：页面/正文抓取同 key 单飞合并；页面缓存 TTL 8 分钟；正文缓存支持 ETag/Last-Modified 条件请求与 304 复用；LRU 上限淘汰；SQLite 写入合并并摊销清理；缓存库路径可用 `WEB_SEARCH_CACHE_DB` 指定。

## Round-2 已上线能力

- **360 移动端入口**：中文查询主用 `m.so.com/s`（桌面 `www.so.com` 在受限网络会被 302 到验证码页）。解析 `data-pcurl` 卡片（`h3.res-title`、`p.g-main`），桌面 `res-list` 保留兼容。移动端单页（`SO_PAGING_ENABLED = false`）。
- **年份查询处理**：`stripTimeTerms` 剥离裸年份，`filterYearOnlyResults` 丢弃「只命中日期、不命中主题词」的行（保留 ≥2 条时生效）——`2026 最新 AI 模型` 实测 8 条 → 5 条且全部为 AI 榜单。
- **排名融合**：`fuseByRrf`（RRF）+ `bm25Scores` + `rerank` + `selectDiverse`；离线评测 NDCG@5 0.9205（基线 0.9122）。
- **相关性闸门**：`wholeRuns` / `onTopicSource` / `keepRelevant` / `isWordLookupQuery`。

评测与实测数据见 [docs/r2-quality-report.md](docs/r2-quality-report.md)；CI/测试矩阵与 todo 结论见 [docs/r3-qa.md](docs/r3-qa.md)。

### 已知限制

- **360 限流**：受限网络下 `www.so.com` 返回 302 → `qcaptcha.so.com`，插件判定 `WEB_SEARCH_BLOCKED` 并回退 Bing，不会伪造结果；每次中文查询多付一次 302 探测（约 0.3 s）。移动端分页 `pn=2` 尚未验证。
- **混合查询**：`如何用 Python 实现决策树` 这类句首为虚词的查询，引擎会把「如何」当主题，返回词典/歌曲页；360 移动端与 Bing 直连均复现，属查询侧句式问题。
- **非年份查询**不做通用 on-topic 硬过滤（过滤后可能清空，故仅在年份查询上启用）。
- **4xx/5xx 语义**：README 契约写「作为结果返回」，而 `test/qa-contract.test.mjs:242` 的 todo 记录实际为抛出 `WEB_FETCH_FAILED`，二者待统一（见 [docs/r3-qa.md](docs/r3-qa.md) §3）。
- **未纳入 CI**：真实网络/浏览器路径（`scripts/bench.mjs`、`scripts/live-probes.mjs`、`test/live-probe.mjs`）需外网 + Lightpanda，保持手动执行。

## 测试与基准

测试套件完全离线：`fetch`、DNS 与浏览器均通过接缝打桩，不需要外网、Lightpanda 或 Playwright。

```sh
# 离线全量测试（Node 24：252 tests / 232 pass / 0 fail / 20 todo，约 16 s）
node --import ./test/setup-cache.mjs --test test/*.test.mjs

# 一键复现 CI（逐步骤 pass/fail + 耗时）
npm run test:ci

# 同上，并在无网络命名空间（unshare -n）中复跑，证明不依赖网络
npm run test:offline

# 确定性缓存/单飞基准（mock fetch，输出 JSON）
npm run bench:offline

# 确定性缓存/单飞基准
node scripts/bench-deterministic.mjs

# 真实网络搜索/抓取基准（每次使用临时缓存库，结果写入 bench-results/）
node scripts/bench.mjs
node scripts/bench.mjs --queries "决策树 算法" "北京天气"
node scripts/bench.mjs --offline
```

基准数据与实测说明见 [docs/iteration-report.md](docs/iteration-report.md) 与 [docs/benchmark-baseline.md](docs/benchmark-baseline.md)；天气/词条解析的现场探针记录见 [docs/quality-probes.md](docs/quality-probes.md)。
