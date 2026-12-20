# R4 搜索质量评测集与基线（quality-eval-r4）

本文档定义 R4 的搜索质量度量：一套**带标签的 47 条查询**、一个**可对任意模块路径 live 运行**的评测脚本、纯函数的评分/聚合逻辑及其离线单测，以及在 `004b652` 代码上的一次实测基线。

目标是给“让搜索质量尽可能接近主流引擎”提供**可复现、可对比**的数字：任何人换一个 `index.js`，用同一条命令就能得到和下面表格同一口径的结果。

> 本次评测**未修改 `index.js`**。所有产出都在 `test/`、`scripts/`、`docs/` 下。

> **口径更新（R7）**：本文的旧口径把 gold 域名命中/泛词也算 on-topic；R7 起改为 on-topic 必须命中具体主题词并拆分
> `goldHostHitAt3`/`goldHitAt3Topic`，同一份 R4 代码在新口径下的基线为 89.36%（旧口径 92.34%）。
> 新口径定义、R7 定向集与同窗口 A/B 见 [docs/r7-eval.md](r7-eval.md)；本文旧数字保留为历史记录，不与新口径直接比较。

---

## 1. 交付物

| 路径 | 内容 |
| --- | --- |
| `test/fixtures/quality-queries-r4.mjs` | 47 条带标签查询，12 个分类，`CATEGORY_ORDER` / `CATEGORY_LABELS` / `FILLER_TERMS` / `categoryCounts()` |
| `scripts/quality-eval-r4.mjs` | live 评测 harness；评分与聚合为纯函数导出，可被单测直接 import |
| `test/unit-r4-eval.test.mjs` | 34 条离线 deterministic 测试（fixture 契约 + 评分函数合成样例） |
| `docs/r4-eval-baseline.json` | 基线实测原始数据（每查询的 top5、host、on-topic 标记、引擎、耗时、状态行） |
| `docs/r4-eval-baseline.log` | 同一 run 的控制台输出（逐条进度 + 分类表 + 最差 10 条） |

---

## 2. 查询集设计

### 2.1 标签来源与防过拟合

标签是**根据查询本身**写的，不是从某次引擎输出里抄的：

- `topicTerms`：该查询的主题锚词（中英文同义词都列），用于粗粒度 on-topic 判定。刻意**排除泛词**（`教程`/`新闻`/`区别`/`how`/`tutorial` 等，见 `FILLER_TERMS`）——泛词几乎任何结果都含，会让 on-topic 恒为真。
- `goldHosts`：该查询**应当**出现的站点（可注册域名后缀），写作 `host === g || host.endsWith('.' + g)`。例如 `zhihu.com` 同时匹配 `zhuanlan.zhihu.com` 和 `www.zhihu.com`。
- `forbidHosts`：**绝不能进 top3** 的站点。用于捕捉“主题词被娱乐/词典意图劫持”，例如 `天气之子 电影` 的 `forbidHosts` 是 `weather.com.cn`/`tianqi.com`——出现天气预报页就是硬失败。
- `goldHosts` 与 `forbidHosts` 在**后缀层面**不相交（单测强制，`hostMatches(gold, forbid)` 双向检查）。

### 2.2 分类与数量（共 47 条，每类 ≥3）

