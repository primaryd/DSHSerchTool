# R3 Relevance Gate: operator-blind topic scoring, `site:` host constraint, work-title guard

Branch `r3/gate-polish`, baseline `round-2` (`41d6562`). Date 2026-12-19 (UTC). All numbers below are measured on this machine.

## 1. What was wrong (R2 residuals)

1. **Operators counted as topic evidence.** `queryTokens('site:zhihu.com 决策树')` yields the operator token `site:zhihu.com`; the gate scored a CSDN page that says `决策树` as on-topic because its URL contains `zhihu`. `filetype:pdf` similarly matched any PDF of the topic.
2. **A run inside a work title counted as the subject.** `电影《天气预报》` is a page about a film whose name is the weather word; the whole-run rule accepted it for `天气预报`.
3. **Non-year single-engine answers were never gated.** `onTopicSource` ran only inside `mergeRanked` (fused lists), so a primary engine's own list could carry word-lookup/song rows. The R2 probe measured 3/53 leaked rows; the general fallback only existed for year queries (`filterYearOnlyResults`).
4. **Word-lookup hosts were under-covered.** 360 mobile returns hanyuguoxue / youdao / iciba / song pages for mixed CN-EN how-to queries; `isWordLookup` listed only a few dictionary hosts.

## 2. Changes (`index.js`)

- `isOperatorToken`, `siteHost`, `sourceMatchesSiteConstraint`, `topicTokens`:
  `onTopicSource` now evaluates only subject tokens (`topicTokens` removes `site:`/`filetype:` tokens; `-term` payloads stay because they are the topic). `site:host` is not part of the topic bar.
- `onTopicSource`: runs are matched against title text *outside* `《…》` spans; a run that appears only inside a `《…》` span of a title that also carries a work marker (`电影|电视剧|小说|漫画|歌曲|专辑|纪录片|动画片|剧集|综艺`) is rejected. The 50 % token-hit bar is unchanged (an earlier "longest token in text" shortcut was measured worse: precision 0.8095/0.9444 vs 0.9444 baseline, so it was not kept).
- `filterOffTopicResults(sources, query)`: general on-topic fallback for all query shapes (mirrors `filterYearOnlyResults`): drops rows that fail `isWordLookup`, the `site:` host check, or `onTopicSource`; **keeps the original list when fewer than two rows would survive** so a query whose entire answer is off-topic is never emptied. Wired in `runSearch` immediately after `filterYearOnlyResults`.
- `isWordLookup`: adds `youdao.com`, `you.com`, `song.netease.com`, `music.163.com`; on `baike.baidu.com` only work/word cue titles are lookups (`歌曲|专辑|演唱|汉语|自然数|数学名词|管理学术语|汉语时间名词|汉语词语` in the gloss), so real encyclopedia articles (`Go（编程语言）`, `决策树（机器学习术语）`) stay on-topic.
- Exports and the probe script updated so the probe measures the live gate (including host check).

## 3. Gate probe (same cases, same updated probe)

`node scripts/r2-relevance-gate-probe.mjs <path-to-index.js>`

| | recall (on-topic kept) | precision (kept are on-topic) | FP | FN |
|---|---|---|---|---|
| R2 baseline `41d6562` | 1.0000 | 0.9444 | 1 | 0 |
| R3 `index.js` | 1.0000 | **1.0000** | 0 | 0 |

- The baseline FP is the `site:zhihu.com 决策树` CSDN row: it passed the text gate before the host constraint was enforced by `filterOffTopicResults`.
- The R2 report's 0.9189 was measured with the older probe/case set; on the updated probe the R2 baseline scores 0.9444. Compare only same-probe numbers.

## 4. Tests

`test/unit-gate-r3.test.mjs` (7 tests, offline): operator tokens excluded from topic evidence; `site:` host matching; work-title run rejection; `filterOffTopicResults` drops word/song rows when ≥2 good rows remain; keeps original list when the whole answer is off-topic; enforces `site:` host; `isWordLookup` baike song/word vs encyclopedia.

`WEB_SEARCH_CACHE_DB=/tmp/r3-gate-suite.db node --test test/*.test.mjs` → **259 tests / 239 pass / 0 fail / 20 todo** (baseline 252/232/20; +7 from the new file).

## 5. Live checks (fresh cache, 2026-12-19 UTC)

| query | count | top3 | filter result |
|---|---|---|---|
| `决策树 算法 原理` | 8 | tup.tsinghua.edu.cn / blog.csdn.net / cloud.tencent.com | 8 kept (all pass gate) |
| `随机森林 算法` | 8 | ibm.com / zhuanlan.zhihu.com / blog.csdn.net | 8 kept |
| `site:zhihu.com 决策树` | 2 | zhuanlan.zhihu.com × 2 | 2 kept, both zhihu |
| `如何用 Python 实现决策树` | 8 | baike.baidu.com(歌曲) / hanyuguoxue.com / zhihu.com(歌词) | 0 pass gate → anti-empty guard restores all 8 |

### Root cause of the python-tree leak (question from lead)

All 8 rows are correctly classified off-topic: baike 如何(2012 张悬歌曲) and baike 如何(汉语词语) are `isWordLookup=true`; hanyuguoxue is `isWordLookup=true`; zhihu 歌词解析, dict.revised.moe, 120ask, youlai, bilibili all score `onTopicSource=false` (topic tokens `如何用/实现/现决/决策/策树/python` hit none). The three songs/lookup rows that "survived" therefore did **not** miss the gate: `filterOffTopicResults` computed `kept = 0 < 2`, so its anti-empty-list guard returned the original 8-row list unchanged. The 8-row answer is a 100 % off-topic engine response (`如何` is tokenized as the dictionary/song word); fixing it needs an engine/query rewrite, not a per-row gate change. Removing the `kept >= 2` guard would return 0 results (`WEB_SEARCH_EMPTY`/fallback) for this query rather than 8 bad ones — left as a product decision.

## 6. Residuals

1. Whole-answer-off-topic queries keep the original list (python-tree and similar mixed CN-EN how-to queries). Gate precision on those is not improved.
2. `isWordLookup` expansion is host/cue based; a legitimate article on a song/music host is always dropped (intended trade-off).
3. The probe's ground truth is hand-labelled and small; `site:` host enforcement is verified by tests and the probe, not by a broad live sweep.
4. Live probes hit m.so.com/Bing with fresh cache; counts vary with rate limits.

## 7. Files

- `index.js`: operator/host/work-span/topic-token helpers, `filterOffTopicResults`, `isWordLookup`, runSearch wiring, exports.
- `test/unit-gate-r3.test.mjs`: new R3 tests.
- `scripts/r2-relevance-gate-probe.mjs`: measures `topicTokens` + `site:` host check (same probe for baseline and R3).
- `docs/r3-gate.md`: this report.
