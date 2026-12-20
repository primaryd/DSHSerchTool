# Round 7 — 搜索质量：问句改写、诚实信号、无操作重建保护

基线：`70832e1`（Round 6 之后）。
本文件记录 Round 7 对搜索质量的改动、live 探针依据、测试结果与已知局限。
分层评测（47 条 R4 集、31 条 R6 集、24 条 R7 集）的 A/B 见 `docs/r7-eval.md`。

## 1. 为什么改

Round 6 的 31 条“全新、未针对优化”评测集上 on-topic@5 只有 58.7%，显著低于 R4 集的 92.3%。
逐条归因后发现，问题不是单一的“引擎坏了”，而是三类可分离的缺陷：

1. **引擎把问句当成了词条**。Bing 对完整问句做单字/词分割，返回「如何」的词典页、
   「为」的百科页、「2026」的日历页；而同一问题的名词短语形式可以正常命中。
   实测（2026-12-20 08:18 UTC，`scripts/r7-probe.mjs --raw`，`/tmp/r7-probe-before.json`）：

   | 查询 | 原句 on-topic | 改写后 on-topic | 改写 |
   |---|---|---|---|
   | 为什么高铁没有安全带 | 1/8 | 8/8 | 高铁为什么没有安全带 |
   | 如何在Linux上安装Docker | 0/8 | 8/8 | Linux Docker 安装 |
   | 如何用 FastAPI 写一个 WebSocket 服务 | 0/8 | 8/8 | FastAPI WebSocket 服务 |
   | 用Python写一个爬虫抓取豆瓣电影 | 0/8 | 8/8 | 豆瓣电影 爬虫 Python |
   | 上海迪士尼门票怎么买 | 7/8 | 8/8 | 上海迪士尼门票 |
   | 如何学习机器学习 | 7/8 | 8/8 | 机器学习 入门 |
   | 办理护照需要什么材料 | 7/8 | 7/8 | 护照 办理 材料 |
   | what is quantum entanglement | 8/8 | 6/8 | quantum entanglement |
   | how does mRNA vaccine work | 0/8 | 8/8 | mRNA vaccine |
   | best budget mechanical keyboard 2026 | 8/8 | 6/8 | mechanical keyboard |
   | how to center a div in css | 0/8 | 8/8 | center div css |
   | 2026年世界杯举办城市 | 0/8 | 7/8 | 世界杯 举办城市 |
   | 2026年12月重要新闻 | 0/8 | 8/8 | 12月 重要新闻 |

   （改写在“期望触发”的行上明显更好；`C罗现在效力哪个俱乐部 → 罗纳尔多 现在效力哪个俱乐部`
   在同一轮探针里是 0/8（早前窗口曾为 8/8），说明 Bing 窗口波动；`redis-mem`、`成都 天气`
   等对照查询原句本身就 8/8，不应改写。）

2. **混合查询/重建失败时没有任何诚实信号**。`englishAnswerIsDegraded` 只覆盖英文；
   混合中文查询不走逐词重建，问句退化后会“成功”返回 8 条不相干结果；R6 里
   `why-sky-blue`、`worldcup`、`calls` 等查询完全没有任何标记。

3. **一次性小修**：单字查询的“重建”是 no-op，却会多花一次请求并误标
   「已按词分别搜索并合并」；全 off-topic 时原样返回 8 条错结果，看起来像正常答案。

## 2. 改了什么（`index.js`，base `70832e1`）

### 2.1 问句改写（仅在答案“退化”时触发，最多一次）

- `answerIsDegraded(sources, tokens, limit=10)`（`index.js:3012`）：通用退化判定，覆盖中文/混合/英文。
  两个信号：`relevanceScore < 0.34`（`low-relevance`），或 top-5 中 on-topic 行占比 `< 40%`
  （`low-top-share`）。判据只看前 10 条，避免长列表稀释。
