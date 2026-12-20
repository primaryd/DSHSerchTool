# R6 全新搜索测试集（31 条）：质量实测与归因

本文记录一次**独立于 R4 的 31 条全新查询**的现场质量评测，以及为什么这次分数明显低于 R4 的归因分析。基线代码为 `0392925`（R5 收尾），本轮**未修改 `index.js`**。

- 运行窗口：2026-12-20 06:33:18Z – 06:35:30Z（北京时间 14:33–14:35）
- 方式：冷缓存、每条间隔 4s、`maxResults=8`、fresh cache DB；31 条 0 错误、0 重试
- 产物：`test/fixtures/quality-queries-r6.mjs`、`scripts/r6-fresh-eval.mjs`、`test/unit-r6-fixture.test.mjs`、`docs/r6-eval.json`、`docs/r6-eval.log`

> **口径更新（R7）**：本文的旧口径把 gold 域名命中/泛词也算 on-topic；R7 起改为 on-topic 必须命中具体主题词并拆分
> `goldHostHitAt3`/`goldHitAt3Topic`，同一份 R6 代码在新口径下的基线为 49.03%（旧口径 58.71%），
> R7 实现后同窗口 A/B 为 65.6%。新口径与 R7 定向集见 [docs/r7-eval.md](r7-eval.md)；本文旧数字保留为历史记录。

## 0. 结论摘要

| 指标 | R6（本轮，31 条全新） | R4 基线（`docs/r4-eval-baseline.json`，47 条，03:35Z） |
| --- | --- | --- |
| on-topic@5（平均） | **58.7%** | 92.34% |
| on-topic 结果占比 | **54.1%** | 91.04% |
| goldHit@3 | **51.6%** | 70.21% |
| 低质域名 top3 | 1 条 | 4 条 |
| 重复率 | 0% | 0% |
| snippet 覆盖 | 99.6% | 100% |
| 时延中位 | 315 ms | 321 ms |
| 360 返回 | **0 条**（全程限流） | 0 条（同样限流） |
| Bing 返回 | 31/31 | 47/47 |

一句话：**本轮 58.7% 主要不是插件退化，而是 Bing CN 在当前窗口对大量查询返回“首词坍缩/通用词/无关投毒”结果，且 360 仍被限流；插件把坏结果如实返回并大多给出了退化提示，但现有恢复手段覆盖不到中文/混合查询。**

- 表现好的：生活服务、对比、以及经典中文 why/what 类（天气、蓝屏、春节放假、高血压、天空为什么蓝、百年孤独作者）——这些查询 Bing 返回正常，top5 基本 5/5。
- 表现差的：英文 3 条几乎全灭（on-topic 6.7%）、混合代码 2/3 全灭、时效/数据 6 条平均 23.3%、中文 why/how-to 里出现大量“字典页/歌词页/日历页”。
- 最典型的坏结果：`用FastAPI写一个WebSocket服务` → 全是“用”字字典页；`C罗现在效力哪个俱乐部` → 全是 C 语言教程；`2026年世界杯举办城市` → 2026 年日历/放假/歌单；`how does mRNA vaccine work` → “急性”词典页；`how to center a div in css` → 吃瓜/魔法/无关页。

## 1. 测试集设计

`test/fixtures/quality-queries-r6.mjs`：**31 条全新查询**，与 `quality-queries-r4.mjs` **零重叠**（fixture 单测强制 query 字符串不相交），覆盖 8 类句式/领域：

| 类别 | 条数 | 覆盖的句式/意图 | 例子 |
| --- | --- | --- | --- |
| q-explanation | 5 | why / what / who / how-many / why-not | 为什么天空是蓝色的；《百年孤独》作者是谁；珠穆朗玛峰海拔多少米 |
| howto-service | 4 | 预约流程 / 排障 / 购票 / 安装 | 如何办理护照；电脑蓝屏怎么解决；上海迪士尼门票怎么买；如何在Linux上安装Docker |
| comparison | 4 | X 和 Y 区别 / vs | Redis和Memcached区别；ETF和基金区别；考研数学一和数学二区别；kubernetes pod vs deployment |
| recency-data | 6 | 年份政策 / 赛事 / 统计 / 新闻 / 当下实体 / 榜单 | 2026年春节放假安排；2026年世界杯举办城市；2025年中国GDP增长率；C罗现在效力哪个俱乐部 |
| life-services | 4 | 天气 / 健康 / 本地 / 法律 | 明天北京天气；高血压饮食注意事项；杭州西湖附近美食推荐；劳动合同试用期规定 |
| site-constraint | 2 | site: 站点限定 | site:github.com react hooks；site:zhihu.com 如何学习机器学习 |
| english | 3 | 英文 how-to / 定义 / 解释 | how to center a div in css；what is quantum entanglement；how does mRNA vaccine work |
| mixed-code | 3 | 中英混合长尾 / API / 爬虫 | Python读取Excel写入MySQL示例；用FastAPI写一个WebSocket服务；用Python写一个爬虫抓取豆瓣电影 |

