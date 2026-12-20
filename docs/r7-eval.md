# Round 7 评测：新口径、R7 定向探针集与 A/B

> 数据窗口：2026-12-20 **09:15–09:23 UTC**（基线，main `70832e1`）；**09:43–09:5x UTC**（post，`r7-integration`）。
> 评测期间 360 全程被限流（R4/R6 约 81% 查询由 Bing 回退回答，R7 约 71%），实际回答引擎是 Bing；
> 前后 canary 均为 `normal`。原始逐条数据：`docs/r7-eval-baseline-{r4,r6,r7}.json`、`docs/r7-eval-post-{r4,r6,r7}.json`。
> 本轮**没有**改动 `index.js` 的 360 调度/解析，360 健康时的质量仍无法测量。

## 0. 摘要

- **先修尺子，再量效果**：R4/R6 的旧口径把「gold 域名命中」和「教程/如何/区别」这类泛词也算 on-topic，
  会把「域名对但内容跑题」算成好结果、把问句改写带来的收益放大。R7 起用新口径（on-topic 必须命中**具体**主题词，
  支持 `minTopicMatches` 多锚点；gold 拆成 `goldHostHitAt3` 与 `goldHitAt3Topic`；加 canary 窗口判定、
  低置信提示识别、噪声域名统计、延迟测量）。
- **新口径下同一份代码的基线**：R4 47 条 on-topic@5 **89.36%**（旧口径 92.34%，差的 2.98pp 是尺子变化，不是回退）；
  R6 31 条 **49.03%**（旧口径 58.71%，新口径更严）；R7 定向集 24 条 **0.00%**——这 24 条按设计全部是 base 上会失败的探针。
- **R7 实现后的收益（同窗口紧邻 A/B）**：
  - R7 定向集：on-topic@5 0 → **20.83%**（恢复 5/24：高铁安全带、Linux Docker、机器学习入门、mRNA 疫苗、机械键盘泛词）；
    `goldHitAt3Topic` 0 → 4.17%；噪声行 8 → 2；低置信提示 6 → 16 条。
  - R6 31 条：on-topic@5 49.03% → **65.6%**（+16.6pp）；goldHost 45.2% → 54.8%；goldTopic 35.5% → 48.4%；噪声 6 → 2。
  - R4 47 条：on-topic@5 89.36% → **91.49%**（+2.1pp，新口径）；goldTopic 61.7% → 63.8%；噪声 8 → 4；
    `mixed-howto-python-dt` 0% → 100%（唯一 on-topic 变化）。
- **诚实信号变多**：低置信提示从 R4 7→17 / R6 4→15 / R7 6→16；其中多数是原本「沉默返回垃圾」的查询现在明确告知用户
  （例如 3 条 off-topic 样本、「问句改写后仍不达标」的提示）。这不算质量提升，但减少了误导。
- **代价**：off-topic 裁剪/3 条样本让 `uniqueHosts` 下降（R4 5.17→4.15、R6 5.00→3.29、R7 5.83→2.75）；
  改写通过会被接受但主题词覆盖不足的边界仍存在（`r7-cn-douban-scraper`、`r7-cn-fastapi-websocket`）。
- **未解决**：360 限流下的真实质量；`site:` 硬约束；比较/多锚点模板；英文 2 内容词退化；Bing 窗口波动
  （R7 的 `r7-en-quantum-entanglement` 本次 92s 超时是单条网络/引擎抖动，canary 仍 normal）。
- **测试**：合并 `r7/quality` + `r7/eval` + 英文 word-lookup 修复后 **387 tests / 367 pass / 0 fail / 20 todo**。

## 1. 为什么要新口径和 R7 集

R6 报告（`docs/r6-quality-report.md`）测出 58.71%（旧口径），和 R4 的 92.34% 差距很大，但直接比较会得出错误结论：

1. **旧口径的 on-topic 有捷径**：只要 top5 命中了 `goldHosts` 之一，哪怕页面内容没提主题词，也算 on-topic；
   `topicTerms` 里的 `教程/如何/区别/最新/怎么/是什么/推荐/...` 也照算。R6 里 `how to center a div` 的词典页
   因命中 `center` 被判 on-topic，就是典型假阳性。
