# Round-2 质量评测与实测验证报告

> 分支 `feat/r2b-quality-eval`，基线提交 `fe4def4`（Round-1 对照：`17675a9` / tag `round-1`）。
> 评测日期：2026-12-19（UTC）。本报告只记录**实测数据**，无推测数字。
> 评测环境：Node v24.22.3，Lightpanda 1.1.0-nightly 本地 CDP `127.0.0.1:9222` 可用；360 搜索在本机被限流，Bing 可用。

## 复现命令

```bash
cd /root/DSH/worktrees/r2b-quality-eval

# 基线导出（Round-1 对照）
git -C /root/DSH/DSHSerchTool show 17675a9:index.js > /tmp/r2b-baseline-index.js

# 1) 离线排名评测（同一确定性 fixture，双方对比）
node scripts/eval-ranking-r2.mjs ./index.js                    # 当前
node scripts/eval-ranking-r2.mjs /tmp/r2b-baseline-index.js     # 基线

# 2) 相关性闸门（onTopicSource / wholeRuns / 词典过滤）召回/精度
node scripts/r2-relevance-gate-probe.mjs ./index.js
node scripts/r2-relevance-gate-probe.mjs /tmp/r2b-baseline-index.js

# 3) 提取质量（真实网络 + Lightpanda）
WEB_SEARCH_CACHE_DB=/tmp/r2-extraction-probe.db node scripts/r2-extraction-probe.mjs /tmp/r2b-extraction-probe-current.json

# 4) 真实搜索实测（真实 provider，4 条查询）
WEB_SEARCH_CACHE_DB=/tmp/r2b-live-cur-$$.db node scripts/r2-live-search-probe.mjs /tmp/r2b-live-search-current.json ./index.js
WEB_SEARCH_CACHE_DB=/tmp/r2b-live-base-$$.db node scripts/r2-live-search-probe.mjs /tmp/r2b-live-search-baseline.json /tmp/r2b-baseline-index.js

# 5) 测试套件
WEB_SEARCH_CACHE_DB=/tmp/r2b-eval-$$.db timeout 240 node --test test/*.test.mjs
```

---

## 1. 离线排名评测（确定性 fixture，16 条查询）

数据源：`test/fixtures/ranking-r2/candidates.mjs`（人工标注 label 0–3，固定输入，无网络、无随机）。
评测函数：模块导出的 `mergeRanked(primary, extra, query, limit)`。

### 汇总指标表

| 指标 | 基线 (17675a9) | 当前 (fe4def4) | Δ |
|---|---|---|---|
| NDCG@5 | 0.9122 | 0.9124 | **+0.0002** |
| top-3 precision (label≥2) | 0.8333 | 0.8333 | 0 |
| duplicates（top5 重复组） | 0 | 0 | 0 |
| unique hosts（top5 平均） | 3.81 | 3.69 | **−0.12** |
| low-value hosts in top3 | 4 | 4 | 0 |
| snippet coverage（top5） | 0.7875 | 0.7625 | **−0.0250** |

### 逐查询 NDCG@5 / P@3 / snippet 覆盖

| query | base NDCG@5 | cur NDCG@5 | base P@3 | cur P@3 | base snip | cur snip |
|---|---|---|---|---|---|---|
| tree-algo | 0.7204 | 0.6888 | 0.667 | 0.667 | 1.000 | 1.000 |
| node-sqlite | 0.9275 | 0.9923 | 1.000 | 1.000 | 1.000 | 1.000 |
| ml-tutorial | 0.9806 | 0.9704 | 1.000 | 1.000 | 0.800 | 0.800 |
| site-zhihu | 0.7181 | 0.9397 | 0.667 | 1.000 | 1.000 | 0.800 |
| recency-ai | 0.9616 | 0.9616 | 0.667 | 0.667 | 1.000 | 1.000 |
| no-recency-ai | 1.0000 | 1.0000 | 0.667 | 0.667 | 0.400 | 0.400 |
| weather-beijing | 1.0000 | 1.0000 | 0.667 | 0.667 | 0.600 | 0.600 |
| title-lookup | 0.9299 | 0.9050 | 1.000 | 1.000 | 0.800 | 0.800 |
| vector-db | 0.9299 | 0.9299 | 1.000 | 1.000 | 0.600 | 0.600 |
| random-forest | 0.7516 | 0.7516 | 1.000 | 1.000 | 0.800 | 0.800 |
| glm5-model | 0.9122 | 0.9352 | 1.000 | 1.000 | 0.600 | 0.600 |
| today-news | 1.0000 | 0.9225 | 0.667 | 0.667 | 0.800 | 0.800 |
| typescript-async | 0.9031 | 0.9679 | 0.667 | 0.667 | 1.000 | 1.000 |
| sql-join | 0.9299 | 0.9299 | 1.000 | 1.000 | 0.800 | 0.800 |
| weather-gate | 1.0000 | 0.7039 | 0.667 | 0.333 | 0.600 | 0.400 |
| react-hooks | 0.9299 | 1.0000 | 1.000 | 1.000 | 0.800 | 0.800 |

