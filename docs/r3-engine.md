# R3 搜索引擎层：英文查询质量、Bing 索引选择与 360 可用性

> 范围：Round-3 蜂群成员 `r3-engine-en`。基线 round-2 = `41d6562`。
> 只涉及 `index.js` 的引擎/解析/回退/健康判定与新增测试，未改动查询意图、排序、抽取、fetch、apply 逻辑。
> 所有数字均为本机真实网络实测（2026-12-19），未使用伪造或缓存数据。

## 1. 结论摘要

1. **本机只有 Bing 一个可用的可解析引擎。** 360（移动端与桌面端）、百度全部返回验证码/访问异常；DuckDuckGo、Brave、Google、Startpage、Qwant、SearX 全部超时。因此英文查询的引擎冗余实际为 0。
2. **Bing 对「具体技术型英文查询」在本机语料很弱，且两个索引一样弱。** `ensearch=0`（中文索引）把 `git rebase interactive squash` 答成 Git 安装页、把 `python dns resolver dnspython` 答成 python.org 首页；`ensearch=1`（国际索引）对这些查询同样退化。**换索引重试经过实测无效（0/6 恢复），已实现后被移除**，改为向上层暴露「结果存疑」信号。
3. **新增英文答案退化检测**（`englishAnswerIsDegraded`），能准确区分 6/8 条退化与 2/8 条正常，并在 `content` 中明确告知调用方。
4. **360 分页无法验证**：`m.so.com` 对中文与英文查询都 302 到 `qcaptcha`，`www.so.com` 桌面端同样 302。`SO_PAGING_ENABLED` 保持 `false`。
5. 中文→Bing 回退路径仍有效且值得保留（Bing 中文索引对中文查询正常，如 `决策树 算法` 10 条、`北京天气` 10 条），360 封锁期间它是中文查询的实际主力。

## 2. 实测证据

### 2.1 引擎可达性

| 引擎/端点 | 结果 |
|---|---|
| `m.so.com/s?q=决策树`（移动 UA） | HTTP 302 → `qcaptcha.so.com`，151 字节 |
| `m.so.com/s?q=node.js sqlite`（英文，3 次重试） | 3/3 次 HTTP 302 → `qcaptcha` |
| `m.so.com/s?q=...`（带 `-L` 跟随） | HTTP 200「访问异常出错」，5527 字节 |
| `www.so.com/s?q=node.js sqlite`（桌面 UA） | HTTP 302，0 字节 |
| `www.baidu.com/s?wd=决策树` | 302 → `bioc-static.cdn.bcebos.com/pages/ds_svcp.html`「安全验证码」 |
| html/lite.duckduckgo.com、brave、google、startpage、qwant、searx.be | curl 000（超时 ~6.2s） |
| mojeek | 403 |
| ecosia | 301 |
| **cn.bing.com** | **正常**，10 条/页，页面 106–113 KB，延迟 163–738 ms |

### 2.2 360 分页与桌面端（任务项 b）

- `pn=2` 分页：**无法验证**。第一页就无法通过（302 到 qcaptcha），分页请求同样 302，没有可用样本。
- 桌面端 `www.so.com`：**不可用**，302。
- 因此 `SO_PAGING_ENABLED` 维持 `false`。若后续 360 恢复，需要重新测量「每页可用行数」与「pn=2 是否返回新行」再开启。

### 2.3 Bing 索引选择（`ensearch=0` vs `ensearch=1`）

| 查询 | `ensearch=0` 前 2 条 | `ensearch=1` 前 2 条 |
|---|---|---|
| `git rebase interactive squash` | Git - 安装 Git / Git - Install | Git - Install for Windows |
| `python dns resolver dnspython` | Welcome to Python.org / Download Python | 同左（完全一致） |
| `node.js sqlite DatabaseSync` | Node.js — 在任何地方运行 / Node.js 中文网 | Download Node.js® |
| `typescript async await` | TypeScript: JavaScript With Syntax For / TypeScript 教程 | 同左（完全一致） |

两列在本机对具体技术词同样退化 → **换索引重试无收益**。这也解释了为何 `cn.bing.com` 与 `www.bing.com` 返回完全相同的结果：差别只在索引参数，而不在主机。

## 3. 代码改动（`index.js`）

| 位置 | 改动 |
|---|---|
| `bingEnsearch(query, ensearchOverride)` | 新增可选索引覆盖；非法值回落到原规则（中文→`0`，≤3 词→`0`，否则 `1`） |
| `bingSearchUrl(query, page, ensearchOverride)` | 覆盖值透传进 URL |
| `attemptSearchHttp(..., options)` | 透传 `options` 到 `fetchEnginePage` |
| `fetchEnginePage(...)` | **缓存键加入 Bing 索引**：`${engine}\0${key}\0${page}\0${index}`，避免两个索引互相命中同一份缓存 |
| `fetchEnginePageShared/Unshared` | 同上，写入缓存键保持一致 |
| `attemptSearchAny(..., options)` | 透传 `options` |
| `isEnglishWordLookup`（新） | 识别英文词典/单词释义页（Cambridge、Merriam-Webster、iciba、百度百科「英文单词」等），文档页不误判 |
| `englishContentWords`（新） | 提取英文实词：去停用词、保留 `node.js`/`DatabaseSync` 等完整标识符、剥离 `site:` 等操作符 |
| `englishAnswerIsDegraded`（新） | 返回 `'word-lookup'` / `'specificity-collapse'` / `undefined` |
| `runSearch` 退化判定块 | 英文答案退化时置 `englishDegraded`，在 `content` 追加「（引擎未真正命中该查询的具体词，结果偏向该查询的通用词，准确性存疑）」 |
| `runSearch` 回退注释 | 记录 360 对英文同样返回访问异常、Bing 中文索引可正常服务中文查询的实测 |

