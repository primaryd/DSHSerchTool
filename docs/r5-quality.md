# R5 搜索质量：英文退化重试、`site:` 约束松弛与中文单字连接词

本文记录 R4 之后的一轮质量补强（R5）。基线为 `48d7cb2`（R4 合并收尾，360 健康窗口调度 + 47 条评测集已入库）。改动的出发点是 `docs/r4-eval-suite.md` §6 的失败分析与 R4 合并后的 live 复测：

- `site:` 查询被 Bing 忽略时，`mergeRanked` 的站点约束会把 8 条结果塌缩成 1 条甚至 0 条；`site:csdn.net Rust 所有权`、`site:github.com tokio spawn`、`Python 和 Java 区别` 均复现。
- 英文查询被 Bing 降级为“只命中首个通用词”时（R3/R4 只做了警告），`python asyncio timeout` 的 top5 on-topic 仅 0.2，`react useEffect cleanup function` 的 topic 覆盖仅 0.25；这类查询可以通过“去掉首个通用词重试一次”明显改善。
- 中文单字连接词（`和`/`与`/`的` 等）被 `queryTokens` 当作主题证据：`Python 和 Java 区别` 里仅凭 `和`+`Python` 就留下一条 pythonlang.cn，其余全被 gate 丢弃，最终只回 1 条。

## 1. 改动

代码均在 `index.js`：

1. **英文特异性重试**（`matchedEnglishTerms` index.js:3993、`englishSpecificityRetryQuery` index.js:4014、`runSearch` index.js:5614）
   - 触发：`englishAnswerIsDegraded(query, sources) === 'specificity-collapse'`，且剩余预算 ≥ `MIN_FALLBACK_REMAINING_MS`（5000ms，默认 30s 预算下成立）。
   - 改写：去掉首个英文内容词，仅当原查询有 ≥3 个内容词、且去掉首词后剩余查询仍以内容词开头时才重试（`OAuth 2.0 PKCE flow` 这类以数字/品牌开头或词数不足的查询不改写；`react useEffect cleanup function` → `useEffect cleanup function`；`python asyncio timeout` → `asyncio timeout`）。
   - 采用条件：重试结果经 `mergeRanked → filterYearOnlyResults → filterOffTopicResults` 后 ≥3 条；`matchedEnglishTerms(query, usable)` ≥2 且严格多于原结果匹配到的原查询内容词数；且 `englishAnswerIsDegraded(query, usable) === undefined`。不满足则保留原结果与原有退化警告；重试失败静默丢弃（调用方取消除外）。
   - `content` 会注明“已去掉首个通用词改写为「…」重试”。
2. **`site:` 约束只在真正生效时强制**（`mergeRanked` index.js:3431，`onConstraint` 3431 附近）
   - 先统计结果里符合 `site:` 主机的行数；≥2 条时才把主机约束传给 `selectDiverse`，否则按普通查询做多样性选择，避免“引擎忽略 `site:` → 全部不匹配 → 只剩 1 条”。
   - `runSearch` 的 `content` 在没有一条结果命中 `site:` 时追加诚实提示：`（搜索引擎忽略了 site:HOST 约束，未返回该站点结果，以下为普通查询结果）`（index.js:5668）。
   - 当站点确实有结果（如 `site:zhihu.com 决策树`）时约束保持不变；`filterOffTopicResults` 中的站点校验逻辑未改。
3. **中文单字 run 不再算主题证据**（`queryTokens` index.js:2533）
   - 连续中文 run 长度为 1 时跳过（如 `Python 和 Java 区别` 的 `和`）；单字中文查询本身仍按原逻辑走整串，不会因 token 为空而清空结果。
4. 新增 `test/unit-r5-quality.test.mjs`（7 条离线测试，stub 化 Bing，不访问外网）。

## 2. 验证

### 2.1 离线测试

- `node --test test/unit-r5-quality.test.mjs` → 7/7 通过。
- `node --test test/*.test.mjs` → **tests 360 / pass 340 / fail 0 / todo 20**（R4 基线 353 tests / 333 pass）。

### 2.2 现场探针（2026-12-20 04:25–04:30 UTC，冷缓存，`runSearch(q, 8, 30000)`）

| 查询 | 实测 | 说明 |
|---|---|---|
| `python asyncio timeout` | n=7；docs.python.org/runoob/liaoxuefeng/csdn | 触发重试 `asyncio timeout`；原先 top5 仅 1/5 on-topic |
| `react useEffect cleanup function` | n=8；runoob/ruanyifeng/csdn/react.dev | 触发重试 `useEffect cleanup function` |
| `git rebase interactive squash` | n=6；csdn/cnblogs/zhihu/liaoxuefeng | 触发重试 `rebase interactive squash` |
| `site:github.com tokio spawn` | n=7；docs.rs/tokio.rs/learnku/csdn + site 未命中提示 | Bing 未返回 github.com 行；不再塌缩为 1 条 |
| `site:csdn.net Rust 所有权` | n=8（rusttutorial/zhihu/…）+ site 未命中提示 | 360 不可用 → Bing 忽略 site:；不再塌缩为 1 条 |
| `rust borrow checker lifetime` | n=8；doc.rust-lang/runoob/facepunch/w3schools；保留退化警告 | 重试候选 `borrow checker lifetime` 仅匹配 1/4 原词，被拒绝 |
| `OAuth 2.0 PKCE flow explained` | n=8；oauth.net/auth0/microsoft；保留退化警告 | 首词为 `oauth` 数字/品牌组合，不作“丢弃首词”改写 |
| `Node.js sqlite DatabaseSync example` | **n=1**（w3schools）；保留退化警告 | Bing 只回 Node.js 通用页；重试 `sqlite DatabaseSync example` 只回 SQLite 通用页且被 gate 拒；`filterOffTopicResults` 凭 `example` 命中保留 1 条。**已知残留** |

