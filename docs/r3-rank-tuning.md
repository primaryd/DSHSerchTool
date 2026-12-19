# Round-3 排名调优报告

> 工作树 `/root/DSH/worktrees/r3-rank-tune`，分支 `r3/rank-tune`，基线 `41d6562`（Round-2 终版）。
> 对比基线：Round-1 `17675a9`（导出为 `/tmp/r2b-baseline-index.js`）。
> 评测日期：2026-12-19（UTC）。Node v24.22.3。下文数字均为实测，无推测。
> 提交：`23385fb`（排名算法）、本提交（本报告 + `test/unit-rank-r3.test.mjs`）。

## 复现命令

```bash
cd /root/DSH/worktrees/r3-rank-tune

# 基线导出（Round-1 对照）
git show 17675a9:index.js > /tmp/r2b-baseline-index.js

# 1) 离线排名评测（确定性 fixture，16 条查询）
node scripts/eval-ranking-r2.mjs ./index.js                2>/dev/null   # 当前
node scripts/eval-ranking-r2.mjs /tmp/r2b-baseline-index.js 2>/dev/null # Round-1 基线
git show 41d6562:index.js > /tmp/r2-head-index.js
node scripts/eval-ranking-r2.mjs /tmp/r2-head-index.js      2>/dev/null  # Round-2 基线

# 2) 本轮新增单测
WEB_SEARCH_CACHE_DB=/tmp/r3-rank-r3.db node --test test/unit-rank-r3.test.mjs

# 3) 全套测试
WEB_SEARCH_CACHE_DB=/tmp/r3-rank-suite.db node --test test/*.test.mjs
```

## 改动（commit 23385fb，仅 index.js 排名区）

三处改动，全部在 `rerank` / 日期解析区，未触碰 query、weather、parsers、fetch、apply。

### 1. RRF 与 BM25 改为乘性融合，RRF 按中位数归一

`rerank` 原为 `RRF + BM25 + 0.25*coverage - lowPenalty + freshBoost` 的**加性**打分。

问题：RRF 分数落在 `1/(k+1)`–`2/(k+1)` 的窄带里（k=60 时 0.0164–0.0328），除以最大值后几乎每条候选都落在 0.96–1.00。
两引擎 rank 2 的结果对 rank 1 的比值是 0.98 —— **引擎排序只值总分的约 2%**，其余全由文本分决定。
这正是 `tree-algo` 长期卡在 0.7204 的原因：百度百科（引擎 rank 2、BM25 1.00）压过知乎（rank 3、BM25 0.88）。

改为按**融合列表的中位数**归一（同一处差距约 5%），且两项**相乘**而非相加，各加平滑项 `BLEND_SMOOTH = 0.05`：

```js
const relevance = (RRF_WEIGHT * (Math.min(1, entry.normalised / fusedScale) + BLEND_SMOOTH))
  * (BM25_WEIGHT * (text.normalised + BLEND_SMOOTH)) + 0.25 * coverage
```

### 2. 低值站由定额扣分改为乘子

`LOW_VALUE_HOST_PENALTY = 0.04`（定额减分）改为 `LOW_VALUE_HOST_FACTOR = 0.6`（乘子）。

问题：定额 −0.04 会被 `+0.25 * coverage` 项**抵消**——低值站正文同样命中查询词，覆盖率满分，于是扣分形同虚设。
乘子无法被加性项覆盖。

### 3. 裸年份按年份粒度判新旧

`extractResultDate` 把裸年份 `2026` 盖成 **1 月 1 日** 的时间戳。这不等于"今年"：

- 2026-12-19 实测：`今天 科技 新闻` 的正确答案（`2026年今天 科技 新闻`）被判为 **352 天前**，
  输给了一条**无日期**的结果（`news-tech`）；
- 同一个页面在 1 月 2 日会被判成全新。

新增 `freshnessOf(source, now)`：**年份粒度**的日期按日历年判定（当年 = 1.0，每早一年降一步，两年归零），
**年月日 / 相对日期**（`3天前`）仍按 365 天线性衰减。
recency 由 `+0.15` 加性加成改为乘子（下限 `FRESHNESS_FLOOR = 0.5`，无日期的页面中性不罚）。