| 分类 | 条数 | 覆盖点 |
| --- | --- | --- |
| `zh-general` 中文通用 | 4 | 单词/双词中文实体 |
| `zh-longtail` 中文长尾 | 3 | 三四个约束词、实体型查询 |
| `mixed-howto` 混合中英 how-to | 3 | 中文句式 + Latin 锚点（Python/Node.js/Git） |
| `en` 英文正常 | 3 | 常规英文技术查询 |
| `en-fragile` 英文易退化 | 5 | 多词技术查询，历史上易退化成单词/首页（含 `react useEffect cleanup`、`typescript async return type`、`GLM-5 model`） |
| `weather-true` 天气真意图 | 4 | 应触发天气改写、拿到预报页 |
| `weather-false` 天气相关非天气 | 4 | `天气之子`/`台风 战机`/`空气质量 标准`/`温度传感器 原理` |
| `operator-site` site: 站内 | 3 | `site:zhihu.com`、`site:csdn.net`、`site:github.com` |
| `freshness` 时效/年份 | 4 | `2026 最新 AI 模型`、`今天 新闻`、`Node.js 24 release notes`、`2026年 高考 分数线` |
| `navigational` 导航 | 5 | 官网/下载（Python、VS Code、Chrome、Node.js、Docker Desktop） |
| `definition` 定义 | 4 | `什么是机器学习` 等 |
| `comparison` 对比 | 5 | `决策树 随机森林 区别`、`Python 和 Java 区别` 等 |

分类级不变量由单测强制：`site:` 查询的 `goldHosts` 必须落在该 `site:` 上；`weather-false` 必须有 `forbidHosts`；`freshness` 必须含年份或时效词；`navigational` 必须含导航词。

### 2.3 与 R2/R3 评测集的关系

- R2 的 31 条 live 查询（`worktrees/r2-quality-eval/test/fixtures/quality-queries.mjs`）与本集**不照搬、不比较旧分数**。本集只借用其中少量查询主题，并统一重写了标签口径（`topicTerms` 而不是正则 gold），使其可用于任意模块的 A/B。
- R2 的 16 条离线 ranking 集（`test/fixtures/ranking-r2/`）是 **NDCG 离线**评测，与本集**口径不同**（那个是确定性候选列表上的排序质量，本集是 live 端到端召回+排序）。两者互补，**数字不可互相比较**。

---

## 3. 指标定义

设某查询返回结果列表 `S`（按引擎顺序），`S5 = S[:5]`，`S3 = S[:3]`。

| 指标 | 定义 | 方向 |
| --- | --- | --- |
| `onTopicAt5` | `S5` 中 on-topic 的比例（0–1）。空结果记 0 | 越高越好 |
| `onTopicResultsShare` | 聚合级：所有查询 `onTopicCount5` 之和 / 所有查询返回结果数（封顶 5）之和 | 越高越好 |
| `goldHitAt3` | `S3` 中是否至少出现一个 `goldHosts` | True 越好 |
| `forbidHits` | `S3` 中 `forbidHosts` 命中数（每条查询最多 3） | 越低越好 |
| `lowValueAt3` | `S3` 中低质域名数，域名表与 `index.js` 的 `LOW_VALUE_HOSTS` **同一份**（百科/知道/词典/维基），表示“可保留但应降权” | 越低越好 |
| `uniqueHosts` | 整条结果列表中不同 hostname 数 | 越高越好（多样性） |
| `duplicateRate` | 重复率：同一 canonical URL（忽略 scheme/www/尾斜杠/tracking 参数）或同 site+title，除以列表长度 | 越低越好 |
| `snippetCoverage` | 有摘要且摘要不等于标题的比例 | 越高越好 |
| `topicCoverage` | 该查询 `topicTerms` 中，在 `S5` 里**至少出现一次**的比例（召回视角） | 越高越好 |
| `latencyMs` | 该查询端到端耗时 | — |
| `failureScore` | 复合“差查询”排序分（仅用于排名，不作 headline）：`0.40*(1-onTopicAt5) + 0.30*(top3 中 off-topic 比例) + 0.20*(top3 低质域名比例) + 0.10*duplicateRate + 0.10*(无 goldHit ? 1 : 0)`；空结果或报错直接 = 1 | 越低越好 |
| `fallbackRate` | 引擎从 360 切到 Bing（或反之）的比例，读插件状态行 `已切换到备选引擎` | 越低越好 |

**on-topic 判定**（`isOnTopic`）：结果 host 命中任一 `goldHosts`，**或** title+snippet+url（URL 先 percent-decode）小写后包含任一 `topicTerm`。