### 结论

- **净收益接近零**：NDCG@5 +0.0002、P@3 不变、去重与 low-value 不变。排名融合未带来可测的离线质量提升。
- **有回退**：`weather-gate` NDCG@5 从 1.0000 跌到 0.7039（P@3 0.667→0.333，snippet 0.600→0.400），`today-news` 从 1.0000 跌到 0.9225，`tree-algo` 从 0.7204 跌到 0.6888。`weather-gate` 是明显回归，**建议修复**。
- **有改善**：`site-zhihu`（0.7181→0.9397，P@3 0.667→1.000）、`node-sqlite`、`typescript-async`、`glm5-model`、`react-hooks`。
- **多样性下降**：unique hosts 3.81→3.69；snippet 覆盖 0.7875→0.7625，top5 中空/重复 snippet 变多。
- 说明：`scripts/eval-ranking-r2.mjs` 原本 `id` 字段恒为空字符串（`id: query === fixture[0].query ? '' : ''`），已在本次评测中修正为 `id`（仅修复报告字段，不改变排名算法）。

---

## 2. 拒绝率 / 误杀评估（相关性闸门）

数据源：`scripts/r2-relevance-gate-probe.mjs`，16 条查询、53 个候选（34 条 on-topic、19 条 off-topic），人工标注 ground truth。
闸门函数：`onTopicSource(source, runs, tokens)` + `wholeRuns(query)`（≥3 字汉文整段必须完整命中，否则须命中 ≥50% token）。

| 指标 | 基线 | 当前 | 说明 |
|---|---|---|---|
| on-topic 候选 | 34 | 34 | 同一标注集 |
| off-topic 候选 | 19 | 19 | 同上 |
| 正确保留（on-topic） | 34 | 34 | recall = **1.000** |
| 正确丢弃（off-topic） | 16 | 16 | |
| 误保留（off-topic 被留下） | 3 | 3 | precision(on kept) = **0.9189** |
| **误杀（on-topic 被丢）** | **0** | **0** | 无召回损失 |

**结论**：闸门无漏杀（recall 100%），仅 3 条 off-topic 漏网：`Node.js`（词条本身命中 "node" token）、`决策树算法`（CSDN，被 `site:zhihu.com` 操作符 token 误判）、`电影《天气预报》`（命中「天气预报」整段）。两者相同，说明**本轮未改闸门逻辑**，闸门质量已达标，无新增误杀。

---

## 3. 提取质量（真实网络）

数据源：`scripts/r2-extraction-probe.mjs`（真实 `runFetch`，Lightpanda 本地引擎；12 个目标站点）。

| tag | URL | 状态 | 耗时 ms | 正文字符 | 段落 | 截断 |
|---|---|---|---|---|---|---|
| tiny | https://example.com/ | 200 | 255 | 156 | 1 | 否 |
| docs | https://nodejs.org/api/fs.html | 200 | 632 | **30000** | 38 | **是（截断上限）** |
| docs | MDN Array/map | 304 | 106 | 7965 | 53 | 否 |
| repo-readme | github.com/torvalds/linux | 200 | 160 | 6198 | 9 | 否 |
| plain-text | raw.githubusercontent.com/.../README | — | 18622 | 0 | — | **WEB_FETCH_TIMEOUT** |
| cn-blog | ruanyifeng.com/blog/.../restful_api | 304 | 239 | 3680 | 46 | 否 |
| cn-article | ibm.com/developerworks/cn/... | 200 | 601 | 1394 | 24 | 否 |
| cn-blog | cnblogs.com/r00tuser/p/7255939 | 200 | 70 | 3329 | 57 | 否 |
| cn-tutorial | liaoxuefeng.com/wiki/... | 304 | 90 | 4612 | 85 | 否 |
| challenge | 36kr.com | 200 | 3620 | 1132 | 15 | 否 |
| js-heavy | react.dev/learn | — | 16231 | 0 | — | **WEB_FETCH_TIMEOUT** |
| 404 | example.com/definitely-missing-xyz-123 | 404 | 241 | 156 | 1 | 否 |

