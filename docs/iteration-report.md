# DSHSerchTool 迭代报告（2026-12-19）

基线：`7cbc45b`（`test: expose internals and add baseline test harness`）。
集成分支：`feat/integration`（已合并到 `main`）。本报告只覆盖本次迭代的代码、测试与实测数据。

## 1. 工作流与分工

主模型（lead）负责拆解、评审、合并、复测与最终验收；6 个只读-分析 + 独立 worktree 的子代理并行开发，2 个接管代理收尾。每个子代理都在独立 worktree/分支上自测后才提交，并附测试结果。

| 工作流 | 代理 | 分支 / 最终提交 | 主要范围 |
| --- | --- | --- | --- |
| 兼容与插件契约 | compat-seam | `feat/compat-seam` `ee60eb2` | DSH seam 异步契约、可用性、配置夹取、浏览器句柄分离、HMR/dispose |
| 搜索引擎与解析适配 | engine-adapters | `feat/engine-adapters` `5b5dac6` | Bing 中文索引/重定向解码、360 摘要与翻页、解析器去重、编码 |
| 质量与排序 | quality-ranker → quality-takeover | `feat/quality-ranker` `31285e4` | 天气意图规范化、按词重建保护、标题近重复去重、站点多样性、词条识别 |
| 抓取安全与错误处理 | security-fetch | `feat/security-fetch` `5316574` | SSRF/重定向校验、4xx/5xx 作为结果、内容类型/编码/字节上限、错误分类、正文抽取 |
| 性能与缓存 | perf-cache → perf-takeover | `feat/perf-cache` `7b7d912` | 页面/正文单飞合并、LRU、SQLite 维护摊销、304 条件请求、确定性基准 |
| QA 测试与基准 | qa-bench | `test/qa-bench` `a54ed4c` | 基线回归测试、真实页面 fixture、可重复 bench 脚本、基线数据 |

接管原因：`quality-ranker` 与 `perf-cache` 首个代理在未提交状态下结束（前者上下文耗尽，后者空返回）；lead 复核其 diff 后分别启动 `quality-takeover` / `perf-takeover` 完成测试、修复与提交。`qa-bench` 的基线测试与基准文档由 lead 在集成后逐条对照新行为重基线（见 §5）。

## 2. 各领域改动摘要

### 2.1 搜索质量与排序
- 天气查询规范化 `normalizeWeatherQuery` 收紧为「天气词 + 地点相邻」：`长沙明日天气 → 长沙天气`、`上海 天气 明天 → 上海天气`，同时 `温度传感器 原理`、`空气质量 标准`、`台风 路径`、`决策树 算法` 不再误判为天气（实测 `undefined`）。
- 纯中文多词查询按词重建前增加 `isSingleTermRebuild` 保护，避免单术语查询做无意义拆分；日期/数字/停用词不参与按词拆分。
- 标题近重复去重 `nearDuplicateTitle` / `dedupeNearDuplicates`：同站标题只剩后缀/计数差异时折叠，但不同数字（`Release 1.2` vs `1.3`、`Title 0` vs `Title 1`）与短英文标题不误折叠。
- `selectDiverse` / `mergeTermResults` 以可注册域为站点粒度，单站上限 2，MMR 多样性惩罚；词条识别 `isWordLookup` 仅对中文词典式标题与词典站点生效。
- 本地化：中文查询走 Bing 中文索引 + `zh-CN` Accept-Language，英文走英文索引；`bing.com/ck/a?u=a1…` 重定向在解析阶段还原为真实可引用 URL。

### 2.2 搜索引擎与解析
- 360 结果解析支持 `res-list` 属性变体（真实 fixture `so-cn.html` 由 1/7 提升到 7/7），摘要选择器 `span.res-list-summary[data-result-summary]`，翻页开启（`SO_PAGING_ENABLED`）。
- `parseBingHtml` / `parseSoHtml` 统一 canonical URL 去重，排除站内/引擎内部链接；HTML 实体解码带范围与代理对保护；短字母数字标题（GPT-4o、Node 22）保留。
- 百度通道经实测不可用（验证码 + 无 `data-mdurl`），保留解析但默认不启用。

