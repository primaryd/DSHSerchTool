/**
 * Offline, deterministic tests for the round-4 quality evaluation suite.
 *
 * Two halves:
 *   1. the labelled fixture is a valid, stable A/B contract (schema, coverage,
 *      disjoint gold/forbid, non-filler topic terms);
 *   2. the scoring/aggregation functions in scripts/quality-eval-r4.mjs behave
 *      correctly on synthetic result lists.
 *
 * No network, no plugin import, no cache DB.
 */
import './setup-cache.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  QUALITY_QUERIES_R4, CATEGORY_ORDER, CATEGORY_LABELS, FILLER_TERMS, categoryCounts,
} from './fixtures/quality-queries-r4.mjs'
import {
  hostOf, siteOf, hostMatches, isLowValueHost, isOnTopic, goldHitAt, forbidHits,
  onTopicRatio, duplicateRate, duplicateCount, snippetCoverage, topicCoverage,
  freshnessRatio, failureScore, defaultCanonicalUrl, detectEngine, statusLine,
  scoreQuery, mean, median, ratio, aggregate, summarize, worstQueries, formatReport,
  TOP_K, GOLD_K, DEFAULT_DELAY_MS, LOW_VALUE_HOSTS,
} from '../scripts/quality-eval-r4.mjs'

const q = (overrides) => ({
  id: 'x', query: 'x', category: 'zh-general', language: 'zh',
  topicTerms: ['决策树'], goldHosts: [], forbidHosts: [], notes: '',
  ...overrides,
})
const src = (url, title = '', snippet = '') => ({ url, title, snippet })

// ---------------------------------------------------------------------------
// 1. fixture contract
// ---------------------------------------------------------------------------

test('r4 fixture: size is inside the 40–50 contract range', () => {
  assert.ok(QUALITY_QUERIES_R4.length >= 40, `got ${QUALITY_QUERIES_R4.length}`)
  assert.ok(QUALITY_QUERIES_R4.length <= 50, `got ${QUALITY_QUERIES_R4.length}`)
})

test('r4 fixture: ids and query strings are unique', () => {
  const ids = QUALITY_QUERIES_R4.map((e) => e.id)
  assert.equal(new Set(ids).size, ids.length)
  const queries = QUALITY_QUERIES_R4.map((e) => e.query)
  assert.equal(new Set(queries).size, queries.length)
})

test('r4 fixture: every category is present and every category is known', () => {
  const counts = categoryCounts(QUALITY_QUERIES_R4)
  for (const category of CATEGORY_ORDER) {
    assert.ok(counts[category] >= 3, `${category} has ${counts[category]} queries (need >= 3)`)
    assert.ok(CATEGORY_LABELS[category], `missing label for ${category}`)
  }
  for (const entry of QUALITY_QUERIES_R4) {
    assert.ok(CATEGORY_ORDER.includes(entry.category), `${entry.id}: unknown category ${entry.category}`)
  }
  assert.equal(Object.values(counts).reduce((a, b) => a + b, 0), QUALITY_QUERIES_R4.length)
})

test('r4 fixture: schema fields are present and well-typed', () => {
  for (const entry of QUALITY_QUERIES_R4) {
    assert.match(entry.id, /^[a-z0-9]+(-[a-z0-9]+)+$/, `${entry.id}: id shape`)
    assert.equal(typeof entry.query, 'string')
    assert.ok(entry.query.trim().length > 0, `${entry.id}: empty query`)
    assert.ok(['zh', 'mixed', 'en'].includes(entry.language), `${entry.id}: language ${entry.language}`)
    assert.equal(typeof entry.notes, 'string')
    assert.ok(entry.notes.trim().length >= 10, `${entry.id}: notes too short`)
    for (const key of ['topicTerms', 'goldHosts', 'forbidHosts']) {
      assert.ok(Array.isArray(entry[key]), `${entry.id}: ${key} must be an array`)
    }
    assert.ok(entry.goldHosts.length > 0, `${entry.id}: needs at least one gold host`)
  }
})

test('r4 fixture: goldHosts and forbidHosts never overlap (suffix-wise)', () => {
  for (const entry of QUALITY_QUERIES_R4) {
    for (const gold of entry.goldHosts) {
      for (const forbid of entry.forbidHosts) {
        const overlap = hostMatches(gold, forbid) || hostMatches(forbid, gold)
        assert.equal(overlap, false, `${entry.id}: gold ${gold} overlaps forbid ${forbid}`)
      }
    }
  }
})