2. **旧口径看不到「诚实度」**：整条跑题时插件沉默返回垃圾，旧指标只惩罚 on-topic，不奖励明确警告；
   新口径单独记录 `lowConfidenceSignaled` 与 `noiseAt5`。
3. **没有窗口判定**：Bing 不同时间窗口差异极大（同一句 `什么是零拷贝` 可 100% 也可 0%）；
   旧指标没有 canary，无法区分「代码差了」和「引擎窗口差了」。
4. **R6 集是随机抽的 31 条**，没有为「R7 要验证的改写」设计定向探针——例如 base 上必然失败的问句、
   必然返回词典页的英文词条、必然被忽略的 `site:` 查询。

所以 R7 做三件事：**用新口径重测 R4/R6**、**新增 R7 24 条定向探针集**、**对改写与诚实信号做同窗口 A/B**。
R4/R5/R6 的旧数字仍然保留在各自文档里作为当时口径的记录，不与本文直接混用。

## 2. 评分口径（`quality-eval-r4.mjs` schemaVersion 2/3）

由 `r7-eval`（agnes）实现，`r7-quality` 的改写行为与它对齐；以下按代码定义复述。

| 指标 | 定义 |
| --- | --- |
| `onTopicAt5` | top5 中 on-topic 行的比例。一行 on-topic ⇔ 标题/摘要包含至少 `minTopicMatches` 个**有效主题词**；有效主题词 = `topicTerms` 去掉 filler（`教程/区别/如何/最新/推荐/...` 及英文 `how/tutorial/best/vs/...`）。gold 域名本身不再使一行 on-topic。 |
| `minTopicMatches` | 可选，默认 1；比较/多锚点查询设为 2（如 Redis 与 Memcached 都要出现）。 |
| `goldHostHitAt3Rate`（记录字段 `goldHitAt3`/`goldHostHitAt3`） | top3 中有任意一行落在 `goldHosts` 域名上，**不看内容**。保留旧字段名以便对照旧报告。 |
| `goldHitAt3TopicRate` | top3 中有一行同时命中 gold 域名**且** on-topic。 |
| `forbidHits` | top3 命中 `forbidHosts` 的次数（如天气/百科/词典不该出现的场景）。 |
| `noiseAt5` / `noiseAt5Total` | top5 中落在 `LOW_VALUE_HOSTS` 的行数/总数（`baike.baidu.com`、`zhidao.baidu.com`、`zdict.net`、`hanyuguoxue.com`、`dict.cn`、`dict.baidu.com`、`wikipedia.org`）。 |
| `lowConfidenceSignaled` / `lowConfidenceMarkers` | 状态行是否含诚实提示（`准确性存疑`、`结果仅供参考`、`可能未命中`、`未命中查询关键词`、`忽略了 site:` 等）。 |
| `uniqueHostsMean` / `topicCoverageMean` | 平均独立站点数 / 结果文本覆盖有效主题词的比例。 |
| `latencyMeanMs` / `latencyMedianMs` | 逐查询 wall time（本轮修了 `scoreQuery` 漏传 `latencyMs` 的 bug，之前全为 0）。 |
| `fallbackRate` / `errors` | 回退到备选引擎的比例 / 抛错查询数。 |
| canary | 跑正式集前先跑 3 条已知正常查询：`高铁为什么没有安全带`、`上海迪士尼门票`、`quantum entanglement`。任一 top5 全 off-topic 或出错/为空 → 窗口 `degraded`；全正常 → `normal`；记录在 JSON `canary`。R7 集包含已知困难查询，因此 canary 故意**不**用它们判断窗口。 |

其他：每次运行用独立临时 `WEB_SEARCH_CACHE_DB`（冷缓存）；查询间隔 4500ms；`maxResults=8`；
fixture hash、起止时间、逐条 top5/top3/标记/引擎/回退均写入 JSON。所有评分/聚合函数纯函数，可离线单测。

## 3. Fixtures