---

## 4. 基线实测（`004b652`）

| 项 | 值 |
| --- | --- |
| 代码 | `004b652d556b5df69ed119bf94bae786f9ecc35e`（分支 `r4/eval-suite`，与 main 一致，未改 `index.js`） |
| 开始 | `2026-12-20T03:35:44Z`（本地时间同为 UTC） |
| 结束 | `2026-12-20T03:39:06Z`，耗时 **202 s** |
| 查询数 | **47**（全部） |
| 间隔 | `--delay 4000`（4 s） |
| Node | v24.22.3 |
| 缓存 | 每次 run 独立 `WEB_SEARCH_CACHE_DB`，**全部冷启动** |
| 错误 | **0** |

复现命令：

```bash
cd worktrees/r4-eval-suite
node scripts/quality-eval-r4.mjs --delay 4000 --out docs/r4-eval-baseline.json
```

### 4.1.1 总体

| 指标 | 值 |
| --- | --- |
| on-topic@5 | **92.34%** |
| on-topic 结果占比 | 91.04% |
| goldHit@3 | **70.21%** |
| forbid 命中（总数） | 1 |
| 低质域名 top3（总数） | 4 |
| unique hosts（均） | 4.94 |
| 重复率（均） | 0.00% |
| snippet 覆盖率 | 100% |
| topic 覆盖率 | 58.84% |
| 耗时 均值 / 中位 | 369 ms / **321 ms** |
| 引擎分布 | Bing 47 / 360 0 |
| **360→Bing 回退率** | **80.85%（38/47）** |

### 4.1.2 分类

| 分类 | n | on-topic@5 | goldHit@3 | 回退率 | 中位耗时 |
| --- | --- | --- | --- | --- | --- |
| zh-general | 4 | 80.0% | 75.0% | 100% | 347 ms |
| zh-longtail | 3 | 73.3% | 100% | 100% | 333 ms |
| mixed-howto | 3 | 73.3% | 100% | 100% | 309 ms |
| en | 3 | 100% | 66.7% | 0% | 309 ms |
| en-fragile | 5 | 84.0% | 80.0% | 20% | 315 ms |
| weather-true | 4 | 95.0% | 100% | 100% | 327 ms |
| weather-false | 4 | 100% | **25.0%** | 100% | 338 ms |
| operator-site | 3 | 100% | **33.3%** | 67% | 331 ms |
| freshness | 4 | 100% | 75.0% | 75% | 312 ms |
| navigational | 5 | 100% | 80.0% | 100% | 302 ms |
| definition | 4 | 95.0% | 75.0% | 100% | 288 ms |
| comparison | 5 | 100% | **40.0%** | 100% | 322 ms |

### 4.1.3 最差查询（failureScore 降序）

| failureScore | 查询 | on-topic@5 | gold@3 | 现象 |
| --- | --- | --- | --- | --- |
| 0.720 | `python asyncio timeout` | 20% | ✗ | 返回 `python.org` 下载页、PyCharm、菜鸟 Python 教程——**整个查询退化成单词 `python`** |
| 0.587 | `分布式一致性算法` | 20% | ✓ | 只有知乎一条含“分布式”，其余是泛“分布式系统”科普，**丢失了“一致性”这一关键约束** |
| 0.587 | `分布式一致性算法 Raft 论文` | 20% | ✓ | 同上，**Raft/论文 两个锚点都没生效** |
| 0.520 | `如何用 Python 实现决策树` | 20% | ✓ | top1 是**国语辞典“如何”词条**、top2 是**《如何》歌词**、top3 是搜狐赚钱文——**中文虚词“如何”被当成了主题词** |
| 0.180 | `什么是 大模型` | 80% | ✓ | top3 混入 `zidianwang.cn`（字典） |
| 0.180 | `杭州 空气质量` | 80% | ✓ | top3 混入 `hzqx.cn`（非 gold） |
| 0.133 | `北京 故宫 门票 预约` | 100% | ✓ | **只返回 3 条**，且两条重复是 `baike.baidu.com` |
| 0.100 | `2026 最新 AI 模型` | 100% | ✗ | 返回榜单/中转站聚合页（`benchleader`/`datalearner`/`hvoyai`），无一手来源 |
| 0.100 | `site:github.com tokio spawn` | 100% | ✗ | **只返回 1 条**，且是 `blog.csdn.net`——**`site:` 约束被违反** |
| 0.100 | `Python 和 Java 区别` | 100% | ✗ | **只返回 2 条**：JetBrains PyCharm 页 + Python 教程，**Java 侧完全缺失** |