test('r4 fixture: hosts are bare lower-case hostnames, not URLs or patterns', () => {
  for (const entry of QUALITY_QUERIES_R4) {
    for (const host of [...entry.goldHosts, ...entry.forbidHosts]) {
      assert.match(host, /^[a-z0-9-]+(\.[a-z0-9-]+)+$/, `${entry.id}: host ${host}`)
      assert.ok(!host.includes('/') && !host.includes(':') && !host.startsWith('www.'), `${entry.id}: ${host}`)
    }
  }
})

test('r4 fixture: topicTerms are lower-case, non-empty and not pure filler', () => {
  const filler = new Set(FILLER_TERMS.map((f) => f.toLowerCase()))
  for (const entry of QUALITY_QUERIES_R4) {
    assert.ok(entry.topicTerms.length >= 1, `${entry.id}: no topic terms`)
    for (const term of entry.topicTerms) {
      assert.equal(typeof term, 'string')
      assert.ok(term.trim().length > 0, `${entry.id}: blank topic term`)
      assert.equal(term, term.toLowerCase(), `${entry.id}: topic term ${term} is not lower-case`)
    }
    const specific = entry.topicTerms.filter((t) => !filler.has(t.toLowerCase()))
    assert.ok(specific.length >= 1, `${entry.id}: only filler topic terms (${entry.topicTerms.join(', ')})`)
  }
})

test('r4 fixture: category-specific invariants', () => {
  const byCategory = (c) => QUALITY_QUERIES_R4.filter((e) => e.category === c)
  // site: queries must carry a site constraint and only gold that site.
  for (const entry of byCategory('operator-site')) {
    assert.match(entry.query, /site:\S+/)
    const site = entry.query.match(/site:([^\s]+)/)[1]
    for (const gold of entry.goldHosts) {
      assert.ok(hostMatches(gold, site) || hostMatches(site, gold), `${entry.id}: gold ${gold} is not on ${site}`)
    }
  }
  // Weather-negative queries forbid a live forecast host.
  for (const entry of byCategory('weather-false')) {
    assert.ok(entry.forbidHosts.length > 0, `${entry.id}: needs a forbid host`)
  }
  // Freshness queries mention a year or a recency word.
  for (const entry of byCategory('freshness')) {
    assert.match(entry.query, /20\d{2}|今天|最新|release/i, `${entry.id}: freshness query lacks a time cue`)
  }
  // Navigational queries are about finding an official page.
  for (const entry of byCategory('navigational')) {
    assert.ok(entry.goldHosts.length > 0)
    assert.match(entry.query, /官网|下载|官方|download|网站/i, `${entry.id}: not navigational`)
  }
})

test('r4 fixture: gold hosts for weather-true are forecast/air-quality sites', () => {
  const hosts = QUALITY_QUERIES_R4.filter((e) => e.category === 'weather-true').flatMap((e) => e.goldHosts)
  assert.ok(hosts.length >= 4)
  assert.ok(hosts.some((h) => h === 'weather.com.cn' || h === 'tianqi.com'))
})

// ---------------------------------------------------------------------------
// 2. scoring primitives
// ---------------------------------------------------------------------------

test('hostOf / siteOf / hostMatches', () => {
  assert.equal(hostOf('https://Zhuanlan.ZhiHu.com/p/1'), 'zhuanlan.zhihu.com')
  assert.equal(hostOf('not a url'), '')
  assert.equal(hostOf(undefined), '')
  assert.equal(siteOf('https://blog.csdn.net/a/b'), 'csdn.net')
  // A two-label public suffix is itself the registrable site (www. is kept).
  assert.equal(siteOf('https://www.gov.cn/x'), 'www.gov.cn')
  assert.equal(siteOf('https://nodejs.org/en'), 'nodejs.org')
  assert.equal(siteOf('https://a.b.example.co.uk/x'), 'example.co.uk')
  assert.equal(siteOf('http://127.0.0.1/x'), '127.0.0.1')
  assert.equal(hostMatches('zhuanlan.zhihu.com', 'zhihu.com'), true)
  assert.equal(hostMatches('zhihu.com', 'zhihu.com'), true)
  assert.equal(hostMatches('notzhihu.com', 'zhihu.com'), false)
  assert.equal(hostMatches('', 'zhihu.com'), false)
  assert.equal(hostMatches('x.com', ''), false)
})

