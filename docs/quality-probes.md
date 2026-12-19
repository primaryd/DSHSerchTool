# Quality-ranker before/after evidence

Baseline: `7cbc45b` (extracted to `/tmp/baseline-index.mjs`).
Worktree: `feat/quality-ranker` with the ranking fixes in this branch.
Both probes used fresh isolated SQLite cache files and the same live Bing/360
HTTP path. Command shape:

```sh
WEB_SEARCH_CACHE_DB=/tmp/<name>.db PROBE_MODULE=<module> node /tmp/probe.mjs
```

`probe.mjs` calls `runSearch(q, 5, 12000, undefined)` for each query and prints
the first three result titles.

## Results

| Query | Baseline (first 3 titles) | Worktree (first 3 titles) |
|---|---|---|
| 温度传感器 原理 | 天气传感器的预测… / 天气传感器 (Weather Detector) / 气象传感器 | 温度传感器原理与诊断_哔哩哔哩 / 温度传感器原理不懂？看这一文就够了 / 温度传感器工作原理 - 仪器网 |
| 决策树 算法 原理 | 机器学习经典算法:决策树原理详解 / 决策树算法的原理是什么样的? / 决策树 - 清华大学出版社 | (unchanged, same three) |
| 长沙明日天气 | 长沙天气预报一周 / 长沙7天天气预报 / 长沙 天气预报15天 | 长沙7天天气预报 / 长沙天气预报一周 / 长沙 天气预报15天 (rewritten to `长沙天气`, same source set) |
| node.js sqlite DatabaseSync example | Node.js 教程 | 菜鸟教程 / Node.js 中文网 / Node.js — 在任何地方运行 JavaScript | (unchanged — generic Node.js pages; Bing localization is engine-adapters' scope) |
| 天气预报 谁发明的 | 谁发明了天气预报? / 天气预报是谁发明的? (n=2) | 谁发明了天气预报? / 天气预报是谁发明出来的 / 临海天气预报… (n=5) |
| 2026年12月 新规施行 | 2026年12月 新规 施行的最新相关消息 / 12月起,这些新规… / 2026年12月将施行的税收新规… | (unchanged, same three) |

## Interpretation

- **Primary bug fixed**: `温度传感器 原理` no longer rewrites to `传感器天气`;
  the baseline's "天气传感器" weather-sensor pages are replaced by genuine
  temperature-sensor-principle results. All eight research-query negatives in
  `test/unit-quality.test.mjs` lock this in.
- **Weather positives still work**: `长沙明日天气` is normalized to `长沙天气`
  and returns the same weather sources; no per-term rebuild after the rewrite
  (`isSingleTermRebuild` guard).
- **English generic results unchanged**: the `DatabaseSync` query still returns
  generic Node.js pages from Bing. That is the Bing-localization issue owned by
  engine-adapters (task-2), out of this workstream's scope.
- **Residual**: `天气预报 谁发明的` gains a fifth, off-topic 临海天气预报 row from
  the 360 widen step; the on-topic answers still lead. Tightening the widen
  filter would be a cross-cutting change beyond the ranking scope.
