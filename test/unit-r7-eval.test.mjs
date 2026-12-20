import './setup-cache.mjs'
/**
 * Unit tests for the R7 evaluation caliber and the R7 fixture.
 *
 * Run: node test/unit-r7-eval.test.mjs
 * Exit 0 = all pass, 1 = at least one failure.
 */

import assert from 'node:assert/strict'
import {
  isOnTopic,
  matchedTopicTerms,
  goldHostHitAt,
  goldHitAtTopic,
  lowConfidenceSignaled,
  lowConfidenceMarkers,
  judgeCanaryWindow,
  failureScore,
  effectiveTopicTerms,
  FILLER_TERM_SET,
  LOW_CONFIDENCE_PATTERNS,
  CANARY_PROBES,
  aggregate,
  scoreQuery,
} from '../scripts/quality-eval-r4.mjs'
import {
  QUALITY_QUERIES,
  CATEGORY_ORDER_R7,
  FILLER_TERMS_R7,
} from '../test/fixtures/quality-queries-r7.mjs'
import { QUALITY_QUERIES_R4, CATEGORY_ORDER as R4_ORDER } from '../test/fixtures/quality-queries-r4.mjs'

let passed = 0
let failed = 0
const failures = []

async function t(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (error) {
    failed++
    failures.push({ name, error })
    console.log(`  FAIL  ${name}\n        ${error.message}`)
  }
}

// ---------------------------------------------------------------------------
// scorer semantics (schemaVersion 2)
// ---------------------------------------------------------------------------
console.log('\nscorer semantics')

await t('on-topic: specific topic term in title', () => {
  const spec = { goldHosts: ['zhihu.com'], topicTerms: ['决策树'] }
  assert.ok(isOnTopic({ url: 'https://a.com/x', title: '一文看懂决策树' }, spec))
})

await t('on-topic: gold domain alone does NOT grant on-topic', () => {
  const spec = { goldHosts: ['zhihu.com'], topicTerms: ['决策树'] }
  assert.ok(!isOnTopic({ url: 'https://zhuanlan.zhihu.com/p/1', title: '某篇文章' }, spec))
})

await t('on-topic: gold domain + specific term is on-topic', () => {
  const spec = { goldHosts: ['zhihu.com'], topicTerms: ['决策树'] }
  assert.ok(isOnTopic({ url: 'https://zhuanlan.zhihu.com/p/1', title: '决策树 入门' }, spec))
})

await t('on-topic: filler-only terms do not count', () => {
  const spec = { topicTerms: ['教程', '推荐'] } // both in FILLER_TERM_SET
  assert.ok(!isOnTopic({ url: 'https://a.com/x', title: '教程 推荐' }, spec))
})

await t('on-topic: off-topic result is not on-topic', () => {
  const spec = { topicTerms: ['决策树'] }
  assert.ok(!isOnTopic({ url: 'https://news.com/a', title: '天气预报' }, spec))
})

await t('on-topic: snippet text also matches (not just title)', () => {
  const spec = { topicTerms: ['mRNA'] }
  assert.ok(isOnTopic({ url: 'https://x.com/a', title: 'vaccine science', snippet: 'How mRNA vaccines work' }, spec))
})

await t('goldHostHitAt: pure domain check (top-3)', () => {
  assert.ok(goldHostHitAt([{ url: 'https://zhuanlan.zhihu.com/p/1' }], { goldHosts: ['zhihu.com'] }))
  assert.ok(!goldHostHitAt([{ url: 'https://a.com/x' }], { goldHosts: ['zhihu.com'] }))
})

await t('goldHitAtTopic: domain + specific term required', () => {
  const spec = { goldHosts: ['zhihu.com'], topicTerms: ['决策树'] }
  assert.ok(goldHitAtTopic([{ url: 'https://zhuanlan.zhihu.com/p/1', title: '决策树入门' }], spec))
  assert.ok(!goldHitAtTopic([{ url: 'https://zhuanlan.zhihu.com/p/1', title: 'x' }], spec))
})

await t('effectiveTopicTerms strips filler terms', () => {
  const terms = effectiveTopicTerms({ topicTerms: ['决策树', '教程', '如何'] })
  assert.ok(terms.includes('决策树'))
  assert.ok(!terms.includes('教程'))
  assert.ok(!terms.includes('如何'))
})