test('isLowValueHost matches the plugin demotion list (and only it)', () => {
  assert.equal(isLowValueHost('https://baike.baidu.com/item/决策树'), true)
  assert.equal(isLowValueHost('https://zhidao.baidu.com/q/1'), true)
  assert.equal(isLowValueHost('https://zh.wikipedia.org/wiki/X'), true)
  assert.equal(isLowValueHost('https://zhuanlan.zhihu.com/p/1'), false)
  assert.equal(isLowValueHost('https://dict.youdao.com/x'), false)
  assert.match(LOW_VALUE_HOSTS.source, /baike\\\.baidu\\\.com/)
})

test('isOnTopic: topic term required (R7 semantics); gold host alone no longer sufficient', () => {
  const spec = { goldHosts: ['zhihu.com'], topicTerms: ['决策树'] }
  assert.equal(isOnTopic(src('https://a.com/x', '一文看懂决策树'), spec), true)
  assert.equal(isOnTopic(src('https://a.com/x', '', '决策树 是 一种 分类 模型'), spec), true)
  // The URL text is searched too (decoded, case-insensitive) — for the Latin term.
  assert.equal(isOnTopic(src('https://a.com/Decision-Tree'), { topicTerms: ['decision tree'.replace(' ', '-')] }), true)
  assert.equal(isOnTopic(src('https://a.com/%E5%86%B3%E7%AD%96%E6%A0%91'), spec), true, 'percent-encoded CJK URL')
  assert.equal(isOnTopic(src('https://a.com/decision-tree'), spec), false, 'CJK term is not matched by a Latin path')
  // R7: gold host alone is NO LONGER on-topic — topic term must be present in title/snippet/url.
  assert.equal(isOnTopic(src('https://zhuanlan.zhihu.com/p/1', '随便'), spec), false, 'gold host without topic term is NOT on-topic (R7)')
  assert.equal(isOnTopic(src('https://zhuanlan.zhihu.com/p/1', '决策树入门'), spec), true, 'gold host + topic term IS on-topic (R7)')
  assert.equal(isOnTopic(src('https://a.com/x', '天气预报'), spec), false)
  assert.equal(isOnTopic(src(''), spec), false)
  // Case-insensitive for Latin terms.
  assert.equal(isOnTopic(src('https://a.com/x', 'Decision Tree tutorial'), { topicTerms: ['decision tree'] }), true)
})

test('goldHitAt / forbidHits look only inside the top-k window', () => {
  const spec = { goldHosts: ['zhihu.com'], forbidHosts: ['tianqi.com'] }
  const list = [src('https://a.com/1'), src('https://b.com/2'), src('https://c.com/3'), src('https://zhuanlan.zhihu.com/p/9')]
  assert.equal(goldHitAt(list, spec, 3), false)
  assert.equal(goldHitAt(list, spec, 4), true)
  const bad = [src('https://a.com/1'), src('https://tianqi.com/bj'), src('https://weather.tianqi.com/x')]
  assert.equal(forbidHits(bad, spec, 3), 2)
  assert.equal(forbidHits(bad, spec, 1), 0)
  assert.equal(forbidHits([], spec), 0)
})

test('onTopicRatio over the top 5 (all relevant / all off-topic / empty)', () => {
  const spec = { topicTerms: ['决策树'] }
  const all = Array.from({ length: 6 }, (_, i) => src(`https://a.com/${i}`, '决策树 教程'))
  assert.equal(onTopicRatio(all, spec), 1, 'only the top 5 count')
  assert.equal(onTopicRatio(all.slice(0, 3), spec), 1)
  const none = Array.from({ length: 5 }, (_, i) => src(`https://a.com/${i}`, '天气预报'))
  assert.equal(onTopicRatio(none, spec), 0)
  assert.equal(onTopicRatio([], spec), 0)
  // A relevant result at rank 6 does not lift the top-5 ratio.
  const tail = [...none, src('https://z.com/1', '决策树')]
  assert.equal(onTopicRatio(tail, spec), 0)
  // An empty result set has no on-topic share.
  assert.equal(onTopicRatio([src(''), src('')], { topicTerms: [] }), 0)
  assert.equal(isOnTopic({}, { topicTerms: ['决策树'] }), false)
})