标签按查询本身手写：`topicTerms`（主题锚词，中英同义）、`goldHosts`（应出现的站点后缀）、`forbidHosts`（明显错意图站点）、可选 `year`（时效）。单测 `test/unit-r6-fixture.test.mjs`（5 条离线）校验：31 条/8 类、id 与 query 唯一、与 R4 查询不重叠、schema 合法、gold/forbid 后缀不相交、句式与中英混合覆盖。`mdn` 这类非域名标签已修正为 `developer.mozilla.org`（fixture 哈希随之为 `b4679186dbe0`，与 `docs/r6-eval.json` 一致）。

> 已知标签弱点：少数 `topicTerms` 偏泛（`excel-mysql` 含 `python`、`news-2026-12` 含 `新闻`、`kaoyan-math` 含 `考研`、`labor-probation` 含 `劳动`、`hangzhou-food` 含 `杭州`、`quantum-entanglement` 含 `quantum`），会让 on-topic 偏高；下文人工复核时单独指出。

## 2. 指标口径与局限

沿用 R4 harness 的纯函数评分（`scripts/quality-eval-r4.mjs`），同一套口径：

- `on-topic@5`：每条查询 top5 中 on-topic 结果占比，再对 31 条取均值；`on-topic 结果占比` 为全部返回结果的加权占比。
- `on-topic` 判定：`host ∈ goldHosts` **或** `title/snippet` 含任一 `topicTerms`（不区分大小写）。
- `goldHit@3`：top3 中是否出现任一 `goldHosts`；`lowValueAt3`：top3 中低质域名（词典/日历/音乐/游戏等）数量；`forbidHits`、`duplicateRate`、`snippetCoverage`、`topicCoverage`、`failureScore` 同 R4。

**解读注意**：

1. **gold-host 直通会高估**：`isOnTopic` 只要 host 命中 `goldHosts` 即算相关。`install-docker-linux` 的 top1 是知乎《如何》歌词解析（zhihu 在 gold 内）被记为 on-topic；`site-zhihu-ml` 的“张悬《如何》歌词解析 / 知乎首页”两条都被记为 on-topic、goldHit 也成立。人工看这两条实际是 0 相关。
2. **泛词会高估**：`excel-mysql` 5/5 on-topic 但全是通用 Python 教程（无 Excel/MySQL 示例）；`redis-memcached` 全是 Redis 单侧（无 Memcached 对比）；`kaoyan-math` 全是通用考研信息（无数一/数二对比）；`hangzhou-food` 是杭州景点（无美食）；`quantum-entanglement` 是 `quantum` 泛词页。即“**表面 on-topic ≠ 满足意图**”。
3. 词面判定有假阳/假阴；live 单次采样存在波动；与 R4 的 47 条集/不同时间窗口不可直接归因于代码。

## 3. 结果总览

### 3.1 总指标（`docs/r6-eval.json` → `summary.overall`）

`queries 31 / errors 0 / emptyRate 0 / onTopicAt5 58.71% / onTopicResultsShare 54.14% / goldHitAt3Rate 51.61% / forbidHits 0 / lowValueAt3Total 1 / uniqueHostsMean 4.9 / duplicateRateMean 0 / snippetCoverageMean 99.6% / topicCoverageMean 39.89% / latencyMean 399ms / latencyMedian 315ms / engineCounts {360:0, bing:31} / fallbackRate 80.65%`。

### 3.2 分类结果