---

## 5. 环境异常（如实记录）

1. **360 全程不可用。** 评测前（`03:35:40Z`）直接探测 `https://m.so.com/s?q=…`：`302` 跳转到 `http://qcaptcha.so.com/?ret=…`，即**人机验证拦截**；`www.so.com` 同样 302 到 `m.so.com`。因此本次 47 条查询中 **38 条（80.85%）** 走了插件自身的 360→Bing 回退，**9 条**为英文查询直接走 Bing（不经过 360）。**本次基线不代表 360 可用时的质量**，只代表“360 被限流时插件的降级表现”。
2. **未反复重试。** 按任务要求，遇限流不做循环重试；harness 仅在**查询报错**时 60 s 后重试一次并记录到 JSON 的 `retries` 字段（本次 0 次触发）。`--self-test` 与 smoke 运行时可用 `R4_EVAL_NO_RETRY=1` 关闭。
3. **与另一子代理共享出口 IP**：360 窗口被 r4-quality 占用，因此本基线**刻意不做 360 调度优化后的对比**，那是 r4-quality 的产出，对比时用同一 harness 跑其分支即可。
4. **天气类查询结果数偏少**（3–6 条）：属于引擎召回，不是 harness 截断。
5. DDG/Mojeek/Brave/Startpage 当前不可用（非本插件支持引擎，仅记录）。

---

## 6. 对质量工作的可操作洞察

按“改了能让数字动多少”排序。每条都对应 §4.1.3 的一条实测失败。

1. **中文虚词进入主题词集合是当前最大的 on-topic 污染源（`mixed-howto` 73.3%）。**
   `如何用 Python 实现决策树` 的 top3 是辞典“如何”、歌词《如何》、搜狐赚钱文。
   现状：查询被按词拆开后 `如何` 成了独立搜索词。**建议**：`splitQueryTerms`/`topicTokens` 应把中文疑问/虚词（如何、怎么、怎样、什么、为什么、哪个、哪个好、是什么、多少、能否）列入 stop-word，**只在拆分后过滤，不影响原文发送**；这样 `如何` 不会单独去搜。可直接用本集的 `mixed-howto` 分类验证。

2. **`X 和 Y 区别` 类对比查询系统性丢失第二个锚点（`comparison` goldHit@3 = 40%，5 条中 3 条失败）。**
   `Python 和 Java 区别` 只回 2 条且全是 Python 侧；`REST 和 GraphQL 区别` 只回 1 条 `RESTful`。
   现状：连接词 `和` 很可能被当作可丢弃的分隔符，导致查询被降级成单锚点。**建议**：连接词（和/与/跟/对比/比较/vs/versus）**不计入主题词但也不得触发降级**；拆分时应保证两侧锚点**都**被检索，并做**双列表合并**（每侧 ≥3 条再融合）。用 `comparison` 分类验证，目标 goldHit@3 从 40% → ≥80%。

