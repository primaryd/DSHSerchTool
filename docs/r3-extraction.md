# R3 Extraction: 抓取超时 / 纯文本端点 / 正文提取质量

分支 `r3/extract`，基线 `round-2` (41d6562)。日期 2026-12-19（UTC）。本报告只记录**实测数据**，无推测数字。

## 1. 诊断（根因分析）

### 1.1 `raw.githubusercontent.com` 为何在 r2 评测中超时

**根因：连接层瞬断，非提取逻辑缺陷。**

实测（2026-12-19，本环境）：

```
curl -sS https://raw.githubusercontent.com/torvalds/linux/master/README  → 200, 0.74s, 6034B
node fetch (冷连接)  → 首次约 50% 概率在 connect 阶段失败（TypeError: fetch failed, cause ETIMEDOUT/ECONNRESET）
node fetch (重试)    → 1–1.7s 内成功，6034 字符
```

r2 评测（`docs/r2-quality-report.md` §3）中 `raw.githubusercontent.com` 与 `react.dev` 各自 16–18s `WEB_FETCH_TIMEOUT`，是因为：
1. HTTP 段（8s 预算）首次 connect 阶段超时（该 host 的冷 TCP/TLS 握手在本环境偶发失败）；
2. 浏览器段继承剩余预算（~7.5s），但 `Lightpanda` 的 `goto` 同样走 OS 网络栈，对同一 host 再次超时；
3. 两段合计耗尽整个 fetch 预算，报 `WEB_FETCH_TIMEOUT`，而内容其实只需一次成功 GET 即可返回。

`react.dev` 在 r2 评测时 16231ms 超时，但本次评测中 204ms 即返回 11661 字符：r2 时恰好赶上 `react.dev` 的冷连接失败窗口，且 `Lightpanda` 的 settle 阶段（`BROWSER_SETTLE_MS=1200ms`）未等到 DOM 稳定即超时。本次评测中 `react.dev` 的 HTTP 段（`fetchArticleConditional`）直接成功，无需浏览器。

**可确认的代码缺陷：** `fetchArticleConditionalUnshared` 在 connect 阶段失败后直接抛出，不重试。`raw.githubusercontent.com` 这类「首次 GET 冷连接偶发失败、重试即成功」的 host（纯文本 README、API 响应）是插件的主要 raw 文本用例，一次有界重试即可修复，代价为零（重试本身受 `attemptSignal` 即调用方 deadline 约束，host 不恢复时第二段同样超时，总耗时不超原有预算）。

### 1.2 `react.dev` 的超时

`react.dev/learn` 在 r2 评测中 16231ms 超时，本次评测中 204ms 返回 11661 字符（`/learn` 页本身服务端渲染完整 HTML，含 53 段正文，`httpOnly` 段已能提取 11661 字符，浏览器非必需）。r2 超时是环境冷连接偶发失败（同 1.1），非 `react.dev` 本身的 JS 渲染问题。

### 1.3 `github.com/torvalds/linux`（repo-readme）

本次评测中 18555ms `WEB_FETCH_TIMEOUT`，`curl` 连续 5 次 15s 超时（`HTTP 000`），本环境 `github.com` 页面（非 `raw.githubusercontent.com`）网络不可达。这是环境网络限制，非代码缺陷，如实记录。

## 2. 修复

### 2.1 `fetchArticleConditionalUnshared`：connect 阶段瞬断重试一次

`index.js` 的 `fetchArticleConditionalUnshared` 中，`fetchRedirectSafe` 失败后，若错误是 **connect 阶段瞬断**（`UND_ERR_CONNECT*`、`ECONNRESET`、`EAI_AGAIN`、`ETIMEDOUT`、`EHOSTUNREACH`、`ENETUNREACH`、`ECONNREFUSED` 任一），立即重试一次（无 backoff——实测失败模式是首次冷连接超时后第二次即成功，等待只会烧预算）。重试本身仍受 `attemptSignal`（调用方 deadline）约束。

不重试的情形（已映射的错误码、HTTP 4xx/5xx 响应、重定向链、已 abort 的调用方）行为不变。