### 2.3 抓取安全与错误契约
- `validateFetchUrl`：仅 http(s)、长度上限 2048、拒绝内嵌凭据、拒绝私有/回环/CGNAT/链路本地/保留/测试网段与 `.example`/`.test`/`.invalid`/`.onion`/`.local`/`.internal`；`blockHost` 同时覆盖 IPv4/IPv6 字面量。
- `fetchRedirectSafe`：逐跳 DNS 校验与私网拦截、最多 5 跳、无 Location 的 3xx 报错、304 作为缓存校验成功返回（修复了把 304 当重定向的潜在缺陷）。
- `runFetch` 契约：HTTP 4xx/5xx 直接作为结果返回（`statusCode` + 正文），不升级浏览器；成功结果带 `finalUrl`、`truncated`；内容类型白名单、`Content-Length` 上限、流式字节上限、charset 探测（header → meta → UTF-8 → GB18030）、拦截页识别。
- 错误分类：`WEB_FETCH_TIMEOUT` / `WEB_FETCH_BLOCKED` / `WEB_FETCH_TOO_LARGE` / `WEB_FETCH_FAILED` / `WEB_SEARCH_CANCELLED` 等结构化 code；浏览器侧 Playwright 原始错误（`page.goto`、`Call log:`）不再泄漏给调用方。
- 浏览器 leg 的预算与 HTTP leg 共享同一总预算，HTTP 已耗尽预算时不再启动浏览器。

### 2.4 兼容性与 DSH 契约
- `available()` 只依赖宿主 `fetch`，不再要求 Lightpanda/Chromium 二进制存在；搜索提供方与抓取提供方各自独立可用。
- 搜索/抓取提供方改为异步 seam；`maxResults` 夹取 1–20（默认 8，负数夹到 1，`NaN` 回落默认），结果字段规范化为 `url/title/snippet/summary/publishedAt` 并带 `truncated`；fetch 结果形状校验；空查询 `WEB_INVALID_QUERY`。
- 配置在每次 `apply()`（含 HMR）重置并按范围夹取；非法 CDP 地址、越界超时/并发/阈值/冷却不会残留。Lightpanda 与 Chromium 句柄、启动 Promise 完全分离；失败降级只丢 Lightpanda 连接。
- `dispose()` 幂等；启动中的 Chromium 在 dispose 时会被关闭；重复 dispose 不抛错。

### 2.5 性能与缓存
- 页面抓取与正文抓取均做单飞合并（同 key 并发只发一次请求），按调用方各自的预算/取消独立等待；共享请求不会因单个调用方取消而中断。
- 缓存：页面缓存 8 分钟 TTL + 正文缓存（条件请求 ETag/Last-Modified、304 复用）；SQLite 写入合并与摊销清理（每 N 次写执行一次 prune），LRU 上限淘汰。
- 移除搜索入口对 HTTP-only 路径的不必要串行化（`runSearch` 内仍保留槽位，见 §8 残留项）。
- 修复 `withAbort` 的取消原因快照问题：超时现在稳定报 `WEB_FETCH_TIMEOUT` / `WEB_SEARCH_TIMEOUT`，不再被误报为 `WEB_SEARCH_CANCELLED`。

## 3. Lead 评审中发现并修复的问题