- `buildAnchorRewriteCandidates(query)`（`index.js:3052`）：中文/混合模板，实测验证过的每一对才加入：
  - `为什么X没有Y` → `X为什么没有Y`
  - `X怎么买|怎么办理|怎么申请|怎么预约|怎么领|多少钱` → `X`
  - `如何在<平台>上安装/部署/配置/使用/运行<X>` → `<平台> <X> 安装`
  - `如何用<技术>写/实现/开发/搭建/做<X>` → `<技术> <X>`
  - `用<语言>写/实现/开发/做<爬虫>抓取/爬取/采集<目标>` → `<目标> 爬虫 <语言>`
  - `如何(系统|快速|高效|从零|入门|零基础)?学习/入门/学会<X>` → `<X> 入门`
  - `办理<X>需要什么/哪些(材料|证件|手续)` → `<X> 办理 材料`
  - 句首 `C罗` → `罗纳尔多 <余下部分>`（带空格，实测被验证的形态；不做全名替换）
  - `site:` 前缀保留并重贴；含 `"`/`(`/`)` 的查询整体跳过；最多返回 1 个候选。
- `buildEnglishRewriteCandidates(query)`（`index.js:3124`）：`what is/are…`、`how does/do… work`、
  `how to/do i/can i…`、`best/top…`、`budget/cheap…`、`X in 2026`/`2026 X` → 去问句框架/购物修饰/裸年份。
- `degradedRewriteCandidates(query)`（`index.js:3160`）：中文/混合 = 锚点模板 + `stripTimeTerms`；
  英文 = 英文模板 + 既有 `englishSpecificityRetryQuery`；候选去重且不等于原句。
- `runSearch` 改写循环（`index.js:5819-5885`）：
  - 仅当 `result.sources.length > 0`、`answerIsDegraded` 命中、且不是天气归一化查询时运行；
  - 逐个候选尝试，**按原查询的 topic terms 计分**：中文 `usable.length >= 2 && onTopic > originalOnTopic`；
    英文 `usable.length >= 3 && retryMatched >= 2 && retryMatched > originalMatched && englishAnswerIsDegraded(原查询, usable) === undefined`；
  - 接受后 `degradedRewrite = candidate`、清空 `degradedReason`，`content` 追加
    `（引擎未命中该问法，已改写为「…」重试）`；
  - 任一请求失败不影响已持有的答案；每候选前检查 `MIN_FALLBACK_REMAINING_MS`。
- 旧的 R5 英文重试已并入该循环；`englishAnswerIsDegraded` 仍只用于英文候选接受门槛。

### 2.2 诚实信号（低置信度）

- `filterOffTopicResults`（`index.js:2888`）：全部 off-topic（`kept.length === 0`）时不再原样返回整表，
  改为返回引擎头部 `OFF_TOPIC_FALLBACK_ROWS = 3` 条样本（`index.js:2990`），让调用方看到引擎实际返回了什么。
- `LOW_CONFIDENCE_NOTICE = '（引擎可能未命中查询关键词，结果仅供参考，请谨慎参考）'`（`index.js:2987`），
  固定字符串，便于调用方/评测用正则识别。
- 触发条件（`index.js:5917-5922`）：
  - `degradedFallback`：退化且未被改写救回，但 `keepRelevant` 丢掉了部分行（保留的是 on-topic 子集）；
  - `offTopicTrimmed`：最终 `filterOffTopicResults` 把全 off-topic 列表裁成 3 条样本；
  - 两者任一 `unsure=true` 即追加 `LOW_CONFIDENCE_NOTICE`；`degraded` 为真但 `unsure` 为假时，
    中文也追加该 notice，英文沿用原 `（引擎未真正命中该查询的具体词…）` 文案；
  - 成功改写后不标 low-confidence（`degradedReason` 已清空）。
- 英文词条退化（word-lookup）信号保留（review 后修复，`9c42aa7`）：
  `degradedReason = answerIsDegraded(...) ?? (chinese ? undefined : englishAnswerIsDegraded(query, sources))`。
  通用判定只看“主题词是否在标题/摘要里出现”——`center a div` 被词典页回答时每行都含 `center`，
  会漏报；合并后英文词典/通用词退化仍会进入低置信提示与改写候选。新增测试
  `runSearch reports an English dictionary word-lookup answer as low confidence`。
- 说明：无结果（`sources.length === 0`）的路径由既有“未找到结果”文案处理，不在此 notice 范围。

### 2.3 无操作重建保护

- `runSearch` 的重建守卫由 `retryTerms.length >= 1` 改为 `>= 2`（`index.js:5751`）。
  单字/单词查询不再重复搜索同一词、不再误标「已按词分别搜索并合并」。
