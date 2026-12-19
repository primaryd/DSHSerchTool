# Round-3 QA / CI 收口

> 分支 `r3/qa-ci`，基线 `41d6562`（round-2 终版）。日期 2026-12-19（UTC）。
> 本文只记录**实测**数字与配置，无推测。

## 1. CI 配置摘要

文件：`.github/workflows/ci.yml`

| 项 | 值 |
| --- | --- |
| 触发 | `push`（所有分支）、`pull_request`、`workflow_dispatch` |
| 并发 | `ci-<workflow>-<ref>`，`cancel-in-progress: true` |
| 矩阵 | Node **20 / 22 / 24**（`fail-fast: false`） |
| 权限 | `contents: read` |
| 缓存库隔离 | 每 job 独立 `WEB_SEARCH_CACHE_DB=${{ runner.temp }}/dsh-web-search-ci-<node>.db` |
| 浏览器 | `LIGHTPANDA_BIN=/nonexistent/lightpanda`，套件从不拉起引擎 |
| 步骤 1 | `node --import ./test/setup-cache.mjs --test test/*.test.mjs` |
| 步骤 2 | `node scripts/bench-deterministic.mjs` → JSON 契约校验（4 并发页面/正文请求必须合并为 1 次，不断言绝对耗时） |

### 离线假设（已实测验证，非推断）

整套测试通过 `index.js` 暴露的接缝完全离线：

- `stubFetch` 替换 `globalThis.fetch`（所有引擎/正文请求）；
- `setDnsResolverForTests` 替换 DNS 解析（SSRF 守卫在 fetch 之前解析主机名）；
- `__setBrowserTestHooks` 注入假 connect/launch（浏览器生命周期）；
- `WEB_SEARCH_CACHE_DB` 指向一次性临时库（`test/setup-cache.mjs`，每个测试进程独立）。

**验证方法**：在无路由网络命名空间中跑全量套件 —— `unshare -n -- node --import ./test/setup-cache.mjs --test test/*.test.mjs`。

## 2. 本地实测结果

命令与 CI 完全相同。`unshare -n` 列为网络隔离下复跑的结果。

| Node | 命令 | tests | pass | fail | skipped | todo | 耗时 | `unshare -n` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 24.22.3 | `node --import ./test/setup-cache.mjs --test test/*.test.mjs` | 252 | **232** | **0** | 0 | 20 | ~16 s | 232 pass / 0 fail |
| 22.24.0 | 同上 | 252 | **232** | **0** | 0 | 20 | ~17 s | 232 pass / 0 fail |
| 20.20.2 | 同上 | 252 | **229** | **0** | **3** | 20 | ~16 s | 229 pass / 3 skipped / 0 fail |

Node 20 的 3 个 skip 是 `node:sqlite` 持久化断言（`the hot layer evicts the least recently used entry`、`clearPageCache empties the hot layer`、`the database file is created on the configured path`）。`node:sqlite` 自 **Node 22.5** 起内置，20 上该层按设计降级为内存，故跳过而非失败（`test/unit-cache.test.mjs` 中 `SQLITE_AVAILABLE` 探测）。

一键本地复现：

```sh
npm test                 # = node --import ./test/setup-cache.mjs --test test/*.test.mjs
npm run test:ci          # scripts/ci-local.mjs：逐步骤 pass/fail + 耗时，退出码反映结果
npm run test:offline     # 同上，额外用 unshare -n 复跑一遍证明不依赖网络
npm run bench:offline    # scripts/bench-deterministic.mjs（mock fetch，输出 JSON）
```

`npm run test:offline` 实测输出（Node 24）：

```
PASS  unit + contract tests  (20.0 s)
      tests 252 / pass 232 / fail 0 / skipped 0 / todo 20
PASS  deterministic benchmark smoke  (1.2 s)
PASS  bench json contract
PASS  unit tests without network (unshare -n)  (16.7 s)

ALL PASS  (4 steps, 38.0 s)
```

## 3. 20 个 todo 的处理结论

**本轮只做评估，不修改实现**（任务约束：不改 `index.js` 主体逻辑）。逐条实测后的分类如下；「已修复待转断言」的条目**本轮未改动测试文件**，留给下一轮转成硬断言。

### A. 实现已修复，todo 已过期 → 下一轮直接转断言（8 条，均离线稳定可测）

| 文件:行 | todo 主题 | 实测（2026-12-19，Node 24） |
| --- | --- | --- |
| `test/qa-weather-query.test.mjs:32` | `温度传感器 原理` 被误判为天气 | `normalizeWeatherQuery` → `undefined`（正确，不再改写） |
| `test/qa-weather-query.test.mjs:34` | `空气质量 标准` 误判为 `标准天气` | → `undefined` |
| `test/qa-weather-query.test.mjs:36` | `台风 路径` 误判为 `路径天气` | → `undefined` |
| `test/qa-weather-query.test.mjs:38` | `气温 曲线` 误判为 `曲线天气` | → `undefined` |
| `test/qa-ssrf-fetch.test.mjs:66` | 十进制/八进制 IP 编码绕过 SSRF | `2130706433`、`0177.0.0.1`、`0x7f.0.0.1`、`0x7f000001` 经 WHATWG URL 全部归一为 `127.0.0.1`，`blockHost` 命中 → 均抛 `WEB_INVALID_URL` |
| `test/qa-contract.test.mjs:174` | 搜索进行中 abort 不能及时传播 | 50 ms 时 abort，Promise **reject `WEB_SEARCH_CANCELLED`**（不再返回 200 结果） |
| `test/qa-cache.test.mjs:56` | `readPageCache` 不执行 TTL，过期条目仍返回 | 写入 `now - TTL - 60 s` 的条目后 `readPageCache` 返回 `undefined`（已按过期处理） |