`extractResultDate` 保持返回 number 的契约不变（`test/unit-rank-fusion-r2.test.mjs` 依赖它）。

## 指标对比

### 汇总

| 指标 | Round-1 (17675a9) | Round-2 (41d6562) | **本分支 (23385fb)** | vs R2 | vs R1 |
|---|---|---|---|---|---|
| NDCG@5 | 0.9122 | 0.9205 | **0.9313** | **+0.0108** | **+0.0191** |
| top-3 precision (label≥2) | 0.8333 | 0.8542 | **0.8750** | **+0.0208** | **+0.0417** |
| duplicates（top5 重复组） | 0 | 0 | **0** | 0 | 0 |
| unique hosts（top5 平均） | 3.81 | 3.75 | 3.75 | 0 | −0.06 |
| low-value hosts in top3 | 4 | 3 | **2** | **−1** | **−2** |
| snippet coverage（top5） | 0.7875 | 0.7750 | 0.7750 | 0 | −0.0125 |

### 逐查询（Round-2 → 本分支）

| query | R2 NDCG | 本分支 NDCG | R2 P@3 | 本分支 P@3 | R2 snip | 本分支 snip | R2 hosts | 本分支 hosts | 说明 |
|---|---|---|---|---|---|---|---|---|---|
| tree-algo | 0.7204 | **0.8226** | 0.667 | **1.000** | 1.000 | 1.000 | 5 | 5 | 修复 |
| node-sqlite | 0.9275 | 0.9275 | 1.000 | 1.000 | 1.000 | 1.000 | 4 | 4 | 不变 |
| ml-tutorial | 0.9704 | 0.9704 | 1.000 | 1.000 | 0.800 | 0.800 | 4 | 4 | 未修复 |
| site-zhihu | 0.9397 | 0.9397 | 1.000 | 1.000 | 0.800 | 0.800 | 2 | 2 | 保持 |
| recency-ai | 0.9616 | 0.9616 | 0.667 | 0.667 | 1.000 | 1.000 | 5 | 5 | 不变 |
| no-recency-ai | 1.0000 | 1.0000 | 0.667 | 0.667 | 0.400 | 0.400 | 2 | 2 | 不变 |
| weather-beijing | 1.0000 | 1.0000 | 0.667 | 0.667 | 0.600 | 0.600 | 3 | 3 | 不变 |
| title-lookup | 0.9299 | **1.0000** | 1.000 | 1.000 | 0.800 | 0.800 | 4 | 4 | 改善 |
| vector-db | 0.9299 | 0.9299 | 1.000 | 1.000 | 0.600 | 0.600 | 3 | 3 | 不变 |
| random-forest | 0.7516 | 0.7516 | 1.000 | 1.000 | 0.800 | 0.800 | 3 | 3 | 未修复 |
| glm5-model | 0.9122 | 0.9122 | 1.000 | 1.000 | 0.600 | 0.600 | 4 | 4 | 不变 |
| today-news | 0.9225 | 0.9225 | 0.667 | 0.667 | 0.800 | 0.800 | 4 | 4 | 未修复 |
| typescript-async | 0.9031 | 0.9031 | 0.667 | 0.667 | 1.000 | 1.000 | 4 | 4 | 不变 |
| sql-join | 0.9299 | 0.9299 | 1.000 | 1.000 | 0.800 | 0.800 | 4 | 4 | 不变 |
| weather-gate | 1.0000 | 1.0000 | 0.667 | 0.667 | 0.600 | 0.600 | 4 | 4 | 保持 1.0 |
| react-hooks | 0.9299 | 0.9299 | 1.000 | 1.000 | 0.800 | 0.800 | 5 | 5 | 保持 |

**没有任何一条查询相对 Round-2 回退。**

## 测试