| 类别 | 条数 | on-topic@5 | 结果占比 | gold@3 | 低质@3 | topic 覆盖 | 时延中位 | 360→Bing 回退 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| q-explanation | 5 | 80.0% | 73.7% | 60.0% | 0 | 60% | 362 ms | 100% |
| howto-service | 4 | 55.0% | 47.1% | 50.0% | 0 | 50% | 316 ms | 100% |
| comparison | 4 | 100.0% | 100.0% | 100.0% | 0 | 59% | 295 ms | 75% |
| recency-data | 6 | 23.3% | 25.9% | 33.3% | 0 | 17% | 340 ms | 83% |
| life-services | 4 | 85.0% | 85.0% | 75.0% | 0 | 79% | 295 ms | 100% |
| site-constraint | 2 | 100.0% | 100.0% | 50.0% | 0 | 25% | 302 ms | 50% |
| english | 3 | 6.7% | 6.7% | 0.0% | 0 | 0% | 296 ms | 0% |
| mixed-code | 3 | 33.3% | 33.3% | 33.3% | 1 | 11% | 328 ms | 100% |

### 3.3 逐条结果（`✗` 表示该条被判定为 off-topic；G=goldHit@3；L=低质@3）

| 类别 | 查询 | n | on-topic@5 | 标记 | top3 域名 |
| --- | --- | --- | --- | --- | --- |
| q-explanation | 为什么天空是蓝色的 | 7 | 100% | G | 知乎专栏, sohu, bohrium |
| q-explanation | 什么是零拷贝 | 1 | 100% | G | juejin |
| q-explanation | 《百年孤独》作者是谁 | 8 | 100% | G | 豆瓣读书, bilibili, 知乎专栏 |
| q-explanation | 珠穆朗玛峰海拔多少米 | 3 | 100% | — | greattibettour, 知乎专栏, sohu |
| q-explanation | 为什么高铁没有安全带 | 5 | 0% | — | ✗wegame, ✗sohu(文言虚词“为”), ✗hgcha |
| howto-service | 如何办理护照 | 2 | 100% | — | ailegal.baidu, sohu |
| howto-service | 电脑蓝屏怎么解决 | 6 | 100% | G | guanjia.qq, csdn, 知乎专栏 |
| howto-service | 上海迪士尼门票怎么买 | 7 | 0% | — | ✗上海文旅局, ✗知乎专栏(上海旅游), ✗hk.trip.com |
| howto-service | 如何在Linux上安装Docker | 8 | 20% | G | 知乎(张悬《如何》歌词), ✗百度文库(“何如”), ✗网易云音乐 |
| comparison | Redis和Memcached区别 | 8 | 100% | G | runoob, csdn, github |
| comparison | ETF和基金区别 | 1 | 100% | G | 知乎专栏 |
| comparison | 考研数学一和数学二区别 | 8 | 100% | G | 知乎(什么是考研), chinakaoyan, kaoyan.eol |
| comparison | kubernetes pod vs deployment | 2 | 100% | G | kubernetes.io, csdn |
| recency-data | 2026年春节放假安排 | 7 | 100% | G | toutiao, gov.cn, its.holiday |
| recency-data | 2026年世界杯举办城市 | 8 | 0% | — | ✗rili.com.cn, ✗pinjia.day, ✗bilibili(歌单) |
| recency-data | 2025年中国GDP增长率 | 8 | 40% | G | stats.gov.cn, gov.cn, ✗rili.com.cn |
| recency-data | 2026年12月重要新闻 | 2 | 0% | — | ✗wannianlipro, ✗bilibili(歌单) |
| recency-data | C罗现在效力哪个俱乐部 | 8 | 0% | — | ✗runoob(C语言), ✗online-compiler, ✗w3school |
| recency-data | best budget mechanical keyboard 2026 | 8 | 0% | — | ✗thefreedictionary, ✗merriam-webster, ✗collinsdictionary |
| life-services | 明天北京天气 | 5 | 100% | G | tianqi, weather.com.cn, tianqi |
| life-services | 高血压饮食注意事项 | 6 | 100% | G | 知乎专栏, health.baidu, sohu |
| life-services | 杭州西湖附近美食推荐 | 8 | 100% | — | 知乎专栏(杭州景点), 知乎专栏(杭州攻略), hangzhou.gov.cn |
| life-services | 劳动合同试用期规定 | 8 | 40% | G | samr.gov.cn, ✗theory.gmw.cn(劳动), ✗zdic.net |
| site-constraint | site:github.com react hooks | 8 | 100% | — | ✗runoob, react.dev, reactjs.cn（无 github 行，已提示忽略 site:） |
| site-constraint | site:zhihu.com 如何学习机器学习 | 2 | 100% | G* | ✗知乎(张悬《如何》歌词), ✗知乎首页（gold 直通导致假阳性） |
| english | how to center a div in css | 8 | 0% | — | ✗hinative(吃瓜), ✗知乎, ✗hinative |
| english | what is quantum entanglement | 8 | 20% | — | ✗nature(Quantum physics), ✗quantum-journal, ✗merriam-webster |
| english | how does mRNA vaccine work | 8 | 0% | — | ✗wiktionary(急性), ✗cambridge, ✗kotobank |
| mixed-code | Python读取Excel写入MySQL示例 | 8 | 100% | G | docs.python.org, runoob, pythonlang（全是通用 Python） |
| mixed-code | 用FastAPI写一个WebSocket服务 | 8 | 0% | L1 | ✗百度百科(用), ✗hgcha, ✗新华字典 |
| mixed-code | 用Python写一个爬虫抓取豆瓣电影 | 8 | 0% | — | ✗hgcha, ✗新华字典, ✗教育百科 |