1. **近重复标题误杀同站正常结果**（合并 quality 后暴露）：`Title 0`…`Title 29` 因字符 2-gram Jaccard 0.714 被折叠为 2 条，导致 `maxResults` 兼容测试失败。修复：标题含不同数字时直接判不同；拉丁标题改用词级 Jaccard（≥0.8）。新增断言覆盖 `Release 1.2/1.3`、`Title A/B`、拉丁站点后缀。
2. **fetch 超时错误码竞态**：perf 包装器外层 deadline 与内层 fetch 定时器同时到点，外层先触发并抛 `WEB_SEARCH_TIMEOUT`，单测（以及调用方）期望 `WEB_FETCH_TIMEOUT`。修复：`fetchArticleConditional` 将外层 deadline 的 `WEB_SEARCH_TIMEOUT` 映射为 `WEB_FETCH_TIMEOUT`。
3. **超时被误报为取消**：`withAbort(promise, signal, reasonOf(signal))` 在调用时就把 reason 快照成 `cancelledError()`，之后真正的超时 abort 仍抛 `WEB_SEARCH_CANCELLED`。修复：`withAbort` 在实际 abort 时读取 `signal.reason`；新增浏览器 leg 超时回归测试。
4. **重复导出**：perf 与 security 分别导出 `fetchArticleConditional` 导致语法错误；去重并保留单飞包装 + 安全实现。
5. **`isWordLookup` 词典义项**：`昨天（汉语时间名词）` 未被识别。修复为匹配 `（…汉语…）/自然数/数学名词/管理学术语`，同时保持 `Go（编程语言）`、`决策树（机器学习术语）` 不被误判。

## 4. 合并顺序

`engine-adapters` → `compat-seam`（仅导出列表冲突，合并两边）→ `security-fetch`（自动合并）→ `quality-ranker`（自动合并 + lead 去重修复）→ `perf-cache`（`fetchRedirectSafe` 冲突：保留安全版并加入 304 早退；导出重复修复）→ QA 测试/fixtures/bench + 文档。合并后每步均全量复测。

## 5. 测试

命令（在仓库根目录）：

```sh
node --test test/*.test.mjs
```

集成后总计：**213 tests / 191 pass / 0 fail / 22 todo**（约 14 s，离线，无真实网络/浏览器依赖；todo 是 QA 标注的基线已知问题备忘，不是失败）。

| 测试文件 | 来源 | 覆盖 |
| --- | --- | --- |
| `smoke.test.mjs` | 基线 | 注册、空查询、URL 校验、别名、HTTP 搜索 |
| `unit-engines.test.mjs` | engine | 中文索引切换、Accept-Language、ck/a 解码、解析与去重、360 翻页 |
| `unit-compat.test.mjs` | compat | 配置夹取、结果规范化、错误码、浏览器句柄生命周期、HMR/dispose、浏览器腿超时 |
| `unit-quality.test.mjs` | quality | 天气改写、标题去重、RRF/BM25、多样性、词条识别、多术语合并 |
| `unit-security.test.mjs` | security | SSRF/IPv6、重定向、4xx 契约、内容类型/编码/字节上限、拦截页、抽取、错误分类、取消/超时 |
| `unit-cache.test.mjs` | perf | 单飞合并、LRU、TTL、304、SQLite 维护、确定性基准断言 |
| `qa-*.test.mjs` (5 个) + `fixtures/` | QA | 提供方契约、真实 Bing/360/百度 fixture 解析、天气/词条查询、SSRF 表、缓存、基线回归 |

QA 基线套件（`7cbc45b`）自身为 104 tests / 82 pass / 22 todo；集成后 7 条与新行为冲突的断言由 lead 逐条复核并重基线（均为有意的行为变更：负数 `maxResults` 夹到 1、保留字 `.example` 域名拒绝、凭据 URL 拒绝、重定向错误文案、`Go（编程语言）` 不再当词条、360 属性变体解析修复、文本/纯文本测试改用可解析域名并注入假 DNS）。其余 22 个 todo 保留为已知限制清单。

关于 QA 基线文档中「5 个 live 查询全部 0 条结果」：后续在基线 `7cbc45b` 上复跑时 Bing 正常返回 8 条（见 §6.1 的更正说明），该 0 条记录是当时限流瞬态，不代表基线代码不可用；本报告的 live 对照已改用同网络直跑数据。

## 6. 性能与基准

可重复脚本：`scripts/bench.mjs`（真实网络，每次运行使用临时缓存库）、`scripts/bench-deterministic.mjs`（离线确定性）、`scripts/bench-perf.mjs`、`scripts/live-probes.mjs`。