3. **单词退化的兜底路径需要“保留最长/最具体 token”策略（`en-fragile` 84% 但最差项极差）。**
   `python asyncio timeout` → 只有 Python 首页与 IDE 广告。插件自己已打出 `引擎未真正命中该查询的具体词，结果偏向该查询的通用词` 与 `引擎把该查询降级成单字` 两个标记（本次 6 条 `no-exact-hit`、9 条 `degraded-rebuild`）。
   **建议**：降级时不要退到第一个/最常见的 token，而应保留**最稀有**的 token（`asyncio` 而非 `python`），或对技术查询优先保留非通用库名。`en-fragile` 分类的 5 条正是为验证这一点而设。

4. **多约束中文长尾只剩单一约束（`zh-longtail` 73.3%，`zh-general` 80%）。**
   `分布式一致性算法` 只保留“分布式”，丢失“一致性”；`分布式一致性算法 Raft 论文` 丢失 `Raft` 与 `论文`。
   **建议**：多词查询走**逐词检索 + 合并**时（标记 `已按词分别搜索并合并`），应**按“包含锚点数”给结果加权**，而不是简单拼接。否则每条都只命中 1 个锚点的结果会稀释。用 `zh-general-raft` / `zh-longtail-raft-paper` 验证（当前均 20%）。

5. **`site:` 约束被违反且召回极低（`operator-site` goldHit@3 = 33.3%）。**
   `site:github.com tokio spawn` 只返回 **1 条 `blog.csdn.net`**——既违反 site 约束又丢结果。
   **已定位到具体代码**：`index.js:2659` 的 `filterOffTopicResults(sources, query)` 内做 site 校验（`sourceMatchesSiteConstraint`，`index.js:2667`），但该函数**第一行就 `if (sources.length <= 2) return sources`**（`index.js:2660`）——**结果数为 1 或 2 时整段过滤被短路**，违反 `site:` 的结果原样返回。这就是本次 1 条 `blog.csdn.net` 泄漏的直接原因，也解释了 `site:csdn.net Rust 所有权`（1 条）、`2026年 高考 分数线`（2 条）、`Python 和 Java 区别`（2 条）为何都只回 1–2 条。
   **建议**：把 `site:` 约束校验**提到 `length <= 2` 早退之前**（site 约束是硬约束，与“保留结果数”无关）；该早退只应服务于 on-topic 软过滤。另外 `site:` 结果不足时应继续翻页（`pn=2`）而不是提前返回。

6. **时效/榜单类查询缺一手来源（`freshness` goldHit 75%，`2026 最新 AI 模型` 失败）。**
   返回的全是第三方榜单/中转站（`benchleader`/`datalearner`/`hvoyai`），无 OpenAI/Anthropic 等一手来源。**建议**：对含年份/“最新”的查询做**来源多样性/权威性偏好**（在排序阶段轻微加权官方域名）。用 `fresh-2026-ai-models` 验证。

7. **低质域名仍在 top3（4 次）。** `百科`/`字典` 在定义类与通用类查询的 top3 出现。插件已有 `LOW_VALUE_HOST_FACTOR = 0.6` 降权，但定义类查询里百科其实是**合法**答案（本集 `definition` 的 goldHosts 包含 `baike.baidu.com`）。**结论**：不要把百科一刀切降权；应按查询意图（定义 vs 操作）区分。本集 `def-*` 与 `zh-general-*` 两组 gold 标签可用于验证这种按意图的区分。

8. **搜索本身很快（中位 321 ms），瓶颈不在延迟，在召回/排序。** 优化预算应给 query 改写与合并，而不是并发/超时。

---

## 7. 复现与使用

```bash
# 全量基线（约 3.5 分钟，47 条 × 4 s）
node scripts/quality-eval-r4.mjs --delay 4000 --out docs/r4-eval-baseline.json

# 只跑某一类（例如验证 comparison 改进）
node scripts/quality-eval-r4.mjs --category comparison

# 只跑前 5 条做 smoke（不用于基线）
node scripts/quality-eval-r4.mjs --limit 5 --out /tmp/smoke.json

# 对另一个模块（例如 r4-quality 的分支）跑同一集
node scripts/quality-eval-r4.mjs --module /abs/path/to/other/index.js --delay 5000 --out /tmp/other.json

# 离线自检评分函数（无网络）
node scripts/quality-eval-r4.mjs --self-test

# 离线单测
node --test test/unit-r4-eval.test.mjs
```