**人工复核后的要点**（修正上述口径偏差）：

- 真正接近可用：why-sky-blue、what-zero-copy、mhl-author、bsod-fix、redis（单侧但相关）、etf（仅 1 条）、spring-festival-2026、weather-beijing、hypertension-diet、everest-height（top 内容相关但非 gold 站）。合计约 9–10 条。
- 全部失败（0 相关）：bullet-train、disney、worldcup、news、ronaldo、budget-keyboard、center-div、mrna、fastapi、crawler（10 条，占 32%）；另加 install-docker、labor、gdp、quantum 只有个别/泛化结果。
- `install-docker-linux` 的 on-topic 20% 与 `site-zhihu-ml` 的 100%/gold 均为口径假阳性；实际相关条数为 0。
- 对比/混合代码类存在“只满足一半意图”：redis 无 Memcached、kaoyan 无数一/数二、excel-mysql 无 Excel/MySQL、etf 仅 1 条。

## 4. 归因：引擎侧还是插件侧？

### 4.1 直连 Bing 复现（`curl`，与插件同 UA，06:38–06:40 UTC，uncached）

| 查询（ens） | Bing 原始 top 结果 | 插件本轮返回 |
| --- | --- | --- |
| `为什么高铁没有安全带` (0) | 为/汉典/WeGame/为字典 | 同左（0/5） |
| `用FastAPI写一个WebSocket服务` (0) | 用百科/用字典/汉语查/新华字典 | 同左（用字词典） |
| `C罗现在效力哪个俱乐部` (0) | C 语言教程/菜鸟/C 百科/CSDN | 同左（C 语言） |
| `上海迪士尼门票怎么买` (0) | 上海政府/上海百科/上海旅游 | 同左（上海泛结果） |
| `2026年世界杯举办城市` (0) | 2026年百科/节假日安排/政府工作报告 | 同左（日历/放假/歌单） |
| `2026年12月重要新闻` (0) | 2026 日历/放假安排/歌单 | 同左（万年历/歌单） |
| `best budget mechanical keyboard 2026` (1) | 词典/柯林斯/百思买 | 同左（Best 词典页） |
| `how to center a div in css` (1) | AO3/抖音/Sanrio 等无关页 | 吃瓜/HiNative/知乎（无关） |
| `how does mRNA vaccine work` (1) | 急性 Wiktionary/Cambridge/コトバンク | 同左（急性词典） |
| `what is quantum entanglement` (1) | nature quantum/quantum-journal/merriam/cambridge/britannica | 同左（Quantum 泛词页） |
| `决策树 算法` (0，早前正常) | **决策**百科/管理学“决策”/知乎决策 | （早前 R2–R4 同期能拿到决策树教学页） |
| `为什么天空是蓝色的` (0) | 知乎/大连理工/科普文 | 插件正常（5/5） |
| `react useEffect cleanup function` (1) | React 官方/菜鸟（泛 React，无 cleanup） | 插件 R5 去首词重试后拿到 useEffect 专题 |
| `python asyncio timeout` (1) | python.org/Download/W3Schools（泛 Python） | 插件 R5 去首词重试后 5/5 是 asyncio |