test('duplicateRate / duplicateCount: canonical URL and site+title duplicates', () => {
  const sameUrl = [
    src('https://a.com/1', 'A'), src('https://www.a.com/1/', 'A'), src('https://b.com/2', 'B'),
  ]
  assert.equal(duplicateRate(sameUrl), 1 / 3)
  assert.equal(duplicateCount(sameUrl), 1)
  // Tracking params and scheme are ignored.
  assert.equal(defaultCanonicalUrl('https://a.com/x/?utm_source=y&b=2&a=1'), 'a.com/x?a=1&b=2')
  assert.equal(defaultCanonicalUrl('http://www.A.com/x'), 'a.com/x')
  // Same title on the same site counts as a duplicate even with a different URL.
  const sameTitle = [src('https://a.com/1', 'Same'), src('https://a.com/2', 'same')]
  assert.equal(duplicateRate(sameTitle), 0.5)
  // Different titles on different sites do not.
  assert.equal(duplicateRate([src('https://a.com/1', 'A'), src('https://b.com/2', 'B')]), 0)
  assert.equal(duplicateRate([]), 0)
  assert.equal(duplicateRate([src('https://a.com/1', 'A')]), 0)
})

test('snippetCoverage counts only informative snippets', () => {
  const list = [src('https://a.com/1', 'T', 'a real snippet'), src('https://a.com/2', 'T', 'T'), src('https://a.com/3', 'T', ''), src('https://a.com/4', 'T', '   ')]
  assert.equal(snippetCoverage(list), 0.25)
  assert.equal(snippetCoverage([src('https://a.com/1', 'T', 's')]), 1)
  assert.equal(snippetCoverage([]), 0)
})

test('topicCoverage: share of the query topic terms that any top-5 result mentions', () => {
  const spec = { topicTerms: ['决策树', '随机森林', 'sklearn'] }
  const list = [src('https://a.com/1', '决策树 与 随机森林')]
  assert.equal(topicCoverage(list, spec), 2 / 3)
  assert.equal(topicCoverage([], spec), 0)
  assert.equal(topicCoverage(list, { topicTerms: [] }), 0)
})

test('freshnessRatio: year-bounded queries, undated results are neutral', () => {
  const now = Date.UTC(2026, 11, 20)
  const spec = { year: 2026 }
  assert.equal(freshnessRatio([src('https://a.com/1', 'x', '2026 榜单')], spec, 5, now), 1)
  assert.equal(freshnessRatio([src('https://a.com/1', 'x', '2019 榜单')], spec, 5, now), 0)
  assert.equal(freshnessRatio([src('https://a.com/1', 'x', 'no date')], spec, 5, now), 1)
  assert.equal(freshnessRatio([src('https://a.com/1', 'x', '2026'), src('https://a.com/2', 'x', '2015')], spec, 5, now), 0.5)
  assert.equal(freshnessRatio([], spec, 5, now), 0)
  assert.equal(freshnessRatio([src('https://a.com/1', 'x')], { topicTerms: [] }), null, 'no year constraint → null')
})

test('failureScore: bounded, worst for empty/error, good above bad', () => {
  const good = { count: 8, onTopicAt5: 1, duplicateRate: 0, goldHitAt3: true, forbidHits: 0, top3: [{ onTopic: true, lowValue: false }] }
  const bad = { count: 8, onTopicAt5: 0, duplicateRate: 0.5, goldHitAt3: false, top3: [{ onTopic: false, lowValue: true }, { onTopic: false, lowValue: false }, { onTopic: false, lowValue: false }] }
  assert.equal(failureScore({ count: 0 }), 1)
  assert.equal(failureScore({ count: 5, error: 'boom' }), 1)
  assert.ok(failureScore(bad) > failureScore(good))
  assert.equal(failureScore(good), 0, 'a perfect record scores 0')
  assert.equal(failureScore({ count: 5, onTopicAt5: 1, duplicateRate: 0, goldHitAt3: false, top3: [] }), 0.1, 'a missed gold is a small penalty')
  for (const record of [good, bad, { count: 3, onTopicAt5: 0.4, duplicateRate: 0.2, top3: [] }]) {
    const score = failureScore(record)
    assert.ok(score >= 0 && score <= 1, `${score} out of range`)
  }
})

