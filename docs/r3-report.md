# Round-3 迭代总结（性能 / 搜索质量 / 兼容度 / BUG 修复）

日期：2026-12-19（UTC）。基线：`round-2` = `41d6562`；Round-3 终态：`main`（tag `round-3`）。
所有数字均为本机实测，复现命令见文末。分项报告：`docs/r3-rank-tuning.md`、`docs/r3-engine.md`、`docs/r3-gate.md`、`docs/r3-extraction.md`、`docs/r3-qa.md`；被否决方案见 `docs/r3-query-rewrite.md`（未合并）。

## 1. 一句话结果

| 维度 | Round-2 (`41d6562`) | Round-3 (`main`) | 变化 |
|---|---|---|---|
| 离线测试（Node 24） | 252 / 232 pass / 0 fail / 20 todo | **306 / 286 pass / 0 fail / 20 todo** | +54 项测试，全部通过 |
| 排名 NDCG@5（16 查询） | 0.9205 | **0.9313** | **+0.0108** |
| top-3 precision（label≥2） | 0.8542 | **0.8750** | **+0.0208** |
| top5 重复组 | 0 | 0 | 持平 |
| top5 平均唯一域名 | 3.75 | 3.75 | 持平 |
| top3 低质域名次数 | 3 | **2** | −1 |
| top5 snippet 覆盖 | 0.7750 | 0.7750 | 持平 |
| 相关性闸门 recall / precision | 1.000 / 0.9444 | 1.000 / **1.0000** | 误杀 0，漏网 1→0 |
| 中文查询可用性 | 可用（360 移动端） | 可用（Bing 主 + 360 探测回退） | 不变 |
| 英文查询 | 部分退化且无提示 | **8/8 可检测退化**，退化时给出明确警告 | 只检测/提示，未修复结果质量 |
| CI | 无 | GitHub Actions Node 20/22/24 + 本地一键复现 | 新增 |
| 抓取重试 | 无 | connect 阶段受限重试 1 次 | 真实探针未触发，行为由测试锁定 |

## 2. 分支与合并

| 分支 | 提交 | 状态 | 内容 |
|---|---|---|---|
| `r3/rank-tune` | `23385fb` `0356ba8` | 合并 | 乘法相关性混合、低质因子、年份粒度时效；修复 today-news 回退；date 解析不吞完整日期 |
| `r3/engine-en` | `3c3c84a` | 合并 | 英文 Bing 退化检测（`detectEnglishDegradation`）与警告；索引感知缓存键；`SO_PAGING_ENABLED=false` 依据 |
| `r3/gate-polish` | `857467e` | 合并 | 操作符不计入主题 token、`site:` 主机约束、作品标题 `《…》` 整段保护、`filterOffTopicResults` 非年份兜底、`isWordLookup` 扩展 |
| `r3/extract` | `3a7aaf9` | 合并 | `fetchArticleConditionalUnshared` 的 connect 阶段瞬断重试（ECONNRESET/ETIMEDOUT/EPIPE/EAI_AGAIN/SOCKET/UND_ERR_CONNECT_TIMEOUT，最多 2 次尝试）+ 17 条离线测试 |
| `r3/qa-ci` | `ddadd11` `81de41d` | 合并 | `.github/workflows/ci.yml`（Node 20/22/24）、`scripts/ci-local.mjs`、`npm test/test:ci/test:offline/bench:offline`、测试隔离与 DNS/DB 打桩、`docs/r3-qa.md`、README 收口 |
| `r3/query-rewrite` | `e41105f` | **未合并（否决）** | 混合中英 how-to 改写（`如何用 X 实现 Y`→`X Y 教程`）；实测 Bing 分词把 `Python` 归到通用 Python 教程、把 `决策树` 归到管理学术语，改写无收益；保留分支与 `docs/r3-query-rewrite.md` 作为负面结果 |

合并顺序：rank-tune → engine-en → gate-polish → extract → qa-ci，全部 `--no-ff` 合并干净（无冲突），合并后主线测试、评测、闸门探针、实测全部重跑。主线合并提交：`fefd387`、`6637fdd`、`1e6a7df`、`11da1b0`、`f765681`。

