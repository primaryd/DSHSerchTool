# R4 搜索质量：360 移动端健康窗口、节流、分页与回退（r4/quality）

本文记录 R4 质量子任务的动机、改动、决策、验证与局限。基线为 `004b652`（R3 收尾，`round-3`），分支 `r4/quality`。配套文档：评测集与 47 条基线见 [`docs/r4-eval-suite.md`](./r4-eval-suite.md)。

## 1. 目标与结论

R4 的目标是“让搜索质量尽可能靠近主流引擎”。在 2026-12-20 的实测环境里，360 移动端（`m.so.com`）存在每客户端 2–3 次请求即转 `302 → qcaptcha` 的短健康窗；R3 时期的代码把 360 分页关闭（`SO_PAGING_ENABLED=false`），对限流只做了“失败就冷却 10 分钟”的粗处理，并且用 `redirect: 'follow'` 把捕捉到的限流跳转多花一次请求跟到验证码页。结果有两种坏情况：

- 360 健康时：每次只取 5–7 条，`pn=2` 的 8 条增量覆盖拿不到；
- 360 限流时：一跳 302 被跟随、白花一次请求，之后整段冷却期中文查询全部回退 Bing；混合 how-to 查询在 Bing 上稳定退化成“如何”词典/歌词（见 47 条基线的最差查询）。

R4 的改动把 360 从“开关 + 长冷却”改成**有测量的窗口调度器**：

| 能力 | 改动前（004b652） | 改动后（r4/quality） |
|---|---|---|
| 360 分页 | 关闭（`false`），只取第 1 页 | 开启（`SO_PAGES=2`），仅在健康窗口有预算时取第 2 页并融合去重 |
| 360 请求节流 | 无；并发搜索各发各的 | 进程内串行，间隔 `SO_REQUEST_GAP_MS=1200ms` |
| 限流识别 | 跟 302 到 qcaptcha 后靠“无结果列表”识别 | 首跳 `redirect:'manual'`，识别 `302 → qcaptcha` 直接计为 blocked，省掉一跳 |
| 限流冷却 | 通用 10 分钟 `ENGINE_COOLDOWN_MS` | 60s 起步、连续被封翻倍、上限 10 分钟（`SO_PROBE_COOLDOWN_MS` / `SO_PROBE_BACKOFF_MAX_MS`） |
| 健康预算 | 无 | 90s 窗口内最多 3 次请求；第 2 页只在有预算时发起 |
| tight deadline | 调用方被 `untilAborted` 拒绝后，共享单飞 fetch 仍会在 gap 后发请求 | 启动共享 flight 前先按剩余预算 + pacing 等待做检查，不足则不发起 |

结论：在**当前 360 被限流**的环境里，可观测到的直接收益是回退更快、更省限流预算（同一查询基线 1570ms → 1272ms），Bing 回退结果集合相同；在**360 健康**时，新增分页可使中文搜索从 5–7 条提升到 8 条并覆盖第 2 页专属结果，且窗口/节流逻辑由 13 条离线状态机测试覆盖。**注意**：这不是“已让混合 how-to 追上主流引擎”的结论——360 被限流时该查询仍回退 Bing 并命中“如何”词典/歌词；要消除该失败需要查询词/意图层的改动（见第 6 节与 r4 评测文档 §6）。

## 2. 实测证据（360 限流行为）

Lead 探针，2026-12-20 03:17–03:19 UTC，直接请求 `https://m.so.com/s?q=...`（移动 UA，`redirect:'manual'`）：

| 次序 | 请求 | 结果 |
|---|---|---|
| 1 | `决策树 算法` | HTTP 200，8 张 `res-list[data-pcurl]` 卡片，标题与决策树相关 |
| 2 | `如何用 Python 实现决策树` | HTTP 200，8 张卡片，均与 Python/决策树实现相关（说明 360 健康时混合 how-to 是好的） |
| 3 | 同查询 `pn=2` | HTTP 200，8 张新卡片，与第 1 页不重复 |
| 4 | `杭州 天气` | HTTP 302 → `http://qcaptcha.so.com/?ret=...`，限流窗关闭 |

