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

## Round-3 已上线能力（2026-12-19）

- **排名调优**：乘法相关性混合 + 低质域名因子 + 年份粒度时效；离线评测 NDCG@5 **0.9205 → 0.9313**，top-3 precision **0.8542 → 0.8750**，top5 重复 0，low-value top3 3→2，`tree-algo` 0.7204→0.8226、`title-lookup` 0.9299→1.0000，其余查询无回退。见 [docs/r3-rank-tuning.md](docs/r3-rank-tuning.md)。
- **相关性闸门**：`site:` / `filetype:` 操作符不再充当主题词；`site:` 主机约束在 `filterOffTopicResults` 中强制；`《…》` 内整段命中不算主题（`电影《天气预报》`）；非年份查询接入通用 on-topic 兜底（保留 ≥2 条，否则恢复原列表）；`isWordLookup` 覆盖词典/歌曲/百科词条线索。闸门探针 precision **0.9444 → 1.0000**、recall 1.000、误杀 0。见 [docs/r3-gate.md](docs/r3-gate.md)。
- **英文引擎退化检测**：`detectEnglishDegradation` 识别 Bing 对英文查询的退化答案（8/8 实测），退化时在 `content` 中给出明确警告并保留原始片段证据；不伪造结果、不换用不可用引擎。360 移动端分页 `pn=2` 仍未验证，`SO_PAGING_ENABLED` 保持 `false`。见 [docs/r3-engine.md](docs/r3-engine.md)。
- **抓取**：HTTP connect 阶段对 `ECONNRESET/ETIMEDOUT/EPIPE/EAI_AGAIN/SOCKET/UND_ERR_CONNECT_TIMEOUT` 做受限重试 1 次（最多 2 次尝试，不影响 4xx 与已映射错误）；新增 17 条离线测试。12 站点真实探针前后状态/正文一致（重试未触发，无实测收益声索）。见 [docs/r3-extraction.md](docs/r3-extraction.md)。
- **兼容与 CI**：GitHub Actions（Node 20/22/24 matrix）、`npm run test:ci` / `test:offline`（`unshare -n` 无网复跑）/ `bench:offline`；离线套件 **306 tests / 286 pass / 0 fail / 20 todo**（Node 24/22；Node 20 为 283 pass + 3 skipped）。见 [docs/r3-qa.md](docs/r3-qa.md)。
- **未采纳**：混合中英 how-to 查询改写（`如何用 Python 实现决策树` → `Python 决策树 教程`）实测 Bing 分词仍不可用（`Python` 归到通用教程、`决策树` 归到管理学术语），分支 `r3/query-rewrite` 不合并，记录于 [docs/r3-query-rewrite.md](docs/r3-query-rewrite.md)。
- 总览与真实实测表见 [docs/r3-report.md](docs/r3-report.md)。

## Round-4 与 R5 已上线能力（2026-12-20）

- **搜索质量评测集（R4）**：新增 47 条、12 分类的中英查询 fixture（`test/fixtures/quality-queries-r4.mjs`）、任意模块可跑的 live 评测脚本 `scripts/quality-eval-r4.mjs`、34 条离线评分单测与基线（`docs/r4-eval-baseline.json`）。基线（360 被限流、80.85% 回退 Bing）：on-topic@5 92.34%、goldHit@3 70.21%、unique hosts 4.94、0 错误。见 [docs/r4-eval-suite.md](docs/r4-eval-suite.md)。
- **360 健康窗口调度（R4）**：`SO_PAGES=2` 按健康预算分页、1.2s 请求间隔、90s 内最多 3 次、`302→qcaptcha` 首跳识别、60s 起步指数退避；tight deadline 不再发起共享请求。360 被限流时同一查询 1570ms→1272ms；健康时分页收益由离线状态机测试固化（当前环境 360 仍被限流，无法 live A/B）。见 [docs/r4-quality.md](docs/r4-quality.md)。
- **英文退化重试（R5）**：引擎把英文查询塌缩到首个通用词时，去掉首词重试一次，仅在重试结果命中更多原查询内容词时采用；`python asyncio timeout` on-topic@5 0.2→1.0、gold false→true。`content` 标明改写与是否仍存疑。见 [docs/r5-quality.md](docs/r5-quality.md)。
- **`site:` 约束松弛（R5）**：引擎忽略 `site:` 且命中的站点行 <2 时不再塌缩为 1 条，改为返回完整结果并在 `content` 提示约束未被满足（`site:csdn.net Rust 所有权` 1→8、`site:github.com tokio spawn` 1→7）。
- **中文单字连接词（R5）**：`和`/`与` 等单字不再作为主题证据，避免 `Python 和 Java 区别` 被 gate 削成 1 条；兼带 `cmp-python-java` n 2→8。
- **R5 47 条 live 评测**（360 全程限流、全部 Bing）：on-topic@5 92.34%→**94.04%**、goldHit@3 70.21%（持平）、unique hosts 4.94→5.36、topic 覆盖 58.84%→61.86%、0 错误；离线套件 **360 tests / 340 pass / 0 fail / 20 todo**。

## Round-6 全新测试集与现场评测（2026-12-20）