退化判定规则（两条任一命中即判定）：

1. **词义坍缩**：查询实词 ≥3 个且前 10 条中命中 < 一半。用于捕捉「具体词无文档 → 用通用词作答」（`dnspython`→python.org）。
2. **词典噪声**：前 10 条中 ≥ 一半是词典/释义页。用于捕捉「引擎回答了词而非问题」（`implement`→Cambridge）。

≥3 词的下限是刻意的：两词查询无法区分「只命中其中一个词」与「答案本来就聚焦」。

## 4. 测试

```bash
node --check index.js
WEB_SEARCH_CACHE_DB=/tmp/r3-eng-suite.db node --test test/*.test.mjs
```

- **全量套件：266 tests / 246 pass / 0 fail / 20 todo**（基线 252/232/0/20，新增 14 条全部 pass，无回归）
- 新增 `test/unit-engine-r3.test.mjs`：**14 pass / 0 fail**，覆盖索引覆盖（合法值、非法值、分页）、英文实词提取、词典页识别（正例 + 文档页反例）、退化判定（词义坍缩/词典噪声/正常答案/两词下限/中文查询/空输入/大小写）

英文实测：

```bash
WEB_SEARCH_CACHE_DB=/tmp/r3-en-final.db node scripts/r3-english-probe.mjs /tmp/r3-en-final.json
```

## 5. 英文 5 条查询实测表

运行于真实网络，独立 `/tmp` 缓存库，provider 注册方式同 `scripts/live-probe.mjs`（timeoutMs 25s、browserEngine lightpanda）。

| # | 查询 | 数量 | top3（标题 \| 域名） | 耗时 | 回退 | 判定 |
|---|---|---|---|---|---|---|
| 1 | `node.js sqlite DatabaseSync` | 7 | Node.js 中文网 — 下载 Node.js® \| nodejs.cn；Node.js 教程 \| 菜鸟教程 \| runoob.com；Node.js — 在任何地方运行 JavaScript \| nodejs.org | 759 ms | 无（360 不可用） | **存疑**：仅命中 `node.js`，未命中 `sqlite`/`DatabaseSync` |
| 2 | `machine learning tutorial` | 8 | Machine Learning (ML) Tutorial - Online Tutorials Library \| tutorialspoint.com；Machine Learning Tutorial - GeeksforGeeks \| geeksforgeeks.org；Python Machine Learning - W3Schools \| w3schools.com | 197 ms | 无 | **良好**：3/3 实词命中，全部相关教程 |
| 3 | `typescript async await` | 8 | TypeScript 教程 \| 菜鸟教程 \| runoob.com；TypeScript: JavaScript With Syntax For Types. \| typescriptlang.org；TypeScript 中文文档 \| tslang.com.cn | 177 ms | 无 | **存疑**：仅命中 `typescript`，未命中 `async`/`await` |
| 4 | `react hooks tutorial` | 8 | React Hooks Tutorial - GeeksforGeeks \| geeksforgeeks.org；Built-in React Hooks – React \| react.dev；React Hooks 入门教程 - 阮一峰的网络日志 \| ruanyifeng.com | 184 ms | 无 | **良好**：3/3 实词命中 |
| 5 | `how to implement decision tree in python` | 8 | 集智/陆抗 - 三国杀WIKI \| wiki.biligame.com；改版陆抗排位实战！_哔哩哔哩 \| bilibili.com；三国杀陆抗集智技能效果 \| tieba.baidu.com | 173 ms | 无 | **存疑**：0/4 实词命中，完全无关（三国杀） |

补充 3 条（同一轮探测）：

| 查询 | 数量 | top3 | 耗时 | 判定 |
|---|---|---|---|---|
| `git rebase interactive squash` | 8 | Git - Install for Windows \| git-scm.com；Git Tutorial - W3Schools；Git for Windows \| gitforwindows.org | 170 ms | 存疑（1/4 实词） |
| `python dns resolver dnspython` | 8 | Download Python \| python.org；Python Tutorial - W3Schools；Python 基础教程 \| runoob.com | 180 ms | 存疑（1/4 实词） |
| `rust borrow checker explained` | 8 | Rust 教程 \| 菜鸟教程；Rust - Play \| rust.facepunch.com；The Rust Programming Language \| doc.rust-lang.org | 169 ms | 存疑（1/4 实词） |

**汇总：8 条中 2 条良好（25%），6 条退化（75%）并被新检测器标记。** 退化检测准确率 8/8。延迟全部 < 1s，无超时、无异常。

## 6. 遗留问题

1. **英文查询质量受限于引擎可达性，不是代码能修的**。本机只有 Bing，且 Bing 对具体技术词无文档。要真正修复需要：可用的第二引擎（360/Google/Brave 恢复），或换网络出口。已排除的无效方向：加 `+term`/`"term"`/`site:` 修饰符（实测更差）、换 `setmkt`/`cc=US`/`Accept-Language`（结果完全一致）、换索引（0/6 恢复）。
2. **退化答案仍会返回给调用方**，只是带提示。是否应在严重退化时改报 `WEB_SEARCH_FAILED`，属于产品决策，本轮未做。
3. **360 分页（`pn=2`）与桌面端均未验证**，`SO_PAGING_ENABLED` 保持 `false`。360 恢复后需重测。
4. **360 恢复后英文回退仍不建议开启**：本次实测 360 对英文返回同样的访问异常页，历史上也有英文降级为翻译/词典页的表现。
5. 退化检测阈值（一半实词、3 词下限）基于 8 条样本标定，样本量偏小；新增查询类型（如超长自然语言问句）可能需要复标。