## 3. 排名与质量（评测）

`node scripts/eval-ranking-r2.mjs /tmp/main-r2.js` vs `node scripts/eval-ranking-r2.mjs ./index.js`（同一 fixture、同一标注；16 查询）：

| 查询 | R2 NDCG@5 | R3 NDCG@5 | R2 P@3 | R3 P@3 |
|---|---|---|---|---|
| tree-algo | 0.7204 | **0.8226** | 0.667 | **1.000** |
| node-sqlite | 0.9275 | 0.9275 | 1.000 | 1.000 |
| ml-tutorial | 0.9704 | 0.9704 | 1.000 | 1.000 |
| site-zhihu | 0.9397 | 0.9397 | 1.000 | 1.000 |
| recency-ai | 0.9616 | 0.9616 | 0.667 | 0.667 |
| no-recency-ai | 1.0000 | 1.0000 | 0.667 | 0.667 |
| weather-beijing | 1.0000 | 1.0000 | 0.667 | 0.667 |
| title-lookup | 0.9299 | **1.0000** | 1.000 | 1.000 |
| vector-db | 0.9299 | 0.9299 | 1.000 | 1.000 |
| random-forest | 0.7516 | 0.7516 | 1.000 | 1.000 |
| glm5-model | 0.9122 | 0.9122 | 1.000 | 1.000 |
| today-news | 0.9225 | 0.9225 | 0.667 | 0.667 |
| typescript-async | 0.9031 | 0.9031 | 0.667 | 0.667 |
| sql-join | 0.9299 | 0.9299 | 1.000 | 1.000 |
| weather-gate | 1.0000 | 1.0000 | 0.667 | 0.667 |
| react-hooks | 0.9299 | 0.9299 | 1.000 | 1.000 |

结论：`tree-algo`（0.7204→0.8226，P@3 0.667→1.000）与 `title-lookup`（0.9299→1.0000）改善；其余持平，无回退。low-value top3 3→2，snippet 覆盖持平；unique hosts 未提升（3.75）。

**文档修正（重要）**：`docs/r2-quality-report.md` 原表把 `react-hooks` 修复后记为 1.0000、`title-lookup` 记 1.0000 的对照有误；本次对 `41d6562` 复测为 `react-hooks` 0.9299、`title-lookup` 0.9299，已修正该报告（见其「说明 1b」）。另：R2 报告 §2 的闸门 precision 0.9189 是旧探针/旧标注集；用当前探针对 `41d6562` 复测为 0.9444（1 条 FP：`site:zhihu.com 决策树` 的 CSDN 行），R3 为 1.0000。比较只用同一探针数字。

## 4. 相关性闸门（`docs/r3-gate.md`）

`node scripts/r2-relevance-gate-probe.mjs <module>`：

| | recall（on-topic 保留） | precision（保留行 on-topic） | FP | FN |
|---|---|---|---|---|
| R2 `41d6562` | 1.0000 | 0.9444 | 1 | 0 |
| R3 `main` | 1.0000 | **1.0000** | 0 | 0 |

改动：`site:`/`filetype:` 操作符不再当主题词；`site:` 主机约束由 `filterOffTopicResults` 强制；`《…》` 内整段命中不算主题（`电影《天气预报》`）；`filterOffTopicResults` 作为非年份通用兜底接入 `runSearch`（保留 ≥2 条，否则恢复原列表）；`isWordLookup` 扩展到 youdao/you.com/网易云音乐及百度百科作品/词条线索。新增 `test/unit-gate-r3.test.mjs`（7 条）。

**未解决**：`如何用 Python 实现决策树` 这类混合中英 how-to 仍返回 8 条 off-topic（歌曲/词典）。逐行分类全部正确（8/8 判 off），但 `filterOffTopicResults` 命中「保留 ≥2 条」保护后恢复原 8 条（`kept=0<2`），所以 3 条漏网不是闸门漏判而是防空列表兜底；去掉保护会返回 0 条。根因在查询侧分词/改写，R3 的改写实验（`e41105f`）实测无收益，未合并。`docs/r2-quality-report.md` §6 的该项仍列为遗留。