- **R6 独立测试集**：31 条全新查询（与 R4 零重叠），覆盖 8 类句式/领域：why/what 解释、how-to/排障/预约/安装、对比、时效数据、生活服务、`site:`、英文、中英混合代码。`test/fixtures/quality-queries-r6.mjs` + 任意模块可跑的 `scripts/r6-fresh-eval.mjs`（冷缓存、4s 间隔、JSON 输出）+ 5 条 fixture 契约单测；产物 `docs/r6-eval.json`、`docs/r6-eval.log`、`docs/r6-quality-report.md`。
- **实测（2026-12-20T06:33–06:35Z）**：31 条 0 错误、时延中位 315 ms；360 全程 302 限流 → 31/31 走 Bing。on-topic@5 **58.7%**、goldHit@3 **51.6%**（R4 47 条集为 92.34%/70.21%）。直连探针确认主因是当前窗口 Bing CN 对大量查询返回“首词坍缩/通用词/无关投毒”（`用FastAPI…`→“用”字典页、`C罗…`→C 语言教程、`2026年世界杯…`→日历/歌单、`how does mRNA…`→“急性”词典页），360 仍被限流；插件现有退化提示能触发，但中文/混合的“按词合并”常退化成整句重查，恢复有限。
- **改进建议**（见报告 §5）：中文/混合锚点前置重试（直连已证 `为什么高铁没有安全带`→`高铁为什么没有安全带`、`上海迪士尼门票怎么买`→`上海迪士尼门票` 有效）、英文跨索引重试、低质/词典结果降权、对比类多锚点、`site:` 无命中处理与 360/第二引擎恢复。本轮未改 `index.js`；离线套件 **365 tests / 345 pass / 0 fail / 20 todo**。

## Round-2 已上线能力

- **360 移动端入口**：中文查询主用 `m.so.com/s`（桌面 `www.so.com` 在受限网络会被 302 到验证码页）。解析 `data-pcurl` 卡片（`h3.res-title`、`p.g-main`），桌面 `res-list` 保留兼容。移动端单页（`SO_PAGING_ENABLED = false`）。
- **年份查询处理**：`stripTimeTerms` 剥离裸年份，`filterYearOnlyResults` 丢弃「只命中日期、不命中主题词」的行（保留 ≥2 条时生效）——`2026 最新 AI 模型` 实测 8 条 → 5 条且全部为 AI 榜单。
- **排名融合**：`fuseByRrf`（RRF）+ `bm25Scores` + `rerank` + `selectDiverse`；离线评测 NDCG@5 0.9205（基线 0.9122）。
- **相关性闸门**：`wholeRuns` / `onTopicSource` / `keepRelevant` / `isWordLookupQuery`。

评测与实测数据见 [docs/r2-quality-report.md](docs/r2-quality-report.md)、[docs/r3-report.md](docs/r3-report.md)、[docs/r4-eval-suite.md](docs/r4-eval-suite.md)、[docs/r4-quality.md](docs/r4-quality.md)、[docs/r5-quality.md](docs/r5-quality.md)、[docs/r6-quality-report.md](docs/r6-quality-report.md)；CI/测试矩阵与 todo 结论见 [docs/r3-qa.md](docs/r3-qa.md)。

### 已知限制

- **360 限流**：受限网络下 `www.so.com` 返回 302 → `qcaptcha.so.com`，插件判定 `WEB_SEARCH_BLOCKED` 并回退 Bing，不会伪造结果；R4 起由健康窗口调度（90s 内最多 3 次、60s 起步退避）减少无效探测，R4 合并时同一查询 1570ms→1272ms；本环境截至 R5 验证时仍被限流，健康窗分页（`pn=2`）的实际收益尚无 live A/B。
- **混合查询**：`如何用 Python 实现决策树` 这类句首为虚词的查询，Bing 仍会把「如何」当主题，返回词典/歌曲页（R5 的英文重试不覆盖）；360 健康时可正常回答，但本环境 360 被限流；R3 的改写实验（`A B 教程`）经实测在 Bing 上同样不可用，未合并（见 [docs/r3-query-rewrite.md](docs/r3-query-rewrite.md) 与 [docs/r5-quality.md](docs/r5-quality.md) §3）。
- **英文查询**：R3 做退化检测与警告，R5 对 `specificity-collapse` 增加“去掉首个通用词重试一次”，实测 `python asyncio timeout`、`react useEffect cleanup function` 明显改善；词条/单字查询（`word-lookup`）与重试后仍不达标的查询（如 `rust borrow checker lifetime`）保留警告，本环境无第二可用引擎。
- **整条回答 off-topic**：`filterOffTopicResults` 在保留 <2 条时恢复原列表（避免清空回答），因此极少数整条 off-topic 的查询仍会返回原结果；这是产品取舍，见 [docs/r3-gate.md](docs/r3-gate.md) §6。
- **`site:` 约束**：引擎忽略 `site:` 时客户端无法强制，R5 起不再把 8 条塌缩成 1 条，而是返回完整结果并在 `content` 明确提示约束未满足（`operator-site` 的 goldHit@3 仍偏低，见 [docs/r5-quality.md](docs/r5-quality.md) §3）。
- **非年份查询**：R3 起接入通用 `filterOffTopicResults`，但保留「≥2 条」防空保护（见上条）；`site:` 主机约束与 `《…》` 整段保护在该过滤器中生效。
- **4xx/5xx 语义**：README 契约写「作为结果返回」，而 `test/qa-contract.test.mjs:242` 的 todo 记录实际为抛出 `WEB_FETCH_FAILED`，二者待统一（见 [docs/r3-qa.md](docs/r3-qa.md) §3）。
- **未纳入 CI**：真实网络/浏览器路径（`scripts/bench.mjs`、`scripts/live-probes.mjs`、`test/live-probe.mjs`）需外网 + Lightpanda，保持手动执行。

## 测试与基准

测试套件完全离线：`fetch`、DNS 与浏览器均通过接缝打桩，不需要外网、Lightpanda 或 Playwright。

```sh
# 离线全量测试（Node 24：306 tests / 286 pass / 0 fail / 20 todo，约 17 s；Node 22 同；Node 20 为 283 pass + 3 skipped）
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