test('detectEngine: status line, host corroboration, fallback markers', () => {
  const bing = detectEngine('本地搜索（HTTP）通过 Bing 搜索「决策树」', [src('https://cn.bing.com/search?q=x')])
  assert.equal(bing.engine, 'bing')
  assert.equal(bing.hostEngine, 'bing')
  assert.equal(bing.fallback, false)

  const so = detectEngine('本地搜索（HTTP）通过 360 搜索「决策树」', [src('https://m.so.com/s?q=x')])
  assert.equal(so.engine, '360')
  assert.equal(so.hostEngine, '360')

  const fb = detectEngine('本地搜索（HTTP）通过 Bing 搜索「事件循环 原理」（已切换到备选引擎）。', [src('https://www.runoob.com/x')])
  assert.equal(fb.engine, 'bing')
  assert.equal(fb.fallback, true)
  assert.ok(fb.markers.includes('fallback'))

  const drift = detectEngine('通过 Bing 搜索「q」（引擎未真正命中该查询的具体词，结果偏向该查询的通用词，准确性存疑）。', [])
  assert.equal(drift.engine, 'bing')
  assert.ok(drift.markers.includes('no-exact-hit'))
  assert.ok(drift.markers.includes('generic-drift'))

  const hostOnly = detectEngine('', [src('https://cn.bing.com/search?q=x')])
  assert.equal(hostOnly.engine, 'bing', 'hosts corroborate when the status line is absent')
  assert.equal(detectEngine('', []).engine, 'unknown')
})

test('statusLine collapses whitespace and truncates', () => {
  assert.equal(statusLine('a\n\n  b'), 'a b')
  assert.equal(statusLine(undefined), '')
  assert.equal(statusLine('x'.repeat(400)).length, 300)
})

// ---------------------------------------------------------------------------
// 3. per-query scoring and aggregation
// ---------------------------------------------------------------------------

const specA = q({
  id: 'a', query: '决策树', topicTerms: ['决策树'],
  goldHosts: ['zhihu.com'], forbidHosts: ['tianqi.com'],
})

test('scoreQuery: a fully relevant synthetic run scores perfectly', () => {
  // Distinct titles/urls: identical titles on one site would be flagged as duplicates.
  const sources = Array.from({ length: 5 }, (_, i) => src(`https://zhihu.com/p/${i}`, `决策树 详解 ${i}`, '正文 决策树 讲解'))
  const record = scoreQuery(specA, { sources, content: '本地搜索（HTTP）通过 Bing 搜索「决策树」' }, 1234)
  assert.equal(record.id, 'a')
  assert.equal(record.count, 5)
  assert.equal(record.onTopicAt5, 1)
  assert.equal(record.goldHitAt3, true)
  assert.equal(record.forbidHits, 0)
  assert.equal(record.uniqueHosts, 1)
  assert.equal(record.duplicateRate, 0)
  assert.equal(record.snippetCoverage, 1)
  assert.equal(record.topicCoverage, 1)
  assert.equal(record.failureScore, 0)
  assert.equal(record.latencyMs, 1234)
  assert.equal(record.engine.engine, 'bing')
  assert.equal(record.top5.length, 5)
  assert.equal(record.top3.length, 3)
})

test('scoreQuery: an all off-topic run with a forbid hit scores badly', () => {
  const sources = [src('https://tianqi.com/bj', '北京天气', '晴'), src('https://a.com/2', '天气预报'), src('https://b.com/3', '气温')]
  const record = scoreQuery(specA, { sources, content: '通过 Bing 搜索「决策树」' })
  assert.equal(record.onTopicAt5, 0)
  assert.equal(record.goldHitAt3, false)
  assert.equal(record.forbidHits, 1)
  assert.ok(record.failureScore > 0.7)
})