结论：**同一批坏结果在直连 Bing 时同样出现**，插件不是解析器出错；而且坏法高度一致——中文/混合查询坍缩到第一个字/词（用、C、为、2026、上海、高、世界），英文 `ensearch=1` 返回投毒/无关页，`ensearch=0` 返回词典页。`mkt=zh-CN`、`setlang=zh-CN`、`www.bing.com`、引号包裹均不改善（`高铁 安全带` 加引号仍返回“高”）。

### 4.2 360 状态

`m.so.com` 仍 `302 → qcaptcha.so.com`（人机验证）；`www.so.com → m.so.com` 同样 302。31 条中 360 返回 0 条，25/31 条触发了 360→Bing 回退（其余 6 条首次即 Bing 或英文/site 直走 Bing）。**R6 实际测的是“360 限流 + Bing CN 退化”双重降级下的表现。**

### 4.3 改写探针：哪些坏查询是“可恢复”的

| 原查询 | 改写 | 直连结果 | 启示 |
| --- | --- | --- | --- |
| `为什么高铁没有安全带` | `高铁为什么没有安全带`（锚点前置） | 高铁时速/知乎/腾讯/知乎，4/4 相关 | **中文首词坍缩可用“锚点前置”修复** |
| `上海迪士尼门票怎么买` | `上海迪士尼门票`（去“怎么买”） | 迪士尼官网/本地宝/官网/票价，4/4 相关 | 去掉疑问/口语尾缀有用 |
| `C罗现在效力哪个俱乐部` | `罗纳尔多 利雅得胜利`（实体全名+球队） | 罗纳尔多/克里斯蒂亚诺·罗纳尔多百科等，4/4 相关 | `C罗` 被拆成 `C`；需要实体别名/全名（泛化难） |
| `用FastAPI写一个WebSocket服务` | `FastAPI WebSocket 服务` | FastAPI 教程/菜鸟，4/4 相关但无 WebSocket 专题 | 能救回主题，不能保证细粒度 |
| `2026年世界杯举办城市` | `世界杯 2026 举办城市` / `2026世界杯举办城市` | 世界百科/地图/周刊；或英文问答垃圾 | 仅重排无效，需换引擎/换词 |
| `决策树 算法` | 不重排 | 决策百科/管理决策 | **当前 Bing 对不少中文查询整体退化**，非重排可解 |
| `高铁 安全带` | 引号 `"高铁" "安全带"` | 仍“高” | 引号不是解药 |

同时：插件现有的“引擎降级 → 按词分别搜索并合并”在这批查询里触发了 5 次（bullet-train、disney、mhl、kaoyan、hangzhou），但 status 里显示拆分结果是**整句一个词**（`为什么高铁没有安全带`、`上海迪士尼门票怎么买`、`考研数学一和数学二区别`、`杭州西湖附近美食推荐`），等于原样重查一次——除了 `mhl`（重查时 Bing 恰好恢复正常，5/5）和 `kaoyan`/`hangzhou`（得到泛化结果）外，对 bullet-train/disney 无效。

## 5. 插件侧可改进点（按杠杆排序）

1. **中文/混合“锚点前置”重试（最高杠杆、可离线验证）**
   触发：现有退化检测（`degraded-rebuild` / `no-exact-hit` / `generic-drift`）已能识别；或结果集中出现单字/虚词词典页（`用`/`为`/`C`/`高`/`世界`）。
   改写：把疑问词/口语尾缀/动词移出开头，保留实体+核心名词在前：`为什么X`→`X为什么`；`如何办理护照`→`护照办理流程`；`上海迪士尼门票怎么买`→`上海迪士尼门票`；`用FastAPI写……`→`FastAPI WebSocket ……`；`2026年世界杯举办城市`→`世界杯 举办城市 2026`（最后一种当前仍无效，重试后验不过则保留原结果）。
   验收：`为什么高铁没有安全带` 应可恢复；`上海迪士尼门票怎么买` 应可恢复；失败时保留原结果与诚实提示。
