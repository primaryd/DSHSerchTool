import './setup-cache.mjs'
/**
 * r3 rank-tuning tests.
 *
 * These cover the three changes in commit 23385fb and the properties they must not
 * break, without touching the network, parsers, cache or runSearch:
 *   1. year-granular recency (freshnessOf) — a bare `2026` is current all year;
 *   2. the low-value host multiplier in rerank;
 *   3. mergeRanked keeping duplicates at 0, diversity up and weather-gate stable.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture } from './fixtures/ranking-r2/candidates.mjs'
import {
  mergeRanked, rerank, fuseByRrf, freshnessOf, bareYearOf, extractResultDate,
  hostOf, LOW_VALUE_HOST_FACTOR,
} from '../index.js'

const src = (url, title, snippet = '') => ({ url, title, snippet })

// ---------------------------------------------------------------------------
// Year-granular recency
// ---------------------------------------------------------------------------

// A fixed clock: every freshness assertion below is relative to this instant, so the
// suite cannot change meaning when the real date moves past a year boundary.
const NOW = Date.UTC(2026, 11, 19) // 2026-12-19

test('freshnessOf: a bare current year is current all year, not 1 January', () => {
  const page = src('https://a.example/x', '今天 科技 新闻 汇总', '2026年今天 科技 新闻')
  assert.equal(freshnessOf(page, NOW), 1, '2026 in December 2026 is still current')
  // The 1 January stamp that extractResultDate returns is what used to be used, and it
  // reads as 352 days old at this instant — the bug the year-granular rule fixes.
  assert.ok((NOW - extractResultDate(page)) / 86400000 > 300)
})

test('freshnessOf: last year is demoted but kept, two or more years ago is 0', () => {
  assert.equal(freshnessOf(src('https://a.example/y', 'x', '2025年 盘点'), NOW), 0.5)
  assert.equal(freshnessOf(src('https://a.example/z', 'x', '2024年 盘点'), NOW), 0)
  assert.equal(freshnessOf(src('https://a.example/z', 'x', '2020年 科技 新闻'), NOW), 0)
})

test('freshnessOf: an undated page is neutral (null), never penalised', () => {
  assert.equal(freshnessOf(src('https://a.example/n', '科技 新闻 早报'), NOW), null)
})

test('freshnessOf: month/day and relative dates keep day precision', () => {
  const yesterday = freshnessOf(src('https://a.example/d', 'x', '2026年12月18日 发布'), NOW)
  assert.ok(yesterday > 0.99 && yesterday < 1, `one day old reads as current, got ${yesterday}`)
  const weekAgo = freshnessOf(src('https://a.example/w', 'x', '7天前 发布'), NOW)
  assert.ok(weekAgo > 0.9 && weekAgo < 1, `7 days ago stays near current, got ${weekAgo}`)
  // A full date is judged on the day, not by its year alone: 2025-12-18 is ~1 year old.
  const lastYear = freshnessOf(src('https://a.example/l', 'x', '2025年12月18日 发布'), NOW)
  assert.ok(lastYear < 0.1, `2025-12-18 is ~1 year old, got ${lastYear}`)
})

test('bareYearOf reads only a bare 20YY, not a full date', () => {
  assert.equal(bareYearOf(src('https://a.example/b', 'x', '2026年')), 2026)
  assert.equal(bareYearOf(src('https://a.example/b', 'x', '2026年12月18日')), 2026)
  assert.equal(bareYearOf(src('https://a.example/b', 'x', '没有年份')), undefined)
})

test('a recency query ranks this year above last year above 2020', () => {
  const list = [
    src('https://a.example/old', '科技 新闻 2020', '2020年 科技 新闻'),
    src('https://b.example/last', '科技 新闻 2025', '2025年 科技 新闻'),
    src('https://c.example/now', '科技 新闻 汇总', '2026年今天 科技 新闻'),
  ]
  const ranked = rerank(fuseByRrf([list]), '今天 科技 新闻')
  assert.deepEqual(ranked.map(r => r.source.url), [
    'https://c.example/now',
    'https://b.example/last',
    'https://a.example/old',
  ])
})

test('a non-recency query gets no freshness factor at all', () => {
  const list = [
    src('https://a.example/2026', 'AI 模型 原理 2026', '2026 最新 AI 模型'),
    src('https://b.example/evergreen', 'AI 模型 原理 综述', 'AI 模型 原理 论文'),
  ]
  const ranked = rerank(fuseByRrf([list]), 'AI 模型 原理')
  for (const item of ranked) assert.equal(item.freshness, null)
})

// ---------------------------------------------------------------------------
// Low-value host multiplier
// ---------------------------------------------------------------------------

test('the low-value factor is a multiplier, not a flat subtraction', () => {
  assert.ok(LOW_VALUE_HOST_FACTOR > 0 && LOW_VALUE_HOST_FACTOR < 1)
})

test('rerank puts a primary source above an equal-quality low-value host', () => {
  // Same text, same fused position: only the host differs. A flat -0.04 penalty could be
  // cancelled by the +0.25 coverage term; the multiplier cannot.
  const title = '决策树 算法 原理'
  const snippet = '决策树 算法 原理 与实现'
  const list = [
    src('https://baike.baidu.com/item/x', title, snippet),
    src('https://www.jianshu.com/p/x', title, snippet),
  ]
  const ranked = rerank(fuseByRrf([list]), '决策树 算法 原理')
  assert.equal(ranked[0].source.url, 'https://www.jianshu.com/p/x')
  assert.ok(ranked[0].score > ranked[1].score)
})

test('the low-value host is demoted but still returned, never dropped', () => {
  const title = '决策树 算法 原理'
  const list = [
    src('https://baike.baidu.com/item/x', title, title),
    src('https://www.jianshu.com/p/x', title, title),
  ]
  const merged = mergeRanked(list, [], '决策树 算法 原理', 5)
  assert.equal(merged.length, 2)
  assert.ok(merged.some(s => hostOf(s) === 'baike.baidu.com'))
})

// ---------------------------------------------------------------------------
// Fixture metrics: duplicates 0, diversity, and the protected queries
// ---------------------------------------------------------------------------

function runFixture() {
  const LOW = /(^|\.)(baike\.baidu\.com|zhidao\.baidu\.com|zdict\.net|hanyuguoxue\.com|dict\.cn|dict\.baidu\.com|wikipedia\.org)$/
  const host = (u) => { try { return new URL(u).hostname } catch { return '' } }
  const dcg = (gains) => gains.reduce((s, g, i) => s + g / Math.log2(i + 2), 0)
  const byId = new Map()
  let ndcgSum = 0, p3Sum = 0, dupTotal = 0, lowTotal = 0, hostSum = 0
  for (const f of fixture) {
    const engines = [...new Set(f.candidates.map(c => c.engine))]
    const lists = engines.map(e => f.candidates.filter(c => c.engine === e).sort((a, b) => a.rank - b.rank))
    const merged = mergeRanked(
      lists[0].map(s => ({ url: s.url, title: s.title, snippet: s.snippet })),
      (lists[1] ?? []).map(s => ({ url: s.url, title: s.title, snippet: s.snippet })),
      f.query, 5,
    )
    const byUrl = new Map(f.candidates.map(c => [c.url, c]))
    const top5 = merged.slice(0, 5)
    const gains = top5.map(s => byUrl.get(s.url)?.label ?? 0)
    const ideal = f.candidates.map(c => c.label).sort((a, b) => b - a).slice(0, 5)
    const ndcg = dcg(ideal) > 0 ? dcg(gains) / dcg(ideal) : 0
    const p3 = top5.slice(0, 3).filter(s => (byUrl.get(s.url)?.label ?? 0) >= 2).length / 3
    const groups = top5.map(s => byUrl.get(s.url)?.group).filter(Boolean)
    const dup = groups.length - new Set(groups).size
    const low = top5.slice(0, 3).filter(s => LOW.test(host(s.url))).length
    const hosts = new Set(top5.map(s => host(s.url))).size
    ndcgSum += ndcg; p3Sum += p3; dupTotal += dup; lowTotal += low; hostSum += hosts
    byId.set(f.id, { ndcg, p3, dup, low, hosts, order: groups })
  }
  const n = fixture.length
  return {
    ndcg5: ndcgSum / n, precision3: p3Sum / n, duplicates: dupTotal,
    lowValueTop3: lowTotal, uniqueHosts: hostSum / n, byId,
  }
}

const metrics = runFixture()

test('fixture: NDCG@5 and P@3 beat the r2 baseline and duplicates stay 0', () => {
  // Round-1 baseline 17675a9 on this fixture: NDCG@5 0.9122, P@3 0.8333, dup 0,
  // low-value top-3 3. r2 (41d6562) reached 0.9205 / 0.8542 / 0 / 3.
  assert.ok(metrics.ndcg5 >= 0.9205, `NDCG@5 ${metrics.ndcg5.toFixed(4)} must not regress below r2 0.9205`)
  assert.ok(metrics.precision3 >= 0.8542, `P@3 ${metrics.precision3.toFixed(4)} must not regress below r2 0.8542`)
  assert.equal(metrics.duplicates, 0, 'no logical group may appear twice in a top 5')
  assert.ok(metrics.lowValueTop3 <= 3, `low-value hosts in top 3: ${metrics.lowValueTop3}`)
})

test('fixture: the tree-algo answer leads with a topic article, not an aggregator', () => {
  // r2 led this query with blog.csdn.net and put 百度百科 at rank 2 (NDCG 0.7204).
  const { order } = metrics.byId.get('tree-algo')
  assert.ok(order[0] === 'zhihu-tree' || order[0] === 'jianshu-tree', `top-1 was ${order[0]}`)
  assert.ok(metrics.byId.get('tree-algo').ndcg > 0.7204)
})

test('fixture: weather-gate is unchanged at 1.0 (regression guard)', () => {
  const gate = metrics.byId.get('weather-gate')
  assert.equal(gate.ndcg, 1, 'weather-gate NDCG@5 must stay 1.0')
})

test('fixture: site-zhihu keeps its constrained-domain answer', () => {
  const zhihu = metrics.byId.get('site-zhihu')
  assert.equal(zhihu.p3, 1, 'site-zhihu P@3 must stay 1.0')
  assert.ok(Math.abs(zhihu.ndcg - 0.9397) < 1e-3, `site-zhihu NDCG ${zhihu.ndcg.toFixed(4)}`)
})

test('fixture: react-hooks is unchanged from r2 head 41d6562', () => {
  // r2 head scores this query 0.9299 (P@3 1.000); the r2 report's "1.0000" line refers to
  // an earlier state and does not reproduce at 41d6562. Pin the value that does.
  const hooks = metrics.byId.get('react-hooks')
  assert.ok(Math.abs(hooks.ndcg - 0.9299) < 1e-3, `react-hooks NDCG ${hooks.ndcg.toFixed(4)}`)
  assert.equal(hooks.p3, 1)
})

test('fixture: unique hosts stay near the baseline (no diversity collapse)', () => {
  // r2 3.75, round-1 baseline 3.81. Diversity is not made worse by the rerank changes.
  assert.ok(metrics.uniqueHosts >= 3.6, `unique hosts ${metrics.uniqueHosts.toFixed(2)}`)
})