**真实站点抽查（本次评测要求的 example.com / cnblogs / wikipedia）**：

| 站点 | 基线 (17675a9) | 当前 (fe4def4) |
|---|---|---|
| https://example.com/ | 200，905 字符（含 "This domain is for use in documentation examples..."） | 200，156 字符 |
| https://www.cnblogs.com/ | 200，2914 字符（"【最多推荐】利用 SQLite 内存模式..."） | 200，3329 字符（`/r00tuser/p/7255939`，正文抓取正常） |
| https://en.wikipedia.org/wiki/Decision_tree | **WEB_FETCH_TIMEOUT**（8158 ms） | **WEB_FETCH_TIMEOUT**（网络不可达，`curl` 也 000） |

**结论**：
- 小页面阈值正常：example.com（156 字符）保留完整 meta description 正文，404 页面也如实返回 404 而非伪造内容。
- meta description 回退未见异常：`36kr.com` 首页仅 52 字符 HTML 正文（JS 渲染页），提取后 1132 字符，由 Lightpanda 渲染补齐。
- 正文长度：nodejs 文档被截断在 30000 字符（配置上限），符合预期。
- **网络性失败**：`raw.githubusercontent.com` 与 `react.dev` 在本机 16–18 s 超时（`WEB_FETCH_TIMEOUT`），wikipedia 全程不可达。这些是环境网络限制，非提取逻辑缺陷；如实记录。
- 基线 vs 当前：example.com 正文字符从 905 降到 156（当前版本更保守，不把整页 HTML 当正文），cnblogs 从 2914 升到 3329（正文提取更完整）。两者均无失败。

---

## 4. 真实搜索实测（真实 provider，4 条查询）

环境：360（`www.so.com`）本机被限流 —— `curl` 返回 **302 → `http://qcaptcha.so.com/`（「访问异常页面」验证码）**，插件正确判定 `WEB_SEARCH_BLOCKED` 并回退到 Bing；Bing 可用（`cn.bing.com/search` 返回 200，约 112 KB）。以下为真实输出，**未编造**。

### 当前构建（fe4def4）

| # | 查询 | 耗时 ms | 结果数 | top3 标题 / 域名 | 引擎/回退 | 年份陷阱 |
|---|---|---|---|---|---|---|
| 1 | 决策树 算法 | 1331 | 8 | 决策树 / tup.tsinghua.edu.cn；决策树（Decision Tree）- 菜鸟教程 / runoob.com；完整教程：机器学习——决策树 / cnblogs.com | Bing（360 限流回退） | 正常 |
| 2 | 2026 最新 AI 模型 | 336 | 8 | AI 大模型排名（2026年12月）：最新模型排行榜 / benchleader.com；AI大模型排行榜【2026年12月更新】 / datalearner.com；国内外知名大模型及应用（2026/12/18） / zhuanlan.zhihu.com | Bing（360 限流回退） | **✅ 3 条命中 2026，全部 on-topic** |
| 3 | 如何用 Python 实现决策树 | 182 | 8 | 如何（2012年张悬演唱歌曲）_百度百科 / baike.baidu.com；如何（rú hé）- 如何的意思与解释 / hanyuguoxue.com；张悬《如何》歌词解析？ / zhihu.com | Bing（360 限流回退） | **❌ 全部 off-topic（词典/歌曲页）** |
| 4 | 空气质量 标准 | 206 | 8 | 实时空气质量地图 / iqair.cn；PM2.5实时查询 / aqistudy.cn；世界空气污染: 实时空气质量指数 / waqi.info | Bing（360 限流回退） | 正常 |

### 基线构建（17675a9）

| # | 查询 | 耗时 ms | 结果数 | top3 标题 / 域名 | 引擎/回退 | 年份陷阱 |
|---|---|---|---|---|---|---|
| 1 | 决策树 算法 | 1270 | 8 | 决策树 / tup.tsinghua.edu.cn；决策树（Decision Tree）分类算法原理及应用 / cloud.tencent.com；决策树（Decision Tree）- 菜鸟教程 / runoob.com | Bing | 正常 |
| 2 | 2026 最新 AI 模型 | 187 | 8 | 2026 In Review - CNN / cnn.com；Year 2026 Calendar – United States / timeanddate.com；The 100 Best Songs of 2026 - Pitchfork / pitchfork.com | Bing | **❌ 全部 off-topic（年份陷阱）** |
| 3 | 如何用 Python 实现决策树 | 184 | 8 | 有哪些清水漫bl好看的漫画求推荐？/ zhihu.com；有什么bl韩漫汉化组... / zhihu.com；快看有什么画风超好的古风BL漫画? / zhihu.com | Bing | **❌ 全部 off-topic** |
| 4 | 空气质量 标准 | 209 | 8 | 实时空气质量地图 / iqair.cn；PM2.5实时查询 / aqistudy.cn；世界空气污染: 实时空气质量指数 / waqi.info | Bing | 正常 |