- 逐词重建本身仍只在 `rebuildable`（纯中文、非天气）且 `degraded` 时运行；混合/英文查询不进入该分支。

### 2.4 测试调整（契约变化，非放宽断言）

- `test/unit-gate-r3.test.mjs`：`filterOffTopicResults` 全 off-topic 的 R3 行为（原样返回）已改为 R7 行为
  （3 条样本）；其余 R3 门控断言不变。
- `test/qa-contract.test.mjs`、`test/unit-compat.test.mjs`：maxResults 测试的行数据加上 query 中的词，
  让答案保持 on-topic，从而继续测 maxResults clamp 而不是被 R7 的 off-topic 裁剪影响。
- 新增 `test/unit-r7-quality.test.mjs`（21 条）：模板（每条 live 验证对）、退化判定、`runSearch` 改写
  成功/不成功/健康跳过/天气跳过、低置信度三行样本与 notice、no-op 重建保护、`onTopicCount`。
- 新增 `scripts/r7-probe.mjs`：`--raw`（直连引擎比较原句/候选的 on-topic 数）与 `--full`（走 `runSearch`）。

## 3. 验证

在 `r7-quality` worktree（base `70832e1`）：

- `node --test test/unit-r7-quality.test.mjs` → **21 tests / 21 pass / 0 fail**（~1.2s，离线 stub）。
- `node --test test/*.test.mjs` → 在 `r7-quality` 为 **385 tests / 365 pass / 0 fail / 20 todo**；
  合并 `r7/eval` 后的集成为 **387 tests / 367 pass / 0 fail / 20 todo**（~20s）。
- 新增测试均为离线确定性测试（`stubFetch` 路由 `m.so.com` 到 captcha 302，使 `runSearch` 记录 360 冷却并回退 Bing），不依赖网络。
- 集成后的 live A/B（新口径 R7 集 24 条、R6 集 31 条、R4 集 47 条）与窗口标注见 `docs/r7-eval.md`。

## 4. 已知局限（未在本轮修）

- **`site:` 约束被引擎忽略时仍会塌缩**（`site:github.com tokio spawn` 等）：R7 的 `site:` 模板会保留前缀并触发改写，
  但若引擎仍忽略 `site:`，结果数偏少的问题在 `mergeRanked`/`filterOffTopicResults` 的站点约束下仍存在；
  `site:` 搜索的“硬约束恢复”建议留到下一轮（见 `docs/r7-eval.md` 的最差类别）。
- **比较类/多锚点**（`X 和 Y 区别`、`X 还是 Y`）没有模板；仅按原查询打分，第二锚点仍可能丢失。
- **中文虚词进 topic token**：`queryTokens` 仍把「如何在」「上安装」等问句框架作为 token；本次未改，
  以免影响既有的 50% 门控与 R3 测试；R7 模板/门控在真实查询上依赖 `onTopic` 计数，live A/B 需复核。
- **英文强退化窗口不可恢复**：本轮探针里 `mRNA vaccine` 曾在若干窗口整页无相关结果；模板只能减少问句框架
  带来的偏差，不能创造索引里没有的文档。`how to center a div in css` 的改写虽然 raw 8/8，
  全流程是否触发取决于原答案是否被判为 degraded。
- **模板覆盖有限**：每个模板只针对 live 验证过的问法形状，不做通用句法解析；`C罗 → 罗纳尔多` 在
  08:18 探针的候选是 0/8（波动），不保证每个窗口都有效。
- **`onTopic` 计数是词面近似**（与 R4/R6 评测同口径），可能把提到关键词的不相关页判为 on-topic，
  或把同义改写判为 off-topic。
- **Live 单次运行受 Bing 限流/窗口影响**；`docs/r7-eval.md` 中的 A/B 使用同一窗口前后紧邻运行并记录 canary。

## 5. 复现

```bash
node scripts/r7-probe.mjs --raw --out /tmp/r7-probe.json          # 原句 vs 候选
node scripts/r7-probe.mjs --full --out /tmp/r7-full.json --delay 4000
node --test test/unit-r7-quality.test.mjs
node --test test/*.test.mjs
```

---
实现：`r7-quality` 子代理（sensenova-6.9-flash）+ lead 收尾修复/测试；测试与探针均在离线或 live 窗口内自测后提交。