### 6.1 搜索（集成后，2026-12-19 UTC，`node scripts/bench.mjs --queries …`）

| 查询 | cold ms | 结果数 | 独立域名 | 重复标题 | 摘要覆盖率 | 中文标题比 | 关键词相关度 | warm ms |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 决策树 算法 | 1383 | 8 | 6 | 0 | 100% | 100% | 94% | 16 |
| 北京天气 | 177 | 7 | 6 | 0 | 100% | 100% | 57% | 9 |
| machine learning tutorial | 248 | 8 | 7 | 0 | 100% | 13% | 79% | 9 |
| Node.js sqlite DatabaseSync example | 173 | 8 | 7 | 0 | 100% | 38% | 25% | 6 |
| 温度传感器 原理 | 1103 | 8 | 6 | 0 | 100% | 100% | 94% | 337 |

**关于基线 live 数据的重要更正**：QA 在 15:51 UTC 的基线轮次曾记录 5 个查询全部 0 条结果，但 lead 在 16:10/16:14 UTC 于同一基线提交 `7cbc45b` 复跑后，Bing 正常返回 8 条结果——因此「基线完全不可用 / 0→8 条」的结论不成立，那是当时 Bing 限流/反爬导致的瞬态失败，不能归因于代码差异。下表是基线（同一网络、同一脚本）与集成版的直接对照：

| 查询 | 基线 `7cbc45b` | 集成版 | 可观察差异 |
| --- | --- | --- | --- |
| 决策树 算法 | 8 条 / 6 域 / 0 重复 / 相关度 94% / 1484 ms | 8 / 6 / 0 / 94% / 1383 ms | 前 3 条完全一致，纯查询路径无回归 |
| 北京天气 | 8 / 6 / 1 重复 / 63% / 170 ms | 7 / 6 / 0 重复 / 57% / 177 ms | 标题近重复被折叠，结果数 8→7 |
| machine learning tutorial | 8 / 7 / 0 / 79% / 172 ms | 8 / 7 / 0 / 79% / 248 ms | 前 3 条一致 |
| Node.js sqlite DatabaseSync example | 8 / 5 域 / 2 重复 / 中文标题 100% / 25% / 175 ms | 8 / 7 域 / 0 重复 / 中文标题 38% / 25% / 173 ms | 不再回落中文索引（中文标题 100%→38%）、去重 2→0、独立域 5→7 |
| 温度传感器 原理 | 8 / 5 域 / 0 重复 / **相关度 0%** / 1068 ms | 8 / 6 域 / 0 重复 / **94%** / 1103 ms | 基线误判为天气返回天气结果；集成版返回传感器结果（关键词命中 0%→94%） |

结论：实时搜索的质量差异应以上表这类「同网络直跑对照」为准；其余确定性行为（360 属性变体解析、ck/a 重定向还原、编码解码、4xx/超时错误码等）由 fixture 与单测固定验证。live 结果受 Bing/360 反爬与地区策略影响，单轮 0 条或波动不应当作基准结论。

### 6.2 正文抓取（同一轮）

| URL | cold | 状态 | 字符数 | warm |
| --- | --- | --- | --- | --- |
| https://example.com/ | 5809 ms（基线 9608 ms） | 200 | 905 | 2306 ms（HTTP 仅 156 字符，warm 仍走浏览器；基线 2257 ms） |
| https://zh.wikipedia.org/wiki/决策树 | 超时 | `WEB_FETCH_TIMEOUT` | — | `WEB_FETCH_TIMEOUT` |

维基百科在本机网络不可达（HTTP 与浏览器 leg 均超时）：基线直接抛出原始 Playwright 错误（`page.goto: net::ERR_TIMED_OUT … Call log:`），集成版返回结构化 `WEB_FETCH_TIMEOUT` 并带统一错误契约；`example.com` 冷启动为 HTTP 快速探测 + 浏览器补抓的合计耗时。