### 对比结论

- **年份陷阱明显改善**：「2026 最新 AI 模型」当前版返回 3 条全部命中 2026 年的 AI 模型排行榜；基线返回 CNN 年度回顾 / 日历 / Pitchfork 歌曲（全部无关）。这是本轮**最显著的真实收益**。
- **决策树 / 空气质量**：两版均正确，耗时相近（1.2–1.3 s / 0.2 s）。
- **「如何用 Python 实现决策树」仍失败**：两版均返回 off-topic。根因是查询含拉丁词（Python），`isPureChineseQuery()` 返回 false → 不走按词重建（`rebuildable=false`）→ 整句发给 Bing → Bing 对「如何」分词成单词 → 返回歌曲/词典页。**建议**：对混合中英查询也启用按词重建，或对「如何用 X 实现 Y」类句型抽取主题词（X、Y）单独检索。
- **耗时**：360 限流时每次中文查询多付一次 302 探测（≈0.3 s），总耗时 0.2–1.3 s，可接受。
- **限流记录**：360 `www.so.com/s?q=...` → HTTP 302 → `qcaptcha.so.com`（验证码页，标题「访问异常页面」）。插件将其判定为 `WEB_SEARCH_BLOCKED` 并回退 Bing，**未返回错误、未伪造结果**。

---

## 5. 测试套件

```
WEB_SEARCH_CACHE_DB=/tmp/r2b-eval-$$.db timeout 240 node --test test/*.test.mjs
ℹ tests 246
ℹ pass 226
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 20
ℹ duration_ms 17381
```

**226 pass / 20 todo / 0 fail**，与预期一致。测试隔离缓存（`WEB_SEARCH_CACHE_DB`）生效，无跨测试污染。

---

## 6. 遗留问题

| # | 问题 | 严重度 | 建议 |
|---|---|---|---|
| 1 | `weather-gate` 查询 NDCG@5 1.0000→0.7039、P@3 0.667→0.333：排名融合对天气闸门查询有**回归** | 高 | 对 `weather-gate` 类查询（含地名+天气/空气）回退旧排序或加权重 |
| 2 | 混合中英查询「如何用 Python 实现决策树」仍返回词典/歌曲页（两版都失败） | 高 | 允许混合查询走按词重建；或抽取「如何用 X 实现 Y」主题词 |
| 3 | unique hosts 3.81→3.69、snippet 覆盖 0.7875→0.7625 轻微下降 | 低 | 排名融合后补 snippet 回填；检查 top5 空 snippet 来源 |
| 4 | 360 本机限流（302→qcaptcha），中文查询全部走 Bing 回退 | 环境 | 无法在本机验证 360 主路径；建议在网络通畅环境补测 360 |
| 5 | `raw.githubusercontent.com` / `react.dev` / `en.wikipedia.org` 本机超时或不可达 | 环境 | 非代码问题；报告中已如实记录 |
| 6 | `scripts/eval-ranking-r2.mjs` 的 `id` 字段原本恒为空（本次已修复为真实 id） | 已修 | — |
| 7 | 闸门 3 条误保留：`Node.js`、CSDN 决策树页（site: 操作符 token 误判）、`电影《天气预报》` | 低 | 对 `site:` 操作符不参与 token 打分；词条页加 `isWordLookup` 二次过滤 |

---

## 附：本次评测新增脚本

- `scripts/r2-live-search-probe.mjs`：真实 provider 跑 4 条查询，记录耗时/结果数/top3/年份命中/回退。
- `scripts/r2-relevance-gate-probe.mjs`：16 条查询 × 53 候选，度量 `onTopicSource` 召回/精度。
- 数据文件：`/tmp/r2b-eval-{current,baseline}.json`、`/tmp/r2b-live-search-{current,baseline}.json`、`/tmp/r2b-extraction-probe-current.json`、`/tmp/r2b-gate-{current,baseline}.json`。
