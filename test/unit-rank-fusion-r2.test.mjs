import './setup-cache.mjs'
/**
 * r2 rank-fusion tests. These exercise the ranking/fusion region of index.js only
 * (fuseByRrf / bm25 / rerank / selectDiverse / mergeRanked / near-duplicate dedupe /
 * recency / snippet shaping) without touching the network, parsers, cache or runSearch.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture } from './fixtures/ranking-r2/candidates.mjs'
import {
  mergeRanked, rerank, fuseByRrf, selectDiverse, bm25Scores, nearDuplicateTitle,
  dedupeNearDuplicates, siteOf, hostOf, isRecencyQuery, extractResultDate,
} from '../index.js'

const src = (url, title, snippet = '') => ({ url, title, snippet })

// ---------------------------------------------------------------------------
// Cross-engine near-duplicate dedupe (the admitted list was not deduped before)
// ---------------------------------------------------------------------------

test('mergeRanked dedupes a same-site near-duplicate across primary and admitted', () => {
  const primary = [src('https://blog.csdn.net/a', '决策树算法原理详解 从入门到实战', '决策树 算法 原理')]
  const admitted = [src('https://bbs.csdn.net/a2', '决策树算法原理详解 从入门到实战 - CSDN博客', '决策树 算法 原理')]
  const merged = mergeRanked(primary, admitted, '决策树 算法 原理', 5)
  assert.equal(merged.length, 1, 'one logical article survives the merge')
})

test('mergeRanked dedupes a canonical-URL duplicate across primary and admitted', () => {
  const primary = [src('https://www.example.com/a', '决策树算法 原理')]
  const admitted = [src('https://example.com/a?utm_source=x', '决策树算法 原理')]
  const merged = mergeRanked(primary, admitted, '决策树 算法', 5)
  assert.equal(merged.length, 1)
})

test('mergeRanked keeps Title 0 and Title 1 distinct (false-positive guard)', () => {
  const primary = [src('https://a.example/0', 'Title 0', '决策树 算法')]
  const admitted = [src('https://b.example/1', 'Title 1', '决策树 算法')]
  const merged = mergeRanked(primary, admitted, '决策树 算法', 5)
  assert.equal(merged.length, 2, 'different numeric suffixes are different pages')
})

test('mergeRanked keeps Release 1.2 and Release 1.3 distinct', () => {
  const primary = [src('https://a.example/12', 'Release 1.2 notes', '决策树 算法')]
  const admitted = [src('https://b.example/13', 'Release 1.3 notes', '决策树 算法')]
  const merged = mergeRanked(primary, admitted, '决策树 算法', 5)
  assert.equal(merged.length, 2)
})

test('dedupeNearDuplicates still folds variants within one list', () => {
  const kept = dedupeNearDuplicates([
    src('https://blog.csdn.net/a', '决策树算法原理详解 从入门到实战', 'x'),
    src('https://blog.csdn.net/a2', '决策树算法原理详解 从入门到实战（1）', 'x'),
    src('https://other.example/a', 'Title 0', 'x'),
    src('https://other.example/b', 'Title 1', 'x'),
  ])
  assert.equal(kept.length, 3)
})

// ---------------------------------------------------------------------------
// Relevance: distinctive-term coverage instead of a single shared generic token
// ---------------------------------------------------------------------------

test('rerank prefers a result covering all distinctive terms over a generic one', () => {
  const lists = [[
    src('https://nodejs.org/fs', 'Node.js File System', 'Node.js fs module documentation'),
    src('https://nodejs.org/sqlite', 'Node.js sqlite DatabaseSync API', 'DatabaseSync sqlite support'),
  ]]
  const ranked = rerank(fuseByRrf(lists), 'Node.js sqlite DatabaseSync')
  assert.equal(ranked[0].source.url, 'https://nodejs.org/sqlite')
})

test('rerank does not boost a 2026-only page for an AI query without recency intent', () => {
  const lists = [[
    src('https://calendar.example/2026', '2026年放假安排', '2026 年 日历'),
    src('https://arxiv.org/ai', 'AI 模型 原理 综述', 'AI 模型 原理'),
  ]]
  const ranked = rerank(fuseByRrf(lists), 'AI 模型 原理')
  assert.equal(ranked[0].source.url, 'https://arxiv.org/ai')
})

test('bm25Scores gives distinctive query terms more weight than common ones', () => {
  const entries = fuseByRrf([[
    src('https://a.example', 'Node.js File System', 'Node.js fs module'),
    src('https://b.example', 'Node.js sqlite DatabaseSync', 'sqlite DatabaseSync guide'),
  ]])
  const scores = bm25Scores(entries, 'Node.js sqlite DatabaseSync')
  assert.ok(scores.get('https://b.example').raw > scores.get('https://a.example').raw)
})

// ---------------------------------------------------------------------------
// Site-constrained diversity
// ---------------------------------------------------------------------------

test('mergeRanked respects explicit site: constraints (no off-domain result in top 3)', () => {
  const primary = [
    src('https://zhuanlan.zhihu.com/p/a', '决策树算法详解', '决策树 原理 知乎'),
    src('https://zhuanlan.zhihu.com/p/b', '决策树入门', '决策树 教程 知乎'),
    src('https://www.zhihu.com/question/c', '如何理解决策树', '决策树 算法 知乎问答'),
    src('https://www.zhihu.com/question/d', '决策树与随机森林', '决策树 知乎'),
  ]
  const admitted = [src('https://www.csdn.net/x', '决策树算法', '决策树')]
  const merged = mergeRanked(primary, admitted, 'site:zhihu.com 决策树', 3)
  assert.equal(merged.length, 3)
  assert.ok(merged.every(s => /(^|\.)zhihu\.com$/.test(hostOf(s))), 'all top-3 from the constrained domain')
})

test('selectDiverse still spreads a free query across domains (regression guard)', () => {
  const ranked = [
    { source: src('https://blog.csdn.net/a', '随机森林', ''), score: 0.99 },
    { source: src('https://bbs.csdn.net/b', '随机森林', ''), score: 0.98 },
    { source: src('https://blog.csdn.net/c', '随机森林', ''), score: 0.97 },
    { source: src('https://geeksforgeeks.org/d', '随机森林', ''), score: 0.93 },
  ]
  const picked = selectDiverse(ranked, 3)
  assert.ok(picked.some(s => siteOf(s) === 'geeksforgeeks.org'))
})

// ---------------------------------------------------------------------------
// Low-value host demotion (gentle, not a hard filter)
// ---------------------------------------------------------------------------

test('rerank demotes a low-value host on a score tie without removing it', () => {
  const lists = [[
    src('https://baike.baidu.com/item/x', '决策树 算法', '决策树 算法 原理'),
    src('https://good.example/x', '决策树 算法', '决策树 算法 原理'),
  ]]
  const ranked = rerank(fuseByRrf(lists), '决策树 算法')
  assert.equal(ranked[0].source.url, 'https://good.example/x')
  assert.ok(ranked.some(e => hostOf(e.source) === 'baike.baidu.com'), 'still present')
})

// ---------------------------------------------------------------------------
// Freshness extraction + recency-intent gate
// ---------------------------------------------------------------------------

test('isRecencyQuery detects explicit recency intent only', () => {
  for (const q of ['最新 AI 模型', '2026 最新 AI 模型', '今天 科技 新闻', '最近 AI 模型', '今年 AI 模型', 'what is new now']) {
    assert.equal(isRecencyQuery(q), true, q)
  }
  for (const q of ['AI 模型 原理', '决策树 算法', 'Node.js sqlite', '2020 AI 模型']) {
    assert.equal(isRecencyQuery(q), false, q)
  }
  assert.equal(isRecencyQuery('AI 模型 2026'), true, 'explicit future year is recency intent')
})

test('extractResultDate parses year, X天前 and 年月日 forms from a source', () => {
  assert.equal(typeof extractResultDate({ title: '2026 最新 AI 模型 发布' }), 'number')
  assert.ok(extractResultDate({ title: '2026 最新 AI 模型' }) > extractResultDate({ title: '2024 模型' }))
  assert.ok(extractResultDate({ snippet: '2天前 发布新模型' }) > 0)
  assert.ok(extractResultDate({ snippet: '2025年12月19日的报道' }) > 0)
  assert.equal(extractResultDate({ title: '没有任何日期的文本' }), undefined)
})

test('recency boost lifts a fresh result only for a recency-intent query', () => {
  const fresh = src('https://ai.example/2026', '2026 最新 AI 模型', '2026年 AI 模型')
  const evergreen = src('https://arxiv.org/ai', 'AI 模型 原理', 'AI 模型 原理')
  const freshFirst = rerank(fuseByRrf([[evergreen, fresh]]), '最新 AI 模型')
  assert.equal(freshFirst[0].source.url, fresh.url)
  const evergreenFirst = rerank(fuseByRrf([[evergreen, fresh]]), 'AI 模型 原理')
  assert.equal(evergreenFirst[0].source.url, evergreen.url)
})

// ---------------------------------------------------------------------------
// Snippet shaping
// ---------------------------------------------------------------------------

test('mergeRanked prefers a meaningful snippet over a title copy', () => {
  const primary = [src('https://a.example', '决策树算法原理', '决策树算法原理')]
  const admitted = [src('https://b.example', '决策树算法原理', '决策树 算法 原理 与实现 详解')]
  const merged = mergeRanked(primary, admitted, '决策树 算法 原理', 2)
  assert.ok(merged.some(s => s.snippet && s.snippet !== s.title), 'a distinct snippet survives')
})

test('mergeRanked keeps the source shape unchanged', () => {
  const merged = mergeRanked([src('https://a.example/x', '决策树 算法', '决策树 算法 原理')], [], '决策树 算法', 1)
  assert.deepEqual(Object.keys(merged[0]).sort(), ['snippet', 'title', 'url'])
})

// ---------------------------------------------------------------------------
// Deterministic fixture metrics: branch must not regress the labelled baseline
// ---------------------------------------------------------------------------

function metrics(mod) {
  const LOW = /(^|\.)(baike\.baidu\.com|zhidao\.baidu\.com|zdict\.net|hanyuguoxue\.com|dict\.cn|dict\.baidu\.com|wikipedia\.org)$/
  const host = (u) => { try { return new URL(u).hostname } catch { return '' } }
  let ndcgSum = 0, p3Sum = 0, dupTotal = 0, lowTotal = 0, hostSum = 0
  const dcg = (gains) => gains.reduce((s, g, i) => s + g / Math.log2(i + 2), 0)
  for (const f of fixture) {
    const engines = [...new Set(f.candidates.map(c => c.engine))]
    const lists = engines.map(e => f.candidates.filter(c => c.engine === e).sort((a, b) => a.rank - b.rank))
    const merged = mod.mergeRanked(
      lists[0].map(s => ({ url: s.url, title: s.title, snippet: s.snippet })),
      (lists[1] ?? []).map(s => ({ url: s.url, title: s.title, snippet: s.snippet })),
      f.query, 5,
    )
    const byUrl = new Map(f.candidates.map(c => [c.url, c]))
    const top5 = merged.slice(0, 5)
    const gains = top5.map(s => byUrl.get(s.url)?.label ?? 0)
    const ideal = f.candidates.map(c => c.label).sort((a, b) => b - a).slice(0, 5)
    ndcgSum += dcg(ideal) > 0 ? dcg(gains) / dcg(ideal) : 0
    p3Sum += top5.slice(0, 3).filter(s => (byUrl.get(s.url)?.label ?? 0) >= 2).length / 3
    const groups = top5.map(s => byUrl.get(s.url)?.group).filter(Boolean)
    dupTotal += groups.length - new Set(groups).size
    lowTotal += top5.slice(0, 3).filter(s => LOW.test(host(s.url))).length
    hostSum += new Set(top5.map(s => host(s.url))).size
  }
  const n = fixture.length
  return { ndcg5: ndcgSum / n, precision3: p3Sum / n, duplicates: dupTotal, lowValueTop3: lowTotal, uniqueHosts: hostSum / n }
}

test('deterministic fixture: branch metrics meet the r2 targets', () => {
  const m = metrics({ mergeRanked })
  console.error('r2 fixture metrics:', JSON.stringify(m))
  // Baseline (main 17675a9) on the same fixture: NDCG@5 0.9122, P@3 0.8333,
  // duplicates 0, low-value hosts in top-3 4, unique hosts 3.81, snippet 0.7875.
  // Targets must be met without regressing the leading quality metrics.
  assert.ok(m.ndcg5 >= 0.9122, `NDCG@5 ${m.ndcg5.toFixed(4)} must not regress below baseline 0.9122`)
  assert.ok(m.precision3 >= 0.8333, `top-3 precision ${m.precision3.toFixed(4)} must not regress below baseline 0.8333`)
  assert.ok(m.duplicates === 0, `duplicate count ${m.duplicates}`)
  assert.ok(m.uniqueHosts >= 3.6, `unique hosts ${m.uniqueHosts.toFixed(2)} must stay near baseline 3.81`)
})
