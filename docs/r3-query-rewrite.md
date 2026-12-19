> **状态：未合并（rejected）。** 分支 `r3/query-rewrite`（commit `e41105f`）经实测在 Bing 上无收益，未合入 `main`；本文件仅作为负面结果与复现记录保留。`main` 中 `如何用 Python 实现决策树` 仍为遗留问题（见 `docs/r3-gate.md` §6、`docs/r3-report.md` §9）。

# R3 Query Rewrite: how-to sentence-pattern rewrites (R3)

## Goal

Round 3 of the query-rewrite workstream. Rounds 1/2 handled time-deictic, year-only,
weather, word-lookup, and search-operator queries. This round adds a **how-to
sentence-pattern** path: Chinese queries that ask *how to do something* with a tool
and a topic (「如何用 X 实现 Y」) are rewritten to the tool + topic + 教程 form that
Bing/360 answer with tutorial pages instead of dictionary/song pages for the frame word.

## Motivation

Live probes (r2-live-search-probe.json) showed that 2 of 4 tested queries
(「如何用 Python 实现决策树」, 「怎么用 Python 做决策树」) returned 0/8 on-topic
results: the engines answered the frame word 如何/怎么用 with dictionary pages,
song lyrics, or unrelated content instead of the actual tutorial the user wanted.

## Design

### Trigger (`extractHowToRewrite`)

A query triggers when **all** of these hold:

1. It contains Han characters (`\p{Script=Han}`).
2. It is not a weather query (`normalizeWeatherQuery` returns undefined) — weather
   rewrites run first and own their path.
3. No token is a year or time-deictic word (`YEAR_TOKEN_RE`, `TIME_DEICTIC_TOKENS`).
4. No search operators (`site:`, `filetype:`, quoted phrases, `-term`).
5. A **frame** is present as a space-separated token or a 2-token split pair:
   - Fused frames (`HOW_TO_FRAME_RE`): 如何用, 怎么用, 怎么使用, 怎样用, 怎么学,
     如何学, 怎样学, 如何实现, 怎么实现, 怎样实现, 怎么去做, 怎么做, 怎么制作,
     怎么画, 怎么做成.
   - Split frames (`HOW_TO_SPLIT_FRAMES`): 「怎么 用」「怎么 做」「怎么 学」「如何 用」
     「如何 学」— the frame word and the light verb separated by a space.
6. At least 2 content tokens follow the frame (tool + topic, minimum).
7. After stripping frame tokens and fillers (帮我, 请, 一下, 如何, 怎么, 怎样, 什么),
   the remaining tokens yield ≥1 Latin tool word (length ≥ 1) AND ≥1 Han topic word
   (length ≥ 2, not in QUERY_STOPWORDS).

The rewrite result is `<tool> <topic> 教程` with Latin lowercased. If the topic
already contains 教程, it is not appended twice.

### Examples

| Input | Output |
|---|---|
| 如何用 Python 实现决策树 | `python 实现决策树 教程` |
| 怎么用 Python 做决策树 | `python 做决策树 教程` |
| 帮我 怎么 用 Python 实现 神经网络 | `python 实现 神经网络 教程` |
| 怎么用 R 画箱线图 | `r 画箱线图 教程` |
| 如何用 Python 做 决策树 教程 | `python 决策树 教程` |
| 决策树 算法 | *(undefined — no frame)* |
| site:zhihu.com 如何用 Python 实现决策树 | *(undefined — operator)* |
| 2026 最新 AI 模型 | *(undefined — year token)* |
| 怎么用 | *(undefined — no content)* |

### runSearch integration

The rewrite block sits **after** the time-rewrite block and **before** the per-term
degraded-rebuild block, guarded by `rebuilt === undefined && result !== undefined
&& result.sources.length > 0`.

Decision to fire the retry:
- `topicTerms` = the rewrite split into tokens (length ≥ 2).
- `before` = `onTopicCount(result.sources, topicTerms)` over the first 10.
- `onTopicFloor` = `min(3, ceil(judged/2))` where `judged = min(len, 10)`.
- `lowCount` = `len < maxResults && len <= 6`.
- `lowOnTopic` = `before < onTopicFloor`.
- Retry fires if `lowCount || lowOnTopic`.

Merge condition (same as the time-rewrite path):
- `after >= before && after > 0 && diversityAfter >= diversityBefore`.
- On success: `result = { sources: merged, truncated: false, rewrittenFrom: query,
  howToRewritten: howToRewrite }`; the content string gains
  `（句式偏题，已按「<rewrite>」改写重试并合并）`.

### Constants

| Name | Value | Role |
|---|---|---|
| `HOW_TO_FRAME_RE` | fused frames regex | frame detection on single tokens |
| `HOW_TO_SPLIT_FRAMES` | `['怎么 用', …]` | 2-token split-frame detection |
| `HOW_TO_FILLERS` | Set of bare fillers | stripped before extracting tool/topic |
| `TIME_REWRITE_MAX_ON_TOPIC` | 3 | reused floor cap (module-level const) |
| `SUPPLEMENT_BELOW_RESULTS` | 6 | lowCount threshold |

## Tests

`test/unit-query-rewrite-r3.test.mjs` — 10 deterministic tests, all offline:

- Trigger cases: fused frame, split frame, single-char Latin tool.
- 教程 de-duplication.
- Non-triggers: no frame, bare frame, weather, year, operators, non-Han.

Full suite: **242 pass / 0 fail / 20 todo** (baseline 232/20; +10 from R3 file).

Run: `WEB_SEARCH_CACHE_DB=/tmp/r3-qr-suite.db node --test test/*.test.mjs`

## Live probe

`scripts/r3-live-search-probe.mjs` — same harness shape as `r2-live-search-probe.mjs`.
4 queries: 2 how-to (fused + alt), 1 non-how-to (决策树 算法), 1 year-only (2026 最新 AI 模型).

Baseline (HEAD) vs after (modified `index.js`): identical top3 hosts and result
counts. The how-to retry path **fires** in the live code (before=0 < floor=3) but
the merge is conservatively rejected when host diversity drops — by design.

Run: `WEB_SEARCH_CACHE_DB=/tmp/r3-live-search-probe-$$.db node scripts/r3-live-search-probe.mjs out.json`

## Files

- `index.js` — `extractHowToRewrite`, `HOW_TO_FRAME_RE`, `HOW_TO_SPLIT_FRAMES`,
  `HOW_TO_FILLERS`, and the runSearch integration block (~line 5033).
- `test/unit-query-rewrite-r3.test.mjs` — R3 regression tests.
- `scripts/r3-live-search-probe.mjs` — live A/B probe.
- `docs/r3-query-rewrite.md` — this file.