### 2.2 其余不变

- 纯文本 / `text/markdown` / `application/json` 的 `kind: 'raw'` 路径已有，行为不变（`raw.githubusercontent.com` 本次评测直接 200 返回 6033 字符，证实 raw 路径正常）。
- `WEB_FETCH_BLOCKED` / tiny / 404 策略不变。
- `SSRF` 校验与重定向安全检查不变。
- 不加新依赖。

## 3. 测试

### 3.1 确定性测试（`test/unit-extract-r3.test.mjs`，17 条，全离线）

命令：`WEB_SEARCH_CACHE_DB=/tmp/r3-ext-one.db node --test test/unit-extract-r3.test.mjs` → **17 tests / 17 pass / 0 fail**。
全套：`WEB_SEARCH_CACHE_DB=/tmp/r3-ext-suite.db node --test test/*.test.mjs` → **269 tests / 249 pass / 0 fail / 20 todo**（基线 252 / 232 / 0 / 20；新增 17 条全部 pass）。

| 组 | 用例 | 说明 |
|---|---|---|
| connect 重试 | 首次 ECONNRESET → 重试成功 | `attempt===2`，返回 200 正文 |
| connect 重试 | 首次 EAI_AGAIN → 重试成功 | `attempt===2`，`kind:'raw'` |
| connect 重试 | HTTP 404 不重试 | `attempt===1`，返回 status 404 |
| connect 重试 | 已映射错误（WEB_FETCH_TIMEOUT）不重试 | `attempt===1`，原错误码抛出 |
| connect 重试 | 连续两次瞬断 → 仅重试一次后抛 `WEB_FETCH_FAILED` | `attempt===2` |
| raw 类型 | `text/markdown` / `application/json` / `text/plain` → `kind:'raw'` | 原有行为，回归锁定 |
| 编码 | 头 `charset=gb18030` 解码 / 无头 charset 时 `<meta charset>` | 原有行为，回归锁定 |
| meta 兜底 | `extractMetaDescription` 提取 ≥120 字符且含句子的 description；无 meta 时为无句子短文本 | 原有行为 |
| 契约 | `runFetch` 对 404 返回结果而非 throw | DSH fetch 契约 |
| 类型/空体 | `application/pdf` 在 HTTP 层抛 `WEB_FETCH_FAILED`；空 HTML 体 HTTP 层返回 `kind:'html'`、`content:''` | 在 `fetchArticleConditional` 层断言（`runFetch` 会把 thin 页面升级到浏览器段，离线套件无浏览器） |
| 工具函数 | `classifyContentType` html/raw/undefined；`parseCharset` 头解析 | 原有行为 |

说明：`runFetch` 对 404 直接返回结果；对「HTTP 段无正文/不支持类型」会进入浏览器降级（r2 既有行为，本轮未改），因此二进制/空体断言放在 HTTP 层 `fetchArticleConditional`，与实现边界一致。

### 3.2 真实网络前后对比

运行命令（基线 = round-2 代码 `41d6562`，修复后 = 本分支）：

```bash
rm -f /tmp/r3-before-ext.db
WEB_SEARCH_CACHE_DB=/tmp/r3-before-ext.db node scripts/r3-extraction-probe.mjs /tmp/r3-before-ext.json
rm -f /tmp/r3-after-ext.db
WEB_SEARCH_CACHE_DB=/tmp/r3-after-ext.db node scripts/r3-extraction-probe.mjs /tmp/r3-after-ext.json
```

两次运行各 12 个目标站点，`Lightpanda CDP 127.0.0.1:9222` 可用。

**基线（round-2, 41d6562）：**

