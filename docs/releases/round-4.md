# Round 4 — 360 调度与 47 条质量评测基线

- **Tag**：`round-4`（package `1.0.0` 系列）
- **日期**：2026-12-20
- **文档**：[docs/r4-quality.md](https://github.com/primaryd/DSHSerchTool/blob/round-4/docs/r4-quality.md)、[docs/r4-eval-suite.md](https://github.com/primaryd/DSHSerchTool/blob/round-4/docs/r4-eval-suite.md)
- **Full Changelog**：https://github.com/primaryd/DSHSerchTool/compare/round-3...round-4

## 为什么选这个版本作为 Release

Round 4 是项目从「能搜」转向「可测量地搜得好」的分界点，选它作为第一条 Release 有三个理由：

1. **第一次把 360 限流当成可调度资源**，而不是「失败就冷却 10 分钟」的开关：健康窗口、请求节流、分页、快速识别验证码跳转、指数退避，这些是之后所有中文搜索结果稳定性的底座。
2. **首次交付可复现的质量评测体系**：47 条带标签查询（12 类）、可对任意 `index.js` 运行的 live harness、纯函数评分与 34 条离线单测、基线原始数据。R5/R6/R7 的质量讨论和 A/B 都以此为基础；把这条基线发布出来，用户和贡献者才能用同一口径复跑、对比。
3. **可验证的直接收益**：在 360 被限流的环境里，同一中文查询回退 Bing 的耗时从 1570ms 降到 1272ms（少跟一次 302 到验证码页）；在 360 健康窗口里，开启 `pn=2` 分页让中文查询从 5–7 条提升到 8 条。

## 主要变化

### 360 健康窗口调度（`index.js`）

- 分页开启：`SO_PAGES=2`，仅在健康窗口还有预算时取第 2 页，并与第 1 页融合去重；
- 进程内串行 + 请求间隔 `SO_REQUEST_GAP_MS=1200ms`；
- 限流识别：`redirect: 'manual'`，首跳即识别 `302 → qcaptcha.so.com` 并直接计为 blocked，不再跟随到验证码页浪费一跳；
- 冷却：`SO_PROBE_COOLDOWN_MS=60s` 起、连续被封翻倍、上限 10 分钟；
- 健康预算：`SO_HEALTH_MAX_REQUESTS=3` 次 / 90s 窗口；第 2 页只在有预算时发起；
- tight deadline：共享单飞 fetch 启动前先按剩余预算 + pacing 等待做检查，不足则不发起；
- 统一 `soSearchUrl(query, page)` 入口，避免探针与实现漂移。

### 47 条质量评测集与 harness

- `test/fixtures/quality-queries-r4.mjs`：47 条、12 个分类（含 CN/EN/mixed、how-to、天气、site:、时间敏感、长尾等）；
- `scripts/quality-eval-r4.mjs`：对任意模块路径 live 运行，每次 run 使用独立 `WEB_SEARCH_CACHE_DB`，输出逐条 top5、引擎、耗时与聚合指标；评分/聚合为纯函数；
- `test/unit-r4-eval.test.mjs`：34 条离线 deterministic 测试（fixture 契约 + 评分函数合成样例）；
- `docs/r4-eval-baseline.json` / `.log`：基线原始数据与控制台输出。

## 验证

- 全量离线测试：**353 tests / 333 pass / 0 fail / 20 todo**（含本轮新增的 34 条评分测试与 13 条 360 调度状态机测试）。
- 47 条 live 基线（2026-12-20 03:35–03:39 UTC，360 全程限流、冷缓存、delay 4s、0 错误）：前 5 条相关率 92.34%、标准站点命中率 70.21%、360→Bing 回退 80.85%、耗时中位 321ms（旧口径；R7 起口径调整，新口径下同一份代码为 89.36%）。
- 调度实测：360 限流时同一中文查询 1570ms → 1272ms，结果集一致；360 健康时 `pn=2` 使中文查询 5–7 条 → 8 条。
- 注意：47 条基线记录的是「360 被限流时的降级表现」，不代表 360 健康时的质量；健康窗口的收益由 13 条离线状态机测试 + 03:17 探针证据覆盖。

## 升级与兼容

- 无破坏性变更；不新增依赖；中文查询仍优先 360，两个入口都不可用才回退 Bing。
- **已知限制**：`%20` vs `+` 编码未在健康窗口做相关性 A/B；浏览器腿不接入 pacing 预算；健康窗口参数（3 次/90s、1200ms）来自一次探测，属保守值；360 限流时混合 how-to 仍会退化为「如何」词典/歌词（由 R7 继续处理）。

## 适合谁

- 想复现 R4/R5/R7 评测基线、或需要 360 调度改动的用户。
- 只想要最新搜索质量与 DSH 兼容性的用户，请直接使用最新版 **v3.3.1（round-10）**。