之后在 03:49–03:52 UTC 与 03:35–03:39 UTC 的探测均为首请求即 302 → qcaptcha（`docs/r4-eval-baseline.log`、`docs/r4-probe-*.json`）。即：**窗口是“约 2–3 次连续请求”量级的共享配额**，节流与预算判断必须按进程/主机视角做，不能按查询做。本文的 `SO_HEALTH_MAX_REQUESTS=3`、`SO_REQUEST_GAP_MS=1200`、`SO_PROBE_COOLDOWN_MS=60s` 均据此设置；1200ms 是保守值（未在健康窗内做间隔梯度实验，见局限）。

编码：插件对 360 统一使用 `encodeURIComponent`（空格 → `%20`），R3 实测可用；`+` 与 `%20` 在健康窗内的相关性对比未能在当前限流环境复现，因此未把编码当作相关性杠杆，只集中到 `soSearchUrl()` 一处，避免探针与实现漂移。

## 3. 改动清单（`index.js`，+?/-?；详见 `git diff 004b652..HEAD`）

**常量与纯函数（顶部）**

- `SO_PAGING_ENABLED = true`、`SO_PAGES = 2`：分页改为由健康窗口门控，而非常量关闭。
- `SO_REQUEST_GAP_MS = 1200`、`SO_HEALTH_WINDOW_MS = 90_000`、`SO_HEALTH_MAX_REQUESTS = 3`、`SO_PROBE_COOLDOWN_MS = 60_000`、`SO_PROBE_BACKOFF_MAX_MS = 10*60_000`。
- `FETCH_START_MIN_REMAINING_MS = 500`：**lead 修复**。最初版本在 `fetchEnginePage` 用 `MIN_PAGE_REMAINING_MS`（3000ms）做启动门槛，导致默认 3000ms 预算的调用方（`test/helpers.mjs` 的 harness、部分真实调用）永远“剩余 < 3000”而立即超时；现改为 500ms 的启动下限，并单独把 360 的 pacing 等待计入预算。
- `SO_CAPTCHA_REDIRECT`、`isSoCaptchaRedirect(status, location)`：识别 301/302/303/307/308 且 location 命中 `qcaptcha.so.com|so.com/captcha`。
- `soSearchUrl(query, page)`：360 URL 的唯一构造点。
- `soHealth` + `resetSoHealth()` / `soBudgetAvailable()` / `noteSoOutcome(blocked)` / `soProbeCooldownMs()` / `markSoBlocked(reason)`：健康窗口与探测退避；`markSoBlocked` 同时写入 `engineBlockedUntil`，使 runSearch / runTermSearch / attemptSearchHttp 的引擎可用性判断一致。
- `soGapChain` / `soLastRequestAt` / `awaitSoRequestGap(deadline)` / `resetSoPacing()`：串行化 360 请求；deadline 不足时返回 `false` 跳过而不是迟到发送。

**抓取路径**

- `attemptSearchHttp`：分页循环增加 `if (engine === 'so' && !soBudgetAvailable()) break`；注释说明分页由窗口而非常量控制。
- `fetchEnginePage`：**lead 修复**——若没有同 key 的 in-flight 请求，先计算 `pacedWait`（360 的 gap 等待），`deadline - now - pacedWait < FETCH_START_MIN_REMAINING_MS` 时直接 `WEB_SEARCH_TIMEOUT`，不启动共享 flight。修复了“调用方 400ms 已超时，但共享 fetch 仍在 1.2s 后发出请求”的泄漏（原测试在整套运行时被下一个测试的 stub 捕获，表现为 `calls=3` 而非 2）。
- `fetchEnginePageUnshared`：
  - 360 每个 attempt 先 `awaitSoRequestGap(deadline)`；
  - 360 使用 `redirect: 'manual'`，首跳命中 qcaptcha 则 `response.body?.cancel?.()`、`markSoBlocked` 并抛 `WEB_SEARCH_BLOCKED`（不再跟随验证码页）；
  - 200 限流页同样走 `markSoBlocked`；
  - 成功解析后 `noteSoOutcome(false)`。