| tag | URL | 状态 | 耗时 ms | 正文字符 | 段落 | 截断 |
|---|---|---|---|---|---|---|
| tiny | example.com/ | 200 | 375 | 156 | 1 | 否 |
| docs | nodejs.org/api/fs.html | 200 | 687 | 30000 | 38 | **是（截断上限）** |
| docs | MDN Array/map | 200 | 188 | 7965 | 53 | 否 |
| repo-readme | github.com/torvalds/linux | — | 18555 | 0 | — | **WEB_FETCH_TIMEOUT**（本环境 github.com 页面不可达，curl 000） |
| plain-text | raw.githubusercontent.com/.../README | 200 | 127 | 6033 | 42 | 否 |
| cn-blog | ruanyifeng.com/blog/.../restful_api | 200 | 326 | 3680 | 46 | 否 |
| cn-article | ibm.com/developerworks/cn/... | 200 | 705 | 1394 | 24 | 否 |
| cn-blog | cnblogs.com/r00tuser/p/7255939 | 200 | 57 | 3329 | 57 | 否 |
| cn-tutorial | liaoxuefeng.com/wiki/... | 200 | 91 | 4612 | 85 | 否 |
| challenge | 36kr.com | 200 | 3392 | 1132 | 15 | 否 |
| js-heavy | react.dev/learn | 200 | 204 | 11661 | 84 | 否 |
| 404 | example.com/definitely-missing-xyz-123 | 404 | 214 | 156 | 1 | 否 |

**修复后（本分支）：**

| tag | URL | 状态 | 耗时 ms | 正文字符 | 段落/截断 |
|---|---|---|---|---|---|
| tiny | example.com/ | 200 | 321 | 156 | 未截断 |
| docs | nodejs.org/api/fs.html | 200 | 534 | 30000 | **是（截断上限）** |
| docs | MDN Array/map | 200 | 125 | 7965 | 未截断 |
| repo-readme | github.com/torvalds/linux | — | 18556 | 0 | **WEB_FETCH_TIMEOUT**（环境不可达） |
| plain-text | raw.githubusercontent.com/.../README | 200 | 146 | 6033 | 未截断 |
| cn-blog | ruanyifeng.com/blog/.../restful_api | 200 | 370 | 3680 | 未截断 |
| cn-article | ibm.com/developerworks/cn/... | 200 | 875 | 1394 | 未截断 |
| cn-blog | cnblogs.com/r00tuser/p/7255939 | 200 | 75 | 3329 | 未截断 |
| cn-tutorial | liaoxuefeng.com/wiki/... | 200 | 233 | 4612 | 未截断 |
| challenge | 36kr.com | 200 | 3944 | 1132 | 未截断 |
| js-heavy | react.dev/learn | 200 | 190 | 11661 | 未截断 |
| 404 | example.com/definitely-missing-xyz-123 | 404 | 195 | 156 | 未截断 |

**结论（如实）：** 12 站点前后状态码与正文字符数完全一致，差异仅为耗时噪声。本次两次运行中 `raw.githubusercontent.com` 与 `react.dev` 都首次即成功，**重试未触发**，因此探针不能证明线上收益；重试只影响「首次 connect 阶段瞬断、下一次即成功」的偶发情形，其行为由 5 条确定性测试锁定。`github.com` 页面在本环境持续不可达（`curl` 连续 5 次 15 s 超时），两次运行均超时，属环境限制。

## 4. 遗留问题

1. `github.com/torvalds/linux`（repo-readme）在本环境网络不可达（`curl` 连续 5 次 15s 超时），无法做前后对比；这是环境网络限制，非代码缺陷，如实记录。
2. `raw.githubusercontent.com` 的冷连接偶发失败是环境网络特征（本 sandbox 出口对 GitHub 的 TCP/TLS 握手偶发 reset）；重试修复只在「首次失败、重试即成功」时生效，12 站点探针两次运行均未触发重试，未测到线上耗时/成功率差异。若 host 持续不可达（如 `github.com` 页面），重试不会改变结果，仍报 `WEB_FETCH_TIMEOUT`（受调用方 deadline 约束）。
3. `nodejs.org/api/fs.html` 30000 字符截断是 `MAX_CONTENT_CHARS` 配置上限，行为符合预期，非缺陷。
4. `36kr.com` 在 `Lightpanda` 下 3392ms 才完成（首页 JS 渲染 + `BROWSER_SETTLE_MS`），`httpOnly` 段仅 52 字符，浏览器段补齐到 1132 字符，属正常降级路径，非缺陷。