test('scoreQuery: duplicate URLs and low-value hosts are reported', () => {
  const sources = [
    src('https://baike.baidu.com/item/决策树', '决策树', '词条'),
    src('https://baike.baidu.com/item/决策树?utm_source=x', '决策树', '词条'),
    src('https://zhihu.com/p/1', '决策树', '讲解'),
  ]
  const record = scoreQuery(specA, { sources, content: '' })
  assert.equal(record.duplicateCount, 1)
  assert.equal(Number(record.duplicateRate.toFixed(4)), 0.3333)
  assert.equal(record.lowValueAt3, 2)
  assert.equal(record.lowValueAt5, 2)
  assert.equal(record.uniqueHosts, 2)
})

test('scoreQuery: provider errors are captured, not thrown', () => {
  const record = scoreQuery(specA, { sources: [], content: '', error: new Error('WEB_SEARCH_TIMEOUT: took too long') }, 9000)
  assert.equal(record.error, 'WEB_SEARCH_TIMEOUT: took too long')
  assert.equal(record.count, 0)
  assert.equal(record.failureScore, 1)
  assert.equal(record.onTopicAt5, 0)
  assert.equal(record.goldHitAt3, false)
})

test('scoreQuery: empty result set is handled without NaN', () => {
  const record = scoreQuery(specA, { sources: [], content: '' })
  for (const key of ['onTopicAt5', 'duplicateRate', 'snippetCoverage', 'topicCoverage', 'failureScore']) {
    assert.equal(Number.isFinite(record[key]), true, `${key} is ${record[key]}`)
  }
  assert.equal(record.count, 0)
})

test('mean / median / ratio are null-safe and ignore non-numbers', () => {
  const rows = [{ v: 1 }, { v: 3 }, { v: null }, { v: undefined }, { v: Number.NaN }]
  assert.equal(mean(rows, 'v'), 2)
  assert.equal(median(rows, 'v'), 2)
  assert.equal(median([{ v: 1 }, { v: 2 }, { v: 3 }, { v: 4 }], 'v'), 2.5)
  assert.equal(mean([], 'v'), null)
  assert.equal(median([], 'v'), null)
  assert.equal(ratio(1, 4), 0.25)
  assert.equal(ratio(0, 0), null)
  assert.equal(ratio(3, 0), null)
})

const record = (overrides) => ({
  id: 'x', query: 'q', category: 'en', latencyMs: 1000, error: null, count: 5,
  onTopicAt5: 1, onTopicCount5: 5, goldHitAt3: true, forbidHits: 0,
  lowValueAt3: 0, uniqueHosts: 5, duplicateRate: 0, duplicateCount: 0,
  snippetCoverage: 1, topicCoverage: 1, freshness: null, failureScore: 0,
  top3: [{ onTopic: true, lowValue: false }], engine: { engine: 'bing', fallback: false },
  ...overrides,
})

test('aggregate: rates, totals and engine counts over a mixed set', () => {
  const rows = [
    record({ id: 'a', category: 'en', latencyMs: 1000 }),
    record({ id: 'b', category: 'en', latencyMs: 3000, onTopicAt5: 0.6, onTopicCount5: 3, goldHitAt3: false, forbidHits: 2, lowValueAt3: 1, duplicateRate: 0.2, duplicateCount: 1, count: 5, failureScore: 0.5 }),
    record({ id: 'c', category: 'zh-general', latencyMs: 2000, error: 'boom', count: 0, onTopicAt5: 0, onTopicCount5: 0, goldHitAt3: false, failureScore: 1, engine: { engine: 'bing', fallback: true } }),
  ]
  const agg = aggregate(rows)
  assert.equal(agg.queries, 3)
  assert.equal(agg.errors, 1)
  assert.equal(agg.queriesWithResults, 2)
  assert.equal(agg.emptyRate, Number((1 / 3).toFixed(4)))
  assert.equal(agg.onTopicAt5, Number(((1 + 0.6 + 0) / 3).toFixed(4)))
  assert.equal(agg.onTopicResultsShare, Number((4 / 5).toFixed(4)), 'the failed query contributes no results to the share')
  assert.equal(agg.goldHitAt3Rate, Number((1 / 3).toFixed(4)), 'only record a hit its gold host in the top 3')
  assert.equal(agg.forbidHits, 2)
  assert.equal(agg.forbidQueryRate, Number((1 / 3).toFixed(4)), 'one of three queries had a forbid hit')
  assert.equal(agg.lowValueAt3Total, 1)
  assert.equal(agg.duplicateTotal, 1)
  assert.equal(agg.latencyMeanMs, 2000)
  assert.equal(agg.latencyMedianMs, 2000)
  assert.equal(agg.engineCounts.bing, 3)
  assert.equal(agg.fallbackRate, Number((1 / 3).toFixed(4)))
  assert.equal(agg.freshnessRate, null)
})