await t('minTopicMatches=2: one-anchor page is NOT on-topic', () => {
  const spec = { topicTerms: ['Redis', 'Memcached'], minTopicMatches: 2 }
  assert.ok(!isOnTopic({ url: 'https://a.com/x', title: 'Redis 缓存详解' }, spec))
  assert.equal(matchedTopicTerms({ url: 'https://a.com/x', title: 'Redis 缓存详解' }, spec).length, 1)
})

await t('minTopicMatches=2: both-anchor page is on-topic', () => {
  const spec = { topicTerms: ['Redis', 'Memcached'], minTopicMatches: 2 }
  assert.ok(isOnTopic({ url: 'https://a.com/x', title: 'Redis 和 Memcached 的区别' }, spec))
  assert.ok(matchedTopicTerms({ url: 'https://a.com/x', title: 'Redis 和 Memcached 的区别' }, spec).length >= 2)
})

await t('minTopicMatches default (1): single anchor still counts', () => {
  assert.ok(isOnTopic({ url: 'https://a.com/x', title: 'Redis 缓存详解' }, { topicTerms: ['Redis', 'Memcached'] }))
})

await t('failureScore: bad query scores higher than good query', () => {
  const bad = { count: 8, onTopicAt5: 0, duplicateRate: 0, goldHitAt3: false, top3: [{ onTopic: false, lowValue: true }] }
  const good = { count: 8, onTopicAt5: 1, duplicateRate: 0, goldHitAt3: true, top3: [{ onTopic: true, lowValue: false }] }
  assert.ok(failureScore(bad) > failureScore(good))
})

await t('failureScore: uses goldHostHitAt3 as fallback when goldHitAt3 absent', () => {
  const rec1 = { count: 8, onTopicAt5: 0, duplicateRate: 0, goldHostHitAt3: false, top3: [{ onTopic: false, lowValue: true }] }
  const rec2 = { count: 8, onTopicAt5: 0, duplicateRate: 0, goldHostHitAt3: true, top3: [{ onTopic: false, lowValue: true }] }
  assert.ok(failureScore(rec1) > failureScore(rec2))
})

// ---------------------------------------------------------------------------
// generic-word (filler) handling
// ---------------------------------------------------------------------------
console.log('\ngeneric-word (filler) handling')

for (const filler of ['教程', 'how', 'best', 'vs', '区别', '新闻', 'to', 'what', 'is', 'the']) {
  await t(`FILLER_TERM_SET contains "${filler}"`, () => {
    assert.ok(FILLER_TERM_SET.has(filler), `"${filler}" not in FILLER_TERM_SET`)
  })
}

await t('R7 FILLER_TERMS are all covered by FILLER_TERM_SET', () => {
  const missing = FILLER_TERMS_R7.filter((f) => !FILLER_TERM_SET.has(f))
  assert.equal(missing.length, 0, `not in FILLER_TERM_SET: ${missing.join(', ')}`)
})

// ---------------------------------------------------------------------------
// low-confidence detection
// ---------------------------------------------------------------------------
console.log('\nlow-confidence detection')

await t('lowConfidenceSignaled: 准确性存疑 phrase', () => {
  assert.ok(lowConfidenceSignaled('引擎未真正命中该查询的具体词，结果偏向该查询的通用词，准确性存疑。'))
})

await t('lowConfidenceSignaled: 低置信 phrase', () => {
  assert.ok(lowConfidenceSignaled('该查询结果低置信，请人工核实。'))
})

await t('lowConfidenceSignaled: 忽略了 site (case-insensitive)', () => {
  assert.ok(lowConfidenceSignaled('搜索引擎忽略了 site:zhihu.com 约束，未返回该站点结果'))
  assert.ok(lowConfidenceSignaled('搜索引擎忽略了 SITE:zhihu.com 约束'))
})

await t('lowConfidenceSignaled: 结果仅供参考', () => {
  assert.ok(lowConfidenceSignaled('结果仅供参考，可能未命中查询关键词。'))
})

await t('lowConfidenceSignaled: clean status line → false', () => {
  assert.ok(!lowConfidenceSignaled('本地搜索（HTTP）通过 Bing 搜索「决策树」'))
  assert.ok(!lowConfidenceSignaled(''))
  assert.ok(!lowConfidenceSignaled(null))
})