| 集 | 条数 | 分类 | 用途 |
| --- | --- | --- | --- |
| R4 | 47 | 12 类（zh-general、zh-longtail、mixed-howto、en、en-fragile、weather-true/false、operator-site、freshness、navigational、definition、comparison） | 长期主评测；沿用旧标签，新口径重算 |
| R6 | 31 | 8 类（q-explanation、howto-service、comparison、recency-data、life-services、site-constraint、english、mixed-code） | 新句式/领域泛化；R7 前基线 49.03% |
| R7 | 24 | 7 类：recoverable-cn 8、recoverable-en 3、unrecoverable-cn 3、unrecoverable-en 2、low-confidence 4、site-constraint 2、code 2 | 定向探针：base 上全部 on-topic@5=0；每条都带 live 证据/意图标签，用于验证改写、诚实提示与多锚点 |

R7 集要点：每条意图标签独立于历史引擎输出；`goldHosts`/`forbidHosts` 后缀不相交（单测强制）；
多锚点查询（如 `r7-cn-fastapi-websocket`、`r7-lc-redis-memcached`、`r7-cn-hsr-belt`、`r7-site-github-tokio`）
设了 `minTopicMatches: 2`；R7 在 base 上 `on-topic@5=0%` 是**设计目标**，因此 R7 的绝对值只用于「恢复了几条」，
不能当整体质量分数；整体质量看 R4/R6。

## 4. 基线（main `70832e1`，09:15–09:23 UTC，360 限流窗口，canary normal）

| 集 | n | on-topic@5 | goldHost@3 | goldTopic@3 | forbid | noise@5 | lowConf | uniqHosts | topicCov | 延迟 均/中位 | fallback |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| R4 | 47 | 89.36% | 70.21% | 61.70% | 1 | 8 | 7 | 5.17 | 64.3% | 412 / 327 ms | 80.85% |
| R6 | 31 | 49.03% | 45.16% | 35.48% | 0 | 6 | 4 | 5.00 | 36.7% | 333 / 311 ms | 80.65% |
| R7 | 24 | **0.00%** | 29.17% | 0.00% | 2 | 8 | 6 | 5.83 | 11.8% | 351 / 318 ms | 70.83% |

基线里的典型失败（R7 逐条）：`r7-cn-hsr-belt` top3 是搜狐/茶百科/古诗词字典；`r7-cn-docker-linux`、`r7-cn-fastapi-websocket`
top3 是词典/知乎/网易云音乐；`r7-cn-douban-scraper` 是茶百科/古诗词；`r7-cn-cristiano` 是 runoob/w3school（C 语言教程，
且命中 forbid）；`r7-cn-worldcup-2026`、`r7-cn-news-2026-12` 是日历站；英文 `center a div` 是理工大学 LMS/词典；
`mRNA vaccine` 是动漫/盗版站；`best mechanical keyboard` 是词典站。R7 的 7 条 goldHost 命中里有 5 条 goldTopic 为 0
（域名对、内容跑题），正是旧口径会误判为 on-topic 的情况。

## 5. A/B（09:43–09:5x UTC；post = `r7/quality` + `r7/eval` + 英文 word-lookup 低置信修复 `9c42aa7`）

### 5.1 总表

| 指标 | R4 基线 → post | R6 基线 → post | R7 基线 → post |
| --- | --- | --- | --- |
| on-topic@5 | 89.36% → **91.49%**（+2.1pp） | 49.03% → **65.6%**（+16.6pp） | 0.00% → **20.83%**（+20.8pp） |
| goldHost@3 | 70.21% → 70.21% | 45.16% → 54.8% | 29.17% → 29.17% |
| goldTopic@3 | 61.70% → 63.83% | 35.48% → 48.4% | 0.00% → 4.17% |
| forbid | 1 → 1 | 0 → 0 | 2 → 2 |
| noise@5 | 8 → 4 | 6 → 2 | 8 → 2 |
| lowConf | 7 → 17 | 4 → 15 | 6 → 16 |
| uniqueHosts | 5.17 → 4.15 | 5.00 → 3.29 | 5.83 → 2.75 |
| topicCov | 64.3% → 64.9% | 36.7% → 49.6% | 11.8% → 34.7% |
| 延迟 均/中位 | 412/327 → 390/320 ms | 333/311 → 395/321 ms | 351/318 → 3724/477 ms（含 1 条 92s 超时） |
| fallback | 80.85% → 80.85% | 80.65% → 80.65% | 70.83% → 70.83% |
| errors | 0 → 0 | 0 → 0 | 0 → 1（`r7-en-quantum-entanglement` 超时） |