## 5. 引擎与英文（`docs/r3-engine.md`）

- 英文 8 条实测：2 条正常（`machine learning tutorial`、`javascript async await`），6 条退化（Bing 返回含 zip/链接/摘要过短等），`detectEnglishDegradation` 8/8 全部识别；退化时 `content` 追加明确警告（「引擎未真正命中该查询的具体词，结果偏向该查询的通用词，准确性存疑」），并在返回内容里保留 `rawSnippets` 证据供诊断。
- 未修复英文结果质量：唯一可用引擎是 Bing；DuckDuckGo/Brave 在本环境被拦，360 桌面 302→qcaptcha，`m.so.com` 限流（302→qcaptcha，`pn=2` 未验证），Baidu 不可用。故只能检测与提示，不能替换引擎。
- `SO_PAGING_ENABLED` 保持 `false`（移动端单页）；中文查询仍出现「引擎把该查询降级成单字，已按词分别搜索并合并」的降级提示（Bing 对中文查询的分词行为）。

## 6. 抓取与提取（`docs/r3-extraction.md`）

- 唯一代码改动：`fetchArticleConditionalUnshared` 在 connect 阶段对 5 类瞬断错误重试 1 次（仅 HTTP 段；带取消/超时语义；4xx 与已映射错误不重试）。新增 17 条离线测试（`test/unit-extract-r3.test.mjs`）全过。
- 12 站点前后探针对比（基线 `41d6562` vs R3）：状态码与正文字符数完全一致；`raw.githubusercontent.com` 6033 字符 146ms、`react.dev` 11661 字符 190ms 均首次成功，重试未触发。`github.com/torvalds/linux` 页面在本环境持续不可达（18556ms `WEB_FETCH_TIMEOUT`；curl 5×15s 全超时），两次均如此，属环境限制。未测到线上耗时/成功率差异；重试收益仅限「首次瞬断、重试即成功」的偶发情形。

## 7. 兼容、CI 与测试（`docs/r3-qa.md`）

- 离线套件：306 tests / 286 pass / 0 fail / 20 todo（Node 24.22.3）；Node 22.24.0：306 / 286 / 0 / 20；Node 20.20.2：306 / 283 pass / 0 fail / **3 skipped**（`node:sqlite` 相关，Node 20 无内置 sqlite，按设计降级）+ 20 todo。
- `npm test`、`npm run test:ci`、`npm run test:offline`（`unshare -n` 无网络复跑）、`npm run bench:offline` 可本地一键复现；`scripts/ci-local.mjs` 逐步骤输出。
- `.github/workflows/ci.yml`：push/PR 触发，Node 20/22/24 matrix，独立 `/tmp` 缓存库；**尚未在 GitHub 真实 runner 上跑过**（本机无 GitHub 凭据/未 push），本地等价命令已通过。
- 测试隔离：测试默认使用独立临时缓存库/内存 DB，DNS 打桩默认不触网；离线套件不依赖 Lightpanda/Playwright。
- 20 个 todo 的审计见 `docs/r3-qa.md` §4：8 条已过时/已修复，12 条为确实需要真实网络/浏览器或外部条件的保留项。
- 契约注意：README/`docs/r3-qa.md` 记录了 4xx/5xx 语义的历史矛盾（todo `qa-contract.test.mjs:242`），R3 未改该语义；实际实现为 HTTP 层将 4xx/5xx 作为结果返回（`status` 字段），浏览器降级路径另有边界。

## 8. 真实网络最终实测（`main`，fresh cache，2026-12-19 UTC）