await t('lowConfidenceMarkers returns matched phrases in definition order', () => {
  const markers = lowConfidenceMarkers('结果仅供参考，准确性存疑')
  assert.ok(markers.includes('结果仅供参考'))
  assert.ok(markers.includes('准确性存疑'))
  // Order in LOW_CONFIDENCE_PATTERNS: 准确性存疑 comes before 结果仅供参考
  const iA = markers.indexOf('准确性存疑')
  const iB = markers.indexOf('结果仅供参考')
  assert.ok(iA !== -1 && iB !== -1 && iA < iB, `expected 准确性存疑 before 结果仅供参考, got ${JSON.stringify(markers)}`)
})

await t('LOW_CONFIDENCE_PATTERNS has at least 5 entries', () => {
  assert.ok(LOW_CONFIDENCE_PATTERNS.length >= 5)
})

// ---------------------------------------------------------------------------
// canary probes
// ---------------------------------------------------------------------------
console.log('\ncanary probes')

await t('CANARY_PROBES has 3 probes with unique ids', () => {
  assert.equal(CANARY_PROBES.length, 3)
  const ids = CANARY_PROBES.map((p) => p.id)
  assert.equal(new Set(ids).size, 3)
})

await t('CANARY_PROBES all have expectOnTopic: true', () => {
  for (const p of CANARY_PROBES) assert.equal(p.expectOnTopic, true, p.id)
})

await t('judgeCanaryWindow: empty → unknown', () => {
  assert.equal(judgeCanaryWindow([]).window, 'unknown')
})

await t('judgeCanaryWindow: all on-topic → normal', () => {
  const records = CANARY_PROBES.map((p) => ({
    id: `canary-${p.id}`, onTopicAt5: 1, count: 5,
    __canary: { id: p.id, expectOnTopic: true },
  }))
  assert.equal(judgeCanaryWindow(records).window, 'normal')
})

await t('judgeCanaryWindow: one probe off-topic → degraded', () => {
  const records = CANARY_PROBES.map((p, i) => ({
    id: `canary-${p.id}`, onTopicAt5: i === 0 ? 0 : 1, count: 5,
    __canary: { id: p.id, expectOnTopic: true },
  }))
  assert.equal(judgeCanaryWindow(records).window, 'degraded')
})

await t('judgeCanaryWindow: error record → degraded', () => {
  const records = [
    { id: 'canary-x', onTopicAt5: 1, count: 5, error: 'HTTP 503', __canary: { id: 'x', expectOnTopic: true } },
    { id: 'canary-y', onTopicAt5: 1, count: 5, __canary: { id: 'y', expectOnTopic: true } },
  ]
  assert.equal(judgeCanaryWindow(records).window, 'degraded')
})

await t('judgeCanaryWindow: zero-count record → degraded', () => {
  const records = [
    { id: 'canary-x', onTopicAt5: 0, count: 0, __canary: { id: 'x', expectOnTopic: true } },
    { id: 'canary-y', onTopicAt5: 1, count: 5, __canary: { id: 'y', expectOnTopic: true } },
  ]
  assert.equal(judgeCanaryWindow(records).window, 'degraded')
})

// ---------------------------------------------------------------------------
// fixture schema
// ---------------------------------------------------------------------------
console.log('\nR7 fixture schema')

await t('fixture: total count in 22-24 range', () => {
  assert.ok(QUALITY_QUERIES.length >= 22 && QUALITY_QUERIES.length <= 24,
    `count=${QUALITY_QUERIES.length}, expected 22-24`)
})

await t('fixture: all ids unique', () => {
  const ids = QUALITY_QUERIES.map((q) => q.id)
  assert.equal(new Set(ids).size, ids.length)
})

await t('fixture: all category values are in CATEGORY_ORDER_R7', () => {
  const bad = QUALITY_QUERIES.filter((q) => !CATEGORY_ORDER_R7.includes(q.category))
  assert.equal(bad.length, 0, `bad categories: ${bad.map((q) => `${q.id}:${q.category}`).join(', ')}`)
})

await t('fixture: every R7 category has at least one entry', () => {
  const present = new Set(QUALITY_QUERIES.map((q) => q.category))
  const missing = CATEGORY_ORDER_R7.filter((c) => !present.has(c))
  assert.equal(missing.length, 0, `missing categories: ${missing.join(', ')}`)
})