- `attemptSearchInner`（浏览器路径）：360 URL 改用 `soSearchUrl(query, 1)`；**浏览器路径的 360 导航未接入 pacing/预算**（见局限）。
- `apply()`：reload 时 `resetSoHealth()` + `resetSoPacing()`，避免新实例继承旧窗口。
- 测试导出：`soSearchUrl, isSoCaptchaRedirect, soHealth, resetSoHealth, resetSoPacing, soBudgetAvailable, noteSoOutcome, soProbeCooldownMs, SO_REQUEST_GAP_MS, SO_HEALTH_MAX_REQUESTS, SO_PAGING_ENABLED, SO_PAGES, SO_PROBE_COOLDOWN_MS, SO_PROBE_BACKOFF_MAX_MS`（契约仍是 `apply`/`inject`）。

## 4. 关键决策与理由

1. **分页开启，但不是无条件开**：`pn=2` 已验证有 8 条不重复增量，对中文长尾/多锚点查询是真实覆盖；但 360 限流是主机级配额，所以第 2 页只在 `soBudgetAvailable()`（90s 窗口内 ≤3 次、无 block）时发。第 1 页永不因窗口被扣留——宁可发一次可能被拒的请求，也不能让查询空手而归。
2. **窗口计数包含第 1 页**：probe 表明限流按请求数计，不是按“分页数”计。
3. **block 后短冷却 + 指数退避**：qcaptcha 是负载卸载而非永久封禁；R3 的 10 分钟一刀切会让恢复后的中文查询长时间只能走 Bing。60s 首探 + 翻倍上限 10 分钟既恢复快又避免“每个查询都探一次”。
4. **302 即 block**：跟随 qcaptcha 只是把同一个失败变成两次请求；`manual` + location 判定把“省一跳”也作为限流预算保护。
5. **启动门槛用 500ms 而非 3000ms**：3000ms 是“分页是否值得再加一页”的门槛，不是“第一页能否开始”的门槛；默认超时 3000ms 的调用方必须还能发第一页。这是测试暴露的集成问题，不能照搬分页常量。
6. **紧 deadline 调用方不得留下迟到请求**：共享单飞让“等不及的调用方”退出，但不该让请求在它退出后才发；`fetchEnginePage` 的预检查把“pacing 等待 + 剩余预算”算进去，既保留 join 语义（已有 flight 允许加入），又阻止新迟到请求。

## 5. 验证

### 5.1 测试

```
cd /root/DSH/worktrees/r4-quality
node --test test/*.test.mjs
# tests 319, pass 299, fail 0, todo 20 (R3 基线：286 pass + 20 todo；本分支新增 13 条 unit-r4-quality 全绿)
node --test test/unit-r4-quality.test.mjs
# 13 pass (0 fail)
node scripts/eval-ranking-r2.mjs ./index.js
# summary: ndcg5 0.9313, precision3 0.875, duplicateCount 0, lowValueTop3 2, snippetCoverage 0.775（与 004b652 相同，无退化）
```

`test/unit-r4-quality.test.mjs` 的 13 条离线状态机测试覆盖：`soSearchUrl`、`isSoCaptchaRedirect`、窗口预算边界、block 退避翻倍、1200ms 间隔、紧 deadline 不发迟到请求（含 lead 修复的回归语义）、第 2 页融合去重（8 条、2 次调用）、预算耗尽只取第 1 页、首页已满不再花窗口、302 识别且不跟随、200 限流页、限流后回退 Bing 且不再探、健康 360 不碰 Bing。

### 5.2 实测（当前 360 被限流）

`node scripts/r4-quality-probe.mjs --out ... --gap 1500`，分别对基线 `004b652`（`/root/DSH/DSHSerchTool/index.js`）与本分支运行；原始记录：`docs/r4-probe-baseline.json` / `docs/r4-probe-r4.json`。