### 5.2 R7 定向集（恢复 5/24，其余见「诚实提示」与「仍未解」）

恢复（on-topic@5 0→100%）：

| 查询 | base top3 | post top3 | 机制 |
| --- | --- | --- | --- |
| `为什么高铁没有安全带` | sohu / 茶百科 / 古诗词字典 | 知乎专栏 / 新华网 / 腾讯新闻 | 模板改写为 `高铁为什么没有安全带` |
| `如何在Linux上安装Docker` | 台词典 / 知乎 / 网易云音乐 | CSDN / 博客园 / 腾讯云 | `Linux Docker 安装` |
| `如何学习机器学习` | 台词典 / 知乎 / 搜狐 | runoob（机器学习） | `机器学习 入门` |
| `how does mRNA vaccine work` | 动漫/盗版站 | nature.com（1 条） | 英文模板 `mRNA vaccine` |
| `best mechanical keyboard` | 词典站 | mechanical-keyboard.com / mechanicalkeyboards.com / 百科 | 英文去首词 `mechanical keyboard` |

部分改善：`如何用 FastAPI 写一个 WebSocket 服务` 改写为 `FastAPI WebSocket 服务` 后 goldHost=Y、noise 2→0，
但 R7 要求 FastAPI+WebSocket 两个锚点，top3 只命中 FastAPI（on-topic@5 仍 0）；`用Python写一个爬虫抓取豆瓣电影`
改写为 `豆瓣电影 爬虫 Python` 后只剩 2 条 movie.douban.com，插件接受（任一主题词），R7 判 0（只命中「豆瓣电影」）。
这两条暴露了下一轮的 `minTopicMatches` 对齐问题（见 §6）。

诚实提示新增（base 沉默、post 标 low=Y）：`上海迪士尼门票`、`办理护照需要什么材料`、`C罗现在效力哪个俱乐部`、
`2026年世界杯举办城市`、`2026年12月重要新闻`、`2026年经济政策`、`Redis 和 Memcached 区别`、`Excel 和 MySQL 区别`、
`site:github.com tokio spawn`、`tokio spawn`、`Python asyncio 并发`，以及英文 word-lookup 的 `center a div`（修复 `9c42aa7` 前漏报）。
`r7-en-quantum-entanglement` 本次 92s 超时（`WEB_SEARCH_TIMEOUT`，重试一次后仍失败）判为 0 结果/error；
canary 同时正常，归因于单条查询的引擎/网络抖动，不作为改写效果。

仍未解：`cristiano`（改写后仍落在 runoob/w3school，且 forbid 命中）、`passport`（词典 + 政务页，改写未达阈值）、
`redis/excel`（3 条样本，仍以单一锚点为主）、`site:` 两条（引擎仍忽略 `site:`，仅多了低置信提示）、
`2026 世界杯/新闻/经济`（时间敏感 + 360 不可用）、`mechanical keyboard 2026`（词典/价格站）、
`center a div`（词典页，仅提示）、英文 2 内容词（`quantum entanglement`）无退化判定。

### 5.3 R6（31 条：49.03% → 65.6%）

- 6 条 0→100%：`bullet-train-seatbelt`、`install-docker-linux`、`hypertension-diet`、`mrna-vaccine`、`crawler-douban`，
  以及 `labor-probation` 20→33%；goldTopic 35.5%→48.4%（这些查询同时把 gold 站点的内容命中补上）。
- 噪声 6→2；新增 low=Y 11 条（`disney-ticket`、`redis-memcached`、`kaoyan-math`、`worldcup-2026`、`gdp-2025`、
  `news-2026-12`、`ronaldo-club`、`hangzhou-food`、`site-zhihu-ml`、`excel-mysql`、`fastapi-websocket`）。
- 与上一轮 post 相比，本次 `什么是零拷贝` 没有回退（仍 100%）——说明上一轮那次 100%→0 是 Bing 窗口抖动；
  canary normal 也不能排除单条查询抖动，A/B 结论应看多条查询的整体方向。
- `hangzhou-food`、`center-div-css` 噪声各 +1（改写后的新结果带入），属 minor。