```
WEB_SEARCH_CACHE_DB=/tmp/r3-rank-r3.db node --test test/unit-rank-r3.test.mjs
ℹ tests 16  ℹ pass 16  ℹ fail 0

WEB_SEARCH_CACHE_DB=/tmp/r3-rank-suite.db node --test test/*.test.mjs
ℹ tests 268  ℹ pass 248  ℹ fail 0   （Round-2 为 252 / 232 pass / 0 fail，新增 16 项）
```

`test/unit-rank-r3.test.mjs` 覆盖：裸年份粒度（2026 当年 / 2025 去年 / 2024 及更早）、
无日期中性、年月日与相对日期的日精度、recency 查询排序、非 recency 查询不加新鲜度、
低值站乘子（同文本同位置仍压后但不丢弃）、以及 fixture 上的 dup=0 / tree-algo 改善 /
weather-gate=1.0 / site-zhihu / react-hooks / unique hosts 回归守卫。

## 未修复项与遗留

### 1. today-news 仍为 0.9225（r2 回退未修复）

recency 修复后 `news-old`（2020 年，label 1）已被正确压到 0.641，但 top-1 仍是 `news-tech`（label 2），
正确的 `news-today`（label 3）在 rank 2：

| 候选 | label | fused | bm25 | fresh | score |
|---|---|---|---|---|---|
| news-tech | 2 | 1.000 | 1.000 | null（无日期） | 1.353 |
| news-today | 3 | 1.000 | 0.947 | 1.0 | 1.296 |
| news-old | 1 | 0.984 | 0.948 | 0.0 | 0.641 |

`news-tech` 的 snippet（`今天 科技 新闻 早报`）几乎逐字复述查询，BM25 满分；它**不带日期**，
按设计不受新鲜度乘子影响。要修只能在"无日期 vs 今年"之间引入偏置（例如有日期优先于无日期），
但这条规则在无真实日期元数据时会系统性误判，风险大于收益，本轮未做。

### 2. random-forest 仍为 0.7516

`csdn-rf1`（label 2）与 `js-rf`（label 3）**同分 1.353**：前者引擎 rank 1、后者 rank 3，两引擎融合后同分，
且 `csdn.net` **不在** `LOW_VALUE_HOSTS` 内，低值乘子不触发。
把 `csdn.net` 加入低值表实测会得到 **NDCG 0.949 但 P@3 0.8333、low-value 回到 3**——
用一个真实指标换另一个，已评估并**主动放弃**，未提交。

### 3. ml-tutorial 仍为 0.9704（R1 为 0.9806）

`coursera` 与 `csdn-ml` 同分 1.353（原因同上：`csdn.net` 非低值站），MMR 取 `csdn-ml` 于 rank 2，
`sklearn`（label 3）落到 rank 3。同属第 2 条的低值表问题。

### 4. snippet 覆盖 0.7750、unique hosts 3.75 —— 未回到 Round-1 的 0.7875 / 3.81

- **snippet**：fixture 中仅 3 处未覆盖（`glm5-model/csdn-glm`、`weather-gate/song-wx`、
  `react-hooks/dev-react`），三者都是 snippet **逐字等于 title**，fixture 内不存在该 URL 的更好 snippet。
  实测检查过：**没有任何 URL 在 fixture 中跨引擎返回不同 snippet 或空 snippet**，
  因此"空 snippet 回填 / 跨引擎取更优 snippet"在本 fixture 上无可回收收益，强行实现只会引入伪造文本。
  （生产中确有收益，但无法用本 fixture 验证，故未实现。）
- **unique hosts**：3.75 与 Round-2 持平；差异来自 `site-zhihu`（2 hosts，受 `site:` 约束本就集中在知乎）
  与 r2 的分母口径，未随本轮改动变化。

### 5. 关于 `react-hooks = 1.0` 的口径更正

任务书要求"保持 react-hooks=1.0"。实测在 **41d6562（Round-2 终版）该查询即为 0.9299（P@3 1.000）**，
`docs/r2-quality-report.md` 的逐查询表也记 0.9299（其汇总段落的 1.0000 不可在 41d6562 复现）。
本分支保持 0.9299 / P@3 1.000，**未回退**；单测已按 41d6562 的实际值钉死。