| 查询 | 结果数 | 耗时 | top5 域名 | 备注 |
|---|---|---|---|---|
| 决策树 算法 | 8 | 1390ms | tup.tsinghua.edu.cn / runoob / cloud.tencent / cnblogs / csdn | 中文降级分词合并，结果良好 |
| 决策树 算法 原理 | 8 | 29ms | tup.tsinghua.edu.cn / csdn / cnblogs / tencent / runoob | 同上 |
| 随机森林 算法 | 8 | 186ms | ibm.com / zhihu / csdn / runoob / cnblogs | 良好 |
| 2026 最新 AI 模型 | 8 | 377ms | benchleader / datalearner / zhihu / hvoyai / agicto | 年份处理生效，均为 AI 榜单 |
| site:zhihu.com 决策树 | 2 | 171ms | zhuanlan.zhihu.com ×2 | 主机约束生效 |
| 如何用 Python 实现决策树 | 8 | 165ms | zhihu / dict.revised.moe / baike / hanyuguoxue / baike | **仍 off-topic（遗留）** |
| node.js sqlite DatabaseSync | 7 | 185ms | nodejs.cn / runoob / nodejs.com.cn | 含退化警告；泛化结果 |
| machine learning tutorial | 7 | 166ms | tutorialspoint / geeksforgeeks / w3schools | 正常 |

（`howto-mixed` 与 `en-sqlite` 的 content 警告/降级说明见 `docs/r3-engine.md`、`docs/r3-gate.md`。）

## 9. 遗留问题（按优先级）

1. **混合中英 how-to 查询**（`如何用 Python 实现决策树`）仍返回词典/歌曲页；改写实验被否决；下一步需要查询侧更可靠的意图拆解或换用能正确处理混合 token 的引擎。
2. **英文结果质量**：仅能检测退化并警告；本环境没有第二个可用引擎，无法替换。
3. **雷达/分页**：`m.so.com` 限流且 `pn=2` 未验证；`SO_PAGING_ENABLED=false`；360 桌面仍 302→验证码。
4. **闸门防空列表兜底**：整条回答 off-topic 时恢复原列表（8 条 garbage）；是否改为返回空/显式警告是产品决策。
5. **unique hosts / snippet 覆盖**：R3 未提升（3.75 / 0.7750）；`snippet` 回填仅覆盖部分中文引擎场景。
6. **抓取**：`github.com` 页面在本环境不可达；重试收益未在探针中体现；并发 HTTP+浏览器总预算共享仍为 R2 遗留语义（见 `docs/iteration-report.md` §遗留）。
7. **CI 未在 GitHub runner 验证**；`todo` 20 项保留（其中 8 项已过时，见 `docs/r3-qa.md` §4）。
8. **测试/固定数据**：`docs/r2-quality-report.md` 的若干历史数字与复测有出入，已修正 `react-hooks`；其余数字以本报告和原始 JSON 为准。

## 10. 过程说明

R3 期间多个子代理因上游模型服务异常（`UNKNOWN` / `HTTP 400` / 上下文耗尽 / 空返回）中断：`r3-gate-polish`、`r3-extract`、`r3-query-rewrite` 的代码/测试/报告由 lead 接手完成、补测并提交；`r3-qa-ci`、`r3-rank-tune`、`r3-engine-en` 由子代理完成并经 lead 复核。所有合并、评测、探针与最终测试由 lead 在 `main` 重跑确认。任务板 `task-17..22` 全部完成（17/19/21 由 lead 收尾）。

## 11. 复现命令

```bash
cd /root/DSH/DSHSerchTool
# 离线全量（Node 24）
WEB_SEARCH_CACHE_DB=/tmp/r3-suite.db node --import ./test/setup-cache.mjs --test test/*.test.mjs
# 排名评测（基线 / 终态）
node scripts/eval-ranking-r2.mjs /tmp/main-r2.js   # 基线副本：git show 41d6562:index.js > /tmp/main-r2.js
node scripts/eval-ranking-r2.mjs ./index.js
# 闸门探针
node scripts/r2-relevance-gate-probe.mjs ./index.js
# 真实实测（fresh DB）
WEB_SEARCH_CACHE_DB=/tmp/r3-final-live.db node scripts/live-probes.mjs   # 或自定义探针
# 一键 CI / 离线验证
npm run test:ci
npm run test:offline
```