test('aggregate: empty input yields a zero row without NaN', () => {
  const agg = aggregate([])
  assert.equal(agg.queries, 0)
  assert.equal(aggregate(undefined).queries, 0)
})

test('summarize: per-category blocks follow CATEGORY_ORDER and include overall', () => {
  const rows = [
    record({ id: 'a', category: 'en' }),
    record({ id: 'b', category: 'en', goldHitAt3: false }),
    record({ id: 'c', category: 'weather-true' }),
    record({ id: 'd', category: 'unknown-cat' }),
  ]
  const summary = summarize(rows)
  const keys = Object.keys(summary.byCategory)
  assert.deepEqual(keys.slice(0, 2), ['en', 'weather-true'], 'ordered by CATEGORY_ORDER')
  assert.ok(keys.includes('unknown-cat'), 'unknown categories are still reported')
  assert.equal(summary.byCategory.en.queries, 2)
  assert.equal(summary.byCategory.en.goldHitAt3Rate, 0.5)
  assert.equal(summary.overall.queries, 4)
  assert.ok(Array.isArray(summary.worst))
})

test('worstQueries: sorted by failure score, ties broken by latency, capped', () => {
  const rows = [
    record({ id: 'good', failureScore: 0, latencyMs: 100 }),
    record({ id: 'worst', failureScore: 0.9, latencyMs: 100 }),
    record({ id: 'mid-slow', failureScore: 0.5, latencyMs: 9000 }),
    record({ id: 'mid-fast', failureScore: 0.5, latencyMs: 10 }),
  ]
  const worst = worstQueries(rows, 3)
  assert.equal(worst.length, 3)
  assert.deepEqual(worst.map((w) => w.id), ['worst', 'mid-slow', 'mid-fast'])
  assert.equal(worst[0].failureScore, 0.9)
  assert.equal(worstQueries(rows, 10).length, 4)
  assert.deepEqual(worstQueries([], 10), [])
})

test('formatReport renders every category plus the total and the worst block', () => {
  const rows = [
    record({ id: 'a', category: 'en' }),
    record({ id: 'b', category: 'weather-true', failureScore: 0.8, onTopicAt5: 0, goldHitAt3: false }),
  ]
  const text = formatReport(summarize(rows))
  assert.match(text, /^category/)
  assert.match(text, /\bTOTAL\b/)
  assert.match(text, /weather-true/)
  assert.match(text, /worst queries/)
  assert.match(text, /100\.0%/, 'perfect rates render as percentages')
})

test('constants stay aligned with the plugin contract', () => {
  assert.equal(TOP_K, 5)
  assert.equal(GOLD_K, 3)
  assert.equal(DEFAULT_DELAY_MS, 4000)
  assert.ok(DEFAULT_DELAY_MS >= 4000, '360 window needs >= 4 s spacing')
})

test('end-to-end: fixture spec + synthetic run → record → summary is finite', () => {
  const entry = QUALITY_QUERIES_R4.find((e) => e.id === 'weather-false-child-movie')
  const sources = [
    src('https://movie.douban.com/subject/1/', '天气之子 - 豆瓣电影', '新海诚 电影'),
    src('https://baike.baidu.com/item/天气之子', '天气之子', '动画电影'),
    src('https://tianqi.com/bj', '北京天气', '晴 3℃'),
  ]
  const rec = scoreQuery(entry, { sources, content: '通过 Bing 搜索「天气之子 电影」' })
  assert.equal(rec.onTopicAt5, Number((2 / 3).toFixed(4)))
  assert.equal(rec.goldHitAt3, true)
  assert.equal(rec.forbidHits, 1, 'the forecast page is a forbid hit')
  assert.ok(rec.failureScore > 0 && rec.failureScore <= 1)
  const summary = summarize([rec])
  assert.equal(summary.overall.forbidHits, 1)
  assert.equal(summary.worst[0].id, 'weather-false-child-movie')
})