### 5.4 R4（47 条）

post 09:51:21–09:55:14 UTC，canary normal，0 error，fallback 持平：

- **on-topic@5 89.36% → 91.49%（+2.1pp）**：唯一 on-topic 变化是 `mixed-howto-python-dt`（`如何用 Python 实现决策树`）0% → 100%：
  base top3 是「台词典-如何 / 知乎 / 网易云音乐」（n=8、noise 2），post 经改写（`Python 决策树`）后 top3 为
  python.org / runoob / pythonlang.cn（n=3、noise 0）；该查询同时 goldTopic n→Y，并因改写触发 low=Y。
- goldHost 持平 70.21%；goldTopic 61.70% → 63.83%（+2.1pp，同上一条）；forbid 1→1（`zh-general` 里的百科命中未变）。
- noise@5 8 → 4：`mixed-howto-python-dt` 2→0、`en-fragile-hyphen-model` 1→0、`fresh-2026-midyear` 1→0。
- 新增 low=Y 10 条：`zh-general-raft`、`zh-longtail-raft-paper`、`mixed-howto-python-dt`、`en-fragile-node-eventloop`、
  `en-fragile-hyphen-model`、`fresh-2026-midyear`、`nav-nodejs`、`cmp-python-java`、`cmp-mysql-pg`、`cmp-rest-graphql`。
- **没有 on-topic 回退**；延迟均值 412→390ms、中位 327→320ms（改写只在退化时触发，健康查询不付费）。
- `en-fragile-hyphen-model`（`node.js` 连字符）、`en-fragile-node-eventloop` 等英文查询 low 增加，源于英文词条/退化提示合并（`9c42aa7`）。
- `zh-general-raft`、`zh-longtail-raft-paper` 在 base 上 on-topic@5 就是 0、返回 8 行且 low=n；post 被 off-topic 裁剪成 3 行样本
  并标 low=Y（top3 仍是 baike/javaguide/csdn，noise 1），没有变差，只是不再沉默。
- `en-fragile-hyphen-model`、`fresh-2026-midyear` 的 on-topic@5 保持 100%，low n→Y、noise 1→0：裁剪掉跑题行并加了提示。

### 5.5 回归/波动/归因

- **单条超时**：R7 `en-quantum-entanglement` 本次 92s 超时（`WEB_SEARCH_TIMEOUT`）；R6/R4 无 error；canary 全 normal。
  它把 R7 的延迟均值拉到 3724ms（中位 477ms），也使 goldHost 少 1 条（若不计该条，R7 goldHost 为 8/24=33.3%）。
- **回退**：R7 `r7-cn-ml-learning` goldHost Y→n（runoob 两条 on-topic 但不在 gold 列表；goldHost 是域指标）；
  `r7-en-quantum-entanglement` 超时导致 gold Y→n。on-topic@5 没有真实回退（除超时条）。
  R6/R4 的 on-topic 回退：R4 无；R6 无（`what-zero-copy` 本次未回退）。延迟均值上升来自 60s 重试等待与改写二次请求，
  中位数基本持平（R4 327→275，R6 311→321，R7 318→477）。
- **lowConf 上升不是「变差」**：R4/R6/R7 分别 +10/+11/+10，主要是 off-topic 裁剪为 3 条样本、改写失败后保留低置信提示；
  这些查询在 base 上也是垃圾结果，只是以前没有告诉调用方。
- **uniqueHosts 下降**：3 条样本/on-topic 子集裁剪的直接后果；R4 的 `mixed-howto` 等从 8 条 generic 结果变成 3 条更聚焦的结果。
- **goldHost 口径**：goldHost 只看域名，不受改写影响；R4/R6 提升来自 gold 域名+主题词同时命中。

## 6. 结论、局限与下一轮

结论：
1. 新口径更能反映真实质量：同一代码 R4 89.36%、R6 49.03%；R7 定向改写让 R6 +16.6pp、R4 +2.1pp（新口径）、R7 恢复 5/24，
   同时噪声大降、低置信提示覆盖更多原本沉默的错误答案。