| 阶段/查询 | 基线 004b652 | r4/quality |
|---|---|---|
| 原始 360 首请求 | 302→qcaptcha（follow 路径） | 302→qcaptcha（manual 首跳即判 block） |
| `决策树 算法`（冷缓存，360 限流→Bing） | 1570ms，8 条，top3: tup.tsinghua / runoob / cnblogs | 1272ms，8 条，top3 相同 |
| `如何用 Python 实现决策树`（回退 Bing） | 187ms，8 条，top3: zhihu / wenku.baidu / music.163 | 196ms，8 条，top3 相同 |
| `空气质量 标准`（360 限流→Bing） | 203ms，8 条，top3: iqair.cn / aqistudy.cn / waqi.info | 203ms，8 条，top3 相同 |
| `python asyncio timeout`（英文→Bing） | 188ms，7 条，top3: python.org / jetbrains / runoob | 191ms，7 条，top3 相同 |

解读：360 限流时两版结果集一致（都回退 Bing），r4 在首个中文查询上少一跳、快约 300ms；**分页/窗口的收益无法在当前限流环境做 live A/B**，由 13 条离线测试证明。360 健康时 `如何用 Python 实现决策树` 会直接由 360 回答（基线 03:17 探针 8/8 相关，且 r4 单测 `a healthy 360 answers a mixed how-to query without touching Bing` 固化了“不落 Bing”的行为）。

### 5.3 全量 live 评测（47 条）

作为与评测集分支的对照，`r4-eval-suite` 在 `004b652` 上的 47 条基线（360 全程不可用、80.85% 回退）见 `docs/r4-eval-suite.md` / `docs/r4-eval-baseline.json`。本文不重复；合并后由 Lead 用 `scripts/quality-eval-r4.mjs` 对 r4 合并版再跑一次 A/B（两次要求同一 fixture hash）。

## 6. 局限与残留

1. **360 当前被限流**：47 条 live 评测的基线是“降级表现”，不代表 360 健康时的质量；健康窗的分页/编码收益只能靠离线状态机 + 03:17 探针证据。等配额恢复后应用 `node scripts/r4-quality-probe.mjs --gap 1500` 复测，再决定是否调 `SO_REQUEST_GAP_MS` / `SO_HEALTH_MAX_REQUESTS`。
2. **`%20` vs `+` 未在健康窗内做相关性 A/B**；实现只固定 `%20`。
3. **浏览器路径未接 pacing**：`attemptSearchInner` 只在 HTTP 路径失败后兜底；若 360 的 HTTP 返回非限流错误而走浏览器，浏览器导航不受 `soHealth` 预算约束（仍受 `engineBlockedUntil` 约束）。
4. **健康窗口参数来自一次探测**：`3 次/90s`、`1200ms` 是保守取值，未做间隔梯度或更长窗口实验；若 360 配额恢复后表现不同，以实测为准。
5. **混合 how-to 在 360 限流时仍退化**：47 条评测中 `如何用 Python 实现决策树` top3 为“如何”词典/张悬歌词/搜狐文；这与 360 节流无关，属于查询词/意图层（`如何` 进入主题词与拆分、Bing 回退查询未去疑问词），见 `docs/r4-eval-suite.md` §6 与 R4 报告后续项。
6. **未改排名与 gate 逻辑**：`eval-ranking-r2` 与 R3 一致（0.9313 / 0.875 / 2 / 0.775），本分支不触碰排名、去重与 gate；避免与 R4 评测集之外的口径混淆。

## 7. 复现

```bash
cd /root/DSH/worktrees/r4-quality
node --test test/unit-r4-quality.test.mjs
node --test test/*.test.mjs
node scripts/eval-ranking-r2.mjs ./index.js
node scripts/r4-quality-probe.mjs --out /tmp/r4-quality-probe.json --gap 1500
# 基线对照（同一探针）：
node scripts/r4-quality-probe.mjs --out /tmp/r4-quality-probe-baseline.json --gap 1500 \
  --module /root/DSH/DSHSerchTool/index.js
```