**A/B 对比方法**：两次 run 的 `fixture.hash` 必须相同（同一集、同一顺序），然后逐项对比 `summary.overall` 与 `summary.byCategory`。**不要**跨 fixture 版本比数字。

**参数**：`--module`（默认本仓 `index.js`）、`--out`、`--delay`（默认 4000，下限 1000）、`--limit`、`--category`（可重复/逗号分隔）、`--maxResults`（默认 8）、`--self-test`。
**退出码**：0 成功；1 有查询报错或无任何结果（JSON 仍会写出）；2 用法/导入错误。

---

## 8. 局限（务必在引用数字时一并说明）

1. **on-topic 是词面判定。** 只要 title/snippet/url 含任一 `topicTerms` 就算 on-topic。因此“标题写着决策树、正文却是广告”会被判为 on-topic（**假阳性**）；反之用了同义词但不在词表里的正确结果会被判 off-topic（**假阴性**）。本集 `topicTerms` 尽量覆盖同义表达，但仍不是人工相关性评级。
2. **goldHit@3 依赖 host 清单。** 清单是按“权威/官方来源”写的，会漏掉合法但未列入的长尾站；`navigational`/`site:` 分类下它偏严格是对的，`definition` 下则依赖是否把百科算 gold（本集算）。
3. **live 波动。** 结果依赖 Bing/360 当时的索引与出口 IP。**同一条命令不同时间可能差几个百分点**；本基线是单次 run，不是多次平均。做 A/B 时建议各跑 2–3 次取中位。
4. **360 限流使本次基线“只测到回退路径”。** 80.85% 的查询走 Bing，360 真正返回结果的只有 9 条英文查询以外的场景——**本次数字不能代表 360 可用时的质量**。
5. **小样本。** 47 条、每类 3–5 条，分类级数字的单条权重 = 20%–33%，**分类间 ±20% 以内不要当作显著差异**。看总体与 `worst` 列表更稳。
6. **未覆盖的维度**：结果**内容**质量（摘要是否准确、是否过期）、多轮/上下文查询、分页（`pn=2`）、非中文地区、图片/视频结果、以及 `fetch` 正文抽取质量（本 harness 只评 `search`）。
7. **`failureScore` 是启发式排序分**，权重是人为定的，只用于“找最差查询”，不要当 headline 指标引用。
8. **与 R2 离线 NDCG 不可比**（见 §2.3）。

---

## 9. 离线测试

`test/unit-r4-eval.test.mjs`（34 条，无网络、无插件导入）：

- **fixture 契约**：40–50 条；id/query 唯一；12 类齐全且每类 ≥3；字段类型；host 为小写裸域名；gold/forbid 后缀层面不相交；`topicTerms` 非空、小写、非纯泛词；`site:`/`weather-false`/`freshness`/`navigational` 分类不变量。
- **评分纯函数合成样例**：全相关（failureScore=0）/ 全 off-topic / 重复 URL 与同站同标题 / forbid 命中 / 低质域名 / snippet 覆盖 / gold hit 窗口（top3 vs top4）/ on-topic 词面与 percent-encoded URL / 大小写 / 引擎识别与回退标记。
- **聚合**：`mean`/`median`/`ratio` 空安全；`aggregate` 各比率与总数；空输入无 NaN；`summarize` 按 `CATEGORY_ORDER` 排序且未知分类仍上报；`worstQueries` 排序与截断；`formatReport` 渲染。

全量：`node --test test/*.test.mjs` → **340 tests, 320 pass, 0 fail, 20 todo**（todo 为既有，未新增）。