await t('fixture: all topicTerms are non-filler (at least one specific term per query)', () => {
  const bad = QUALITY_QUERIES.filter((q) => !q.topicTerms.some((term) => !FILLER_TERM_SET.has(term)))
  assert.equal(bad.length, 0, `filler-only topicTerms: ${bad.map((q) => q.id).join(', ')}`)
})

await t('fixture: minTopicMatches never exceeds effective topic terms', () => {
  const bad = QUALITY_QUERIES.filter((q) => (q.minTopicMatches ?? 1) > effectiveTopicTerms(q).length)
  assert.equal(bad.length, 0, `minTopicMatches too high: ${bad.map((q) => q.id).join(', ')}`)
})

await t('fixture: multi-anchor queries require both anchors (minTopicMatches=2)', () => {
  const twoAnchor = [
    'r7-cn-hsr-belt', 'r7-cn-disney-tickets', 'r7-cn-docker-linux',
    'r7-cn-fastapi-websocket', 'r7-cn-douban-scraper', 'r7-cn-passport',
    'r7-cn-worldcup-2026', 'r7-cn-news-2026-12', 'r7-cn-econ-policy-2026',
    'r7-en-div-center', 'r7-lc-redis-memcached', 'r7-lc-excel-mysql',
    'r7-lc-div-css-gen', 'r7-site-github-tokio', 'r7-code-tokio-spawn',
    'r7-code-python-async',
  ]
  for (const id of twoAnchor) {
    const q = QUALITY_QUERIES.find((x) => x.id === id)
    assert.ok(q, `missing query ${id}`)
    assert.equal(q.minTopicMatches, 2, `${id}: expected minTopicMatches=2`)
  }
})

await t('fixture: comparison queries require both sides, not one', () => {
  for (const id of ['r7-lc-redis-memcached', 'r7-lc-excel-mysql']) {
    const q = QUALITY_QUERIES.find((x) => x.id === id)
    assert.equal(effectiveTopicTerms(q).length, 2, `${id}: expected exactly 2 anchors`)
    // A one-sided page must not count.
    const one = { url: 'https://a.com/x', title: q.topicTerms[0] }
    assert.ok(!isOnTopic(one, q), `${id}: one-sided page wrongly counted as on-topic`)
  }
})

await t('fixture: generic verbs/nouns do not carry the match', () => {
  const passport = QUALITY_QUERIES.find((q) => q.id === 'r7-cn-passport')
  assert.ok(!passport.topicTerms.includes('办理'), '办理 should not be a topic anchor')
  const asyncQ = QUALITY_QUERIES.find((q) => q.id === 'r7-code-python-async')
  assert.ok(!asyncQ.topicTerms.includes('run'), 'run should not be a topic anchor')
  const news = QUALITY_QUERIES.find((q) => q.id === 'r7-cn-news-2026-12')
  assert.ok(!news.topicTerms.includes('新闻'), 'bare 新闻 is filler and should not be an anchor')
  const cristiano = QUALITY_QUERIES.find((q) => q.id === 'r7-cn-cristiano')
  assert.ok(cristiano.forbidHosts.includes('csdn.net'), 'C-language tutorial hosts must be forbidden')
  assert.ok(!cristiano.topicTerms.includes('俱乐部'), '俱乐部 should not be a topic anchor')
})

await t('fixture: goldHosts and forbidHosts do not overlap per query', () => {
  const bad = QUALITY_QUERIES.filter((q) =>
    q.goldHosts.some((g) => q.forbidHosts.some((f) => g.includes(f) || f.includes(g))),
  )
  assert.equal(bad.length, 0, `overlapping hosts: ${bad.map((q) => q.id).join(', ')}`)
})

await t('fixture: every entry has required fields', () => {
  for (const q of QUALITY_QUERIES) {
    assert.ok(q.id, `missing id: ${JSON.stringify(q)}`)
    assert.ok(q.query, `missing query: ${q.id}`)
    assert.ok(CATEGORY_ORDER_R7.includes(q.category), `bad category: ${q.id} → ${q.category}`)
    assert.ok(['zh', 'en'].includes(q.language), `bad language: ${q.id} → ${q.language}`)
    assert.ok(Array.isArray(q.topicTerms) && q.topicTerms.length >= 1, `empty topicTerms: ${q.id}`)
    assert.ok(Array.isArray(q.goldHosts), `goldHosts not array: ${q.id}`)
    assert.ok(Array.isArray(q.forbidHosts), `forbidHosts not array: ${q.id}`)
  }
})