2. 改写只在退化时触发、被原查询主题词严格验收，健康查询不付费（R7 单测覆盖）；`site:`、比较类、英文 2 词退化仍未解。
3. 360 限流是当前最大外部变量：所有结果都是「360 不可用」场景；R4/R5/R6 的 360 分页/健康窗口收益仍无在线 A/B。

下一轮建议（按价值）：
- **360 可用时的质量**：若网络允许，先做健康窗口的 20-30 条小样本 A/B；否则继续用 mock 测调度。
- **多锚点/比较**：让改写与接受门槛对齐 `minTopicMatches`（或对比较句生成两侧锚点候选并合并）；`Redis 和 Memcached 区别`、
  `Excel 和 MySQL 区别`、`FastAPI WebSocket`、`豆瓣电影 爬虫` 是现成用例。
- **`site:` 硬约束**：引擎忽略时从结果中恢复站点约束（或明确只返回站点行），当前只提示。
- **英文 2 内容词退化**：`quantum entanglement` 返回 Nature/期刊/Merriam 混杂却不标低置信；可对 2 词查询用「词典/百科占比」
  或「两词都出现」判定。
- **改写接受门槛**：`r7-cn-douban-scraper` 类「改写后只剩 1 个锚点」仍被接受且不标低置信；应把「原始主题词覆盖不足」保留为低置信，
  或要求改写后覆盖 ≥2 个有效主题词。
- **测试集**：R7 24 条应保留为回归；R4/R6 继续作为主集；每轮 A/B 至少 2 次取中位或记录 canary。

## 7. 复现

```bash
# 基线（在 main 70832e1 上，当前工作树同代码）：
node scripts/r7-eval.mjs --module ./index.js --fixture test/fixtures/quality-queries-r7.mjs --out docs/r7-eval-baseline-r7.json --delay 4500
node scripts/r7-eval.mjs --module ./index.js --fixture test/fixtures/quality-queries-r6.mjs --out docs/r7-eval-baseline-r6.json --delay 4500
node scripts/r7-eval.mjs --module ./index.js --fixture test/fixtures/quality-queries-r4.mjs --out docs/r7-eval-baseline-r4.json --delay 4500

# post（在集成后的 index.js 上）：
node scripts/r7-eval.mjs --module ./index.js --fixture test/fixtures/quality-queries-r7.mjs --out docs/r7-eval-post-r7.json --delay 4500
node scripts/r7-eval.mjs --module ./index.js --fixture test/fixtures/quality-queries-r6.mjs --out docs/r7-eval-post-r6.json --delay 4500
node scripts/r7-eval.mjs --module ./index.js --fixture test/fixtures/quality-queries-r4.mjs --out docs/r7-eval-post-r4.json --delay 4500

# 离线自检与单测
node scripts/r7-eval.mjs --self-test
node --test test/unit-r7-eval.test.mjs test/unit-r4-eval.test.mjs
```

首次 ~8.5 分钟（47+31+24 条，4500ms 间隔，含 360 回退探测）；360 被限流时会走 Bing 回退，结果 JSON 的
`engine.engine=bing`、`engine.fallback=true` 记录在每条查询上。

## 8. 分支、提交与测试

- `r7/quality`：`63e7c30`（`index.js` 改写/诚实信号/无操作重建 + 21 条单测 + `docs/r7-quality.md` + `scripts/r7-probe.mjs`）。
- `r7/eval`：`4ebf538`（新口径评测脚本 `scripts/quality-eval-r4.mjs`、`scripts/r7-eval.mjs`、R7 fixture 24 条 + 单测 +
  基线/旧 A/B JSON + 本文初稿；已含 46 条断言/35 项测试）。
- `r7/integration`：`528d72f`（merge `r7/quality` + `r7/eval`）→ `9c42aa7`（英文 word-lookup 低置信修复 + 1 条单测）
  → 本文与 README/文档收尾；合并后 `node --test test/*.test.mjs`：**387 tests / 367 pass / 0 fail / 20 todo**。
- 说明：`r7/eval` 的 `docs/r7-eval-baseline-*.json` 中 R4/R6 是本轮 09:15–09:23 重新测的基线；
  `docs/r4-eval-baseline.json`（08:44 旧口径）与 `docs/r6-eval.json` 保留为历史记录，不与新口径混算。