注：`qa-parsers.test.mjs:173`（`parseBaiduHtml` 只认 `div.result`）也已过期 —— 现实现的正则为 `result(?:-molecule)?` 并读取 `data-mdurl`/`data-url`；用真实 `div.result-molecule` + `data-mdurl` 标记实测可正确解析出 1 条、丢弃纯 redirector 行。

**A 类共 8 条**（上表 7 行 + 本条）。剩余 **B 类 12 条** = 20 − 8，合计与运行时 `todo 20` 一致。

### B. 真实缺陷，保留为 todo（需实现变更，不在本轮范围）

| 文件:行 | 主题 | 保留原因 |
| --- | --- | --- |
| `qa-parsers.test.mjs:37` | `decodeEntities` 先剥标签后解码实体，`&amp;lt;script&amp;gt;` → 原始 `<script>` | 实测确认（`decodeEntities('&amp;lt;script&amp;gt;')` === `'<script>'`）。修复需调整解码/剥离顺序，属实现改动 |
| `qa-weather-query.test.mjs:312` | `onTopicSource` 在 token 列表为空时直接 `return true`（开闸） | 实测确认。属相关性闸门语义变更 |
| `qa-weather-query.test.mjs:314` | `splitQueryTerms('Go（编程语言）')` → `["编程语言","go"]` | 实测确认。属分词策略变更 |
| `qa-cache.test.mjs:54` | 尾部斜杠 URL 变体不共享缓存键 | 实测确认（`/x/` ≠ `/x`）。属缓存键语义，需产品决定 |
| `qa-cache.test.mjs:88` | `clearPageCache` 全局清空影响并发中的搜索 | 语义设计问题，需缓存工作流定方案 |
| `qa-ssrf-fetch.test.mjs:189` | HTTP 正文已足够时仍升级浏览器，CDP 不可达时丢弃 HTTP 结果并抛 `WEB_SEARCH_CANCELLED` | 需浏览器降级路径改动；且需真实浏览器环境才能端到端验证 |
| `qa-ssrf-fetch.test.mjs:191` | 浏览器腿泄漏原始 playwright 文本（`page.goto: net::ERR_...`） | 同上，属实现改动 |
| `qa-contract.test.mjs:249` | 不支持的内容类型走浏览器腿后抛原始错误而非 `WEB_FETCH_FAILED` | 同上 |
| `qa-parsers.test.mjs:92` | `parseBingHtml` 对「决策树 算法」返回只含「决策」的页面 | 依赖真实引擎分词结果，离线不可稳定复现 |
| `qa-parsers.test.mjs:202` | `img.baidu.com` 行未被丢弃（`image.baidu.com` 已丢弃） | 保留：现有测试显式断言该行为以记录基线；是否应丢弃需产品确认 |
| `qa-contract.test.mjs:242` | 4xx/5xx 抛 `WEB_FETCH_FAILED` 而非返回 `statusCode` | **契约歧义**：README 行为契约写「HTTP 4xx/5xx 直接作为结果返回」。该 `test.todo` 断言与契约不一致，需先定契约再改测试 |
| `qa-ssrf-fetch.test.mjs:174` | `extractArticleHttp` 自身不施加 `MAX_CONTENT_CHARS` | **文档性 todo**（避免重复覆盖），非缺陷；建议直接删除或改为注释 |

### C. 本轮实际改动（不涉及上述 20 条）

为让套件在 CI 上离线可跑，修了测试隔离（均属测试缺陷，已在 commit message 说明）：

- `qa-ssrf-fetch` / `unit-cache` / `unit-compat`：钉住假公网 DNS 解析器（`setDnsResolverForTests`），此前在无 DNS 环境会失败 6 条；`unit-cache` 因 `?instance=` 重载模块，需在每个新实例上安装。
- `unit-cache`：3 条 `node:sqlite` 持久化断言在 Node < 22.5 跳过。

## 4. 遗留问题

1. **B 类 11 条 todo** 需实现变更，建议下一轮按「错误码规范化 → 内容类型/浏览器降级 → 分词与闸门 → 缓存键」顺序处理。
2. **A 类 8 条已修复但仍是 todo**：下一轮应转成硬断言，否则覆盖率被低估（届时 pass 数 232 → 240）。
3. **契约冲突**：`qa-contract.test.mjs:242` 的 todo 与 README「4xx/5xx 作为结果返回」矛盾，需先统一。
4. **CI 尚未在真实 GitHub Runner 跑过**：本地 Node 20/22/24 × 有/无网络四组矩阵全绿，但 `actions/setup-node` 实际拉取的版本与 runner 环境差异需首次 PR 验证。
5. **`bench-deterministic.mjs` 无基线**：CI 无基线检出，脚本已改为「缺基线时 branch 对 branch 自比」并输出 `baselineSource: null`；绝对性能对比仍需本地传入 `--baseline`。
6. **真实网络/浏览器路径无 CI 覆盖**：`scripts/bench.mjs`、`scripts/live-probes.mjs`、`test/live-probe.mjs`、`scripts/r2-*.mjs` 需外网 + Lightpanda，未纳入 CI（保持手动执行）。
7. **360 搜索限流**：本机 `www.so.com` 被 302 到 `qcaptcha.so.com`，插件正确判定 `WEB_SEARCH_BLOCKED` 并回退 Bing；Round-2 起主入口切到移动端 `m.so.com`，移动端分页 `SO_PAGING_ENABLED=false`（`pn=2` 未验证）。