### 6.3 确定性缓存基准（perf，基线 `7cbc45b` vs `7b7d912`）

| 场景 | 基线 | 优化后 |
| --- | --- | --- |
| 缓存命中（中位） | 0.024 ms | 0.010 ms |
| 4 并发同页 | 4 次 fetch / 38.51 ms | 1 次 fetch / 29.43 ms |
| 8 并发同页 | 8 次 fetch / 43.88 ms | 1 次 fetch / 27.70 ms |
| 4 并发同正文 | 4 次 fetch | 1 次 fetch |
| 200 次缓存写 | 231.42 ms | 116.86 ms |
| 并发槽峰值 | 4 | 4（未变） |

实测（perf/live）：搜索冷 743 ms → 热 0.1 ms；3 个相同搜索并发只发 1 次 172.9 ms；正文冷 652 ms → 热 296.7 ms 且 `fromCache: true`。

## 7. 兼容性验证

- 插件可由 `apply(ctx, config)` 在无 DSH 宿主的测试 ctx 中注册搜索/抓取提供方与 `lightpanda_search` 工具；`inject = ['web']` 不变。
- 不覆盖 DSH 官方 `web_search` / `web_fetch`；未装浏览器时搜索与抓取提供方仍可注册、`available()` 为 true。
- 真实 DSH Web profile 的安装副本位于独立克隆 `/root/DSH/plugins/dsh-web-search-lightpanda`，本次未修改、未 push；需要更新时从仓库重新安装/拉取。

## 8. 残留风险与已知限制

1. **浏览器冷启动较慢**：本机 Lightpanda/Chromium 冷启动约 5–10 s；`fetchTimeoutMs` 默认预算内可完成 `example.com`，但 12 s 预算会先触发超时（行为正确，错误码已统一）。
2. **`runSearch` 入口仍占用并发槽**：HTTP-only 路径的槽位串行化未移除（perf 报告已标注为保守保留）；修复需重排 `runSearch` 结构，留作后续。
3. **共享抓取预算**：同 URL 单飞共享第一次调用方的 `timeoutMs`；后续调用方预算更短时由外层 deadline 截断并返回 `WEB_FETCH_TIMEOUT`，但底层请求会继续执行到首个调用方的预算结束。
4. **DNS rebinding**：`assertHostResolvesPublic` 与实际连接是两次解析；已文档化，未将解析结果钉入连接。
5. **浏览器子资源/JS 跳转**：只校验导航链（`page.url()` + redirect 链），不拦截页面内子资源请求；私网跳转在读取内容前拦截。
6. **真实网络质量波动**：Bing/360 返回会随地区、反爬策略与请求频率变化（基线 15:51 轮次曾整批 0 条但 16:10 复跑正常）；bench 的 `kw relevance` 是启发式指标，`北京天气`（57%）与 `Node.js sqlite …`（25%）偏低，属于查询词切分/摘要措辞导致的度量差异，不代表结果不相关。live 单轮数据只用于同网络直跑对照，不能单独当作回归结论。
7. **QA 22 个 todo** 记录基线已知问题：其中天气误路由、360 属性变体、重定向上限/无 Location 文案、浏览器原始错误泄漏、超时错误码已在本轮修复；`normalizedQueryKey` 尾斜杠差异、`readPageCache` TTL 由调用方执行等仍作为已知语义保留。
8. **维基百科抓取**受本机网络限制未能验证成功路径；离线单测覆盖了浏览器超时与错误分类，真实成功路径建议在可访问该站的网络复测。

## 9. 复现命令

```sh
# 全量离线测试（约 14 s）
node --test test/*.test.mjs

# 确定性缓存/单飞基准
node scripts/bench-deterministic.mjs

# 真实网络搜索/抓取基准（写入 bench-results/，每次用临时缓存库）
node scripts/bench.mjs
node scripts/bench.mjs --queries "决策树 算法" "北京天气"
node scripts/bench.mjs --offline
```