2. **英文跨索引重试**：当前 R5 的英文重试只做“去首词”，3 条英文里 0 条触发（centern-div/mrna 命中不到重试条件，或重试后仍无 ≥3 条）；即使触发，`ensearch=1/0` 两个索引当前都坏（一个是投毒/无关页，一个是词典页）。建议在退化时尝试 `ensearch` 切换（或 `qs=n&form=QBRE` 等变体）并把“是否切换后改善”纳入判定；若都无改善，明确返回“引擎质量异常”而不是 8 条垃圾。
3. **低质/词典/娱乐结果降权或截断**：当前能识别低质域（低质 top3 计数=1）但没有抑制；`用`/`C`/`急性` 词典页、游戏/漫画/歌词页占满 top5。可对“词典/日历/音乐/游戏/漫画”域与“纯泛词命中”行加权降权，必要时在无合格候选时减少返回条数并在 content 说明。
4. **对比/多锚点意图**：redis 无 Memcached、kaoyan 无数一/数二、excel-mysql 无 Excel/MySQL——现有 per-term merge 只对空格分词有效，中文“X和Y区别”/“A读取B写入C”没有拆成两/三个锚点。可复用 `queryTokens` 做 per-anchor 检索，再按“命中锚点数”排序。
5. **site: 仍被忽略**：`site:github.com react hooks` 返回 runoob/react.dev；`site:zhihu.com 如何学习机器学习` 返回张悬歌词+知乎首页。已有“忽略 site:”提示；可在无命中时对 `site:` 查询改走 `query + 站点名` 或换引擎，并确保不把无关站计入 on-topic（口径修正）。
6. **360 健康与多引擎**：360 仍 302；R4 的健康窗口/冷却应保留，不要因本次全 fallback 而回退；后续 360 恢复或接入第二可用引擎（Bing 之外）收益最大。当前唯一可用回路是 Bing CN，而它正处于退化窗口。

## 6. 复现

```bash
cd /root/DSH/DSHSerchTool
# 全量 31 条（冷缓存、每条间隔 4s，~2.2 分钟）
node scripts/r6-fresh-eval.mjs --delay 4000 --out /tmp/r6-eval.json
# 单类 / 小样本
node scripts/r6-fresh-eval.mjs --category english --delay 4000 --out /tmp/r6-en.json
# 任意模块 A/B
node scripts/r6-fresh-eval.mjs --module /root/DSH/worktrees/<branch>/index.js --delay 5000 --out /tmp/other.json
# 离线契约测试（5 条）
node --test test/unit-r6-fixture.test.mjs
```

- 对照时必须保证两次 run 的 `fixtureHash` 相同（当前 `b4679186dbe0`）。
- live 单次有波动，A/B 建议各跑 2–3 次取中位；本轮只有一次 run。
- 完整逐条 top5、status、耗时见 `docs/r6-eval.json`；控制台输出见 `docs/r6-eval.log`。

## 7. 结论与建议

1. 本轮新题集 31 条的结果是 **on-topic@5 58.7% / goldHit@3 51.6%**；在“360 限流 + Bing CN 退化”的当前窗口，这个分数**主要反映引擎可用性**，而非插件解析回归。插件在可恢复的查询上仍能工作（`为什么天空是蓝色的` 5/5、`电脑蓝屏怎么解决` 5/5、`明天北京天气` 5/5、`2026年春节放假安排` 5/5、`python asyncio timeout` 经 R5 重试后恢复、`《百年孤独》作者是谁` 经重查恢复），且对退化结果大多给出了诚实提示。
2. 当前最值得做的是 **中文/混合锚点前置重试**（直连已证明 `为什么高铁`→`高铁为什么`、`上海迪士尼门票怎么买`→`上海迪士尼门票` 有效），其次是英文跨索引重试、低质结果降权、对比类多锚点，以及等待/恢复 360 或接入第二引擎。
3. 本轮只新增测试集/评测脚本/报告与契约单测，未改 `index.js`；如需把这批失败转成改进，建议以本报告 §5 的 1、2、3 为下一轮（R7）范围，并用 `scripts/r6-fresh-eval.mjs` 在 Bing 恢复前后各复测一次，避免把引擎波动误判为代码收益。