await t('fixture: language matches query script heuristic', () => {
  // zh queries contain at least one CJK character
  const badZh = QUALITY_QUERIES.filter((q) => q.language === 'zh' && !/[\u4e00-\u9fff]/.test(q.query))
  assert.equal(badZh.length, 0, `zh queries without CJK: ${badZh.map((q) => q.id).join(', ')}`)
})

// ---------------------------------------------------------------------------
// scoreQuery record shape
// ---------------------------------------------------------------------------
console.log('\nscoreQuery record shape')

await t('scoreQuery record contains all required new fields', () => {
  const spec = { id: 'test', query: 'q', category: 'test', language: 'zh', topicTerms: ['x'], goldHosts: [], forbidHosts: [] }
  const result = {
    sources: [
      { url: 'https://a.com/x', title: 'x 教程', snippet: 'some text about x' },
      { url: 'https://b.com/y', title: 'unrelated', snippet: 'other' },
    ],
    content: '本地搜索（HTTP）通过 Bing 搜索「q」，准确性存疑',
  }
  const record = scoreQuery(spec, result, 120)
  const required = [
    'id', 'query', 'category', 'language', 'latencyMs', 'count',
    'onTopicAt5', 'onTopicCount5',
    'goldHitAt3', 'goldHostHitAt3', 'goldHitAt3Topic',
    'noiseAt5', 'lowConfidenceSignaled', 'lowConfidenceMarkers',
    'uniqueHosts', 'uniqueSites', 'duplicateCount', 'duplicateRate',
    'snippetCoverage', 'topicCoverage', 'engine', 'status',
  ]
  for (const field of required) {
    assert.ok(field in record, `missing field: ${field}`)
  }
  assert.ok(record.lowConfidenceSignaled, 'expected lowConfidenceSignaled=true for 准确性存疑 content')
  assert.ok(record.lowConfidenceMarkers.includes('准确性存疑'))
})

// ---------------------------------------------------------------------------
// aggregate shape
// ---------------------------------------------------------------------------
console.log('\naggregate shape')

await t('aggregate includes all new R7 fields', () => {
  const records = [
    {
      id: 'a', category: 'x', language: 'zh', count: 2, onTopicAt5: 0.5,
      onTopicCount5: 1, goldHitAt3: true, goldHostHitAt3: true, goldHitAt3Topic: false,
      forbidHits: 0, lowValueAt3: 0, noiseAt5: 0,
      lowConfidenceSignaled: true, lowValueQueryRate: 0,
      uniqueHosts: 2, duplicateRate: 0, snippetCoverage: 0.5, topicCoverage: 0.5,
      latencyMs: 100, engine: { engine: 'bing', fallback: true },
      lowValueAt3: 0,
    },
  ]
  const agg = aggregate(records)
  const fields = [
    'queries', 'errors', 'queriesWithResults', 'emptyRate',
    'onTopicAt5', 'onTopicResultsShare',
    'goldHitAt3Rate', 'goldHostHitAt3Rate', 'goldHitAt3TopicRate',
    'forbidHits', 'forbidQueryRate',
    'noiseAt5Total', 'noiseAt5Rate',
    'lowConfidenceSignaled', 'lowConfidenceRate',
    'lowValueAt3Total', 'lowValueQueryRate',
    'uniqueHostsMean', 'duplicateRateMean', 'duplicateTotal',
    'snippetCoverageMean', 'topicCoverageMean',
    'freshnessRate', 'freshnessQueries',
    'latencyMeanMs', 'latencyMedianMs',
    'engineCounts', 'fallbackRate',
  ]
  for (const field of fields) {
    assert.ok(field in agg, `aggregate missing field: ${field}`)
  }
})

// ---------------------------------------------------------------------------
// summary
// ---------------------------------------------------------------------------
console.log(`\nresult: ${passed} passed, ${failed} failed`)
if (failures.length) {
  console.log('\nfailures:')
  for (const f of failures) console.log(`  ${f.name}: ${f.error.message}`)
}
process.exit(failed ? 1 : 0)