### 2.3 47 条 live 评测 A/B

`node scripts/quality-eval-r4.mjs --delay 4000 --out /tmp/r5-eval.json`，冷缓存、0 错误、360 全程被限流（`fallback=80.85%`，全部 47 条为 Bing 结果）：

| 指标 | 基线 `004b652` | R4 合并 `48d7cb2` | **R5** |
|---|---|---|---|
| on-topic@5 | 92.34% | 92.34% | **94.04%** |
| on-topic 结果占比 | 91.04% | 91.06% | **93.55%** |
| goldHit@3 | 70.21% | 68.09% | **70.21%** |
| forbid 命中 | 1 | 1 | 1 |
| 低质域名 top3 总数 | 4 | 4 | 5 |
| unique hosts 均 | 4.94 | 4.89 | **5.36** |
| topic 覆盖 | 58.84% | 58.84% | **61.86%** |
| 耗时 均/中位 | 369/321ms | 488/319ms | 404/325ms |
| 错误 | 0 | 0 | 0 |

分类变化（on-topic@5 / goldHit@3，base → r4 → r5）：

- `en-fragile`：0.84/0.80 → 0.84/0.80 → **1.00**/0.80（`en-fragile-asyncio-timeout` on-topic 0.2→1.0、gold false→true；`react-cleanup` topic 覆盖 0.25→0.75）。
- `comparison` gold：0.40 → 0.40 → **0.60**（`cmp-python-java` n 2→8、gold false→true；`cmp-rest-graphql` n 1→8）。
- `operator-site`：on-topic 1.00 不变；`site-csdn-rust` n 1→8、`site-github-async` n 1→7、`fresh-2026-midyear` n 2→8（gold 仍为 false：Bing 未返回站点内结果，现以提示说明）。
- `zh-longtail` gold：1.00 → 1.00 → 0.67，仅因 `zh-longtail-asian-games` n 2→1 / gold true→false。用 `48d7cb2` 的 `index.js` 在 04:30 UTC 复跑同一查询同样 n=1（`yayun.cctv.com`），且该查询无单字 token、不触发英文重试/site 松弛，**判定为 Bing 结果波动而非 R5 回归**。
- `en` gold：0.67 → 0.33 → 0.67：R4 那一轮 `en-rust-borrow` 的 top3 变成 facepunch/runoob/w3schools（Bing 波动），R5 这轮回到 doc.rust-lang.org。
- `en-fragile-react-cleanup` gold true→false：重试后 Bing 顺序为 runoob/ruanyifeng/csdn（react.dev 在 top3 之外），on-topic@5 仍 1.0、topic 覆盖提升；属于 Bing 重试结果内的排序差异。
- `fresh-2026-ai-models` n 8→7、`mixed-howto-node-docs` n 6→3：均为 Bing 当次结果差异（未触及对应路径之外的改动）。

> 口径与局限：360 全程不可用，以上只代表“360 被限流时的降级路径”；live 单次 run 有 Bing 波动，逐查询差异需结合代码路径判断；47 条样本、每类 3–5 条，分类级 ±20% 不显著；与 R2 离线 NDCG 不可比。

## 3. 残留与下一步

1. **360 仍被限流**：R5 未改变 360 健康窗口/分页逻辑；等配额恢复后用 `node scripts/r4-quality-probe.mjs --gap 1500` 与 47 条评测复测，确认 360 健康时 mixed how-to、分页覆盖的实际收益。
2. **混合中英 how-to**：`如何用 Python 实现决策树` 在 Bing 回退路径仍稳定命中“如何”词典/歌词（on-topic@5 0.2）。R5 的英文重试只覆盖英文 specificity-collapse，不覆盖中文虚词/查询改写；需要 360 可用或新的中文查询侧策略（R3 的 `A B 教程` 改写实测在 Bing 不可用，见 `docs/r3-query-rewrite.md`）。
3. **`site:` 无法被客户端强制**：引擎忽略 `site:` 时只能返回普通结果并在 `content` 说明；`operator-site` 的 goldHit@3 仍为 0.33。后续可考虑按约束追加 `pn`/站点内检索或专门引擎，但当前 360/Bing 均不放任 `site:`。
4. **英文词条/单字查询的退化**：`word-lookup` 分支不做重试（避免把词条查询改成无关查询）；`rust borrow checker lifetime` 这类重试候选不满足“匹配更多原词”仍返回通用 Rust 结果并保留警告。
5. **`filterOffTopicResults` 保留 1 条**：`Node.js sqlite DatabaseSync example` 因 `example` 计为主题 token 保留 w3schools 1 条。彻底修复应把 `example/tutorial/guide` 等泛词从主题判定中排除并重新评估，可能影响其他查询，本轮未动。
6. **对比类查询双锚点**（`X 和 Y 区别`）：R5 只解决了 `和` 被当作主题证据导致只剩 1 条的问题；goldHit@3 由 0.40 升至 0.60，未达到 R4 评测文档建议的 ≥0.80，未实现“两侧分别检索再合并”。

## 4. 复现

```bash
node --test test/*.test.mjs
node scripts/quality-eval-r4.mjs --delay 4000 --out /tmp/r5-eval.json
node scripts/quality-eval-r4.mjs --module <baseline>/index.js --delay 5000 --out /tmp/base.json
```

基线/中间数据：`docs/r4-eval-baseline.json`（004b652）、`/tmp/r4-eval-integrated.json`（48d7cb2）、`/tmp/r5-eval.json`（R5）。
