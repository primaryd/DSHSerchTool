import './setup-cache.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHarness, stubFetch, sampleSource } from './helpers.mjs'
import {
  queryTokens, normalizeWeatherQuery, nearDuplicateTitle, dedupeNearDuplicates,
  canonicalUrl, fuseByRrf, mergeRanked, selectDiverse, mergeTermResults,
  isWordLookup, onTopicCount, isSingleTermRebuild, splitQueryTerms, runSearch,
  clearPageCache,
} from '../index.js'

test('weather rewrite: positive cases collapse to <city>天气', () => {
  assert.equal(normalizeWeatherQuery('长沙明日天气'), '长沙天气')
  assert.equal(normalizeWeatherQuery('明天北京会下雨吗'), '北京天气')
  assert.equal(normalizeWeatherQuery('上海今天气温多少'), '上海天气')
})

test('weather rewrite: research queries are NOT rewritten', () => {
  for (const query of [
    '温度传感器 原理', '气温 曲线', '空气质量 标准',
    '台风 路径', '紫外线 消毒', '天气预报 谁发明的',
  ]) {
    assert.equal(normalizeWeatherQuery(query), undefined, query)
  }
})

test('weather rewrite: no-place queries are NOT rewritten', () => {
  assert.equal(normalizeWeatherQuery('今天天气怎么样'), undefined)
  assert.equal(normalizeWeatherQuery('明天会下雨吗'), undefined)
})

test('weather rewrite: legitimate weather with an analysis verb stays weather', () => {
  assert.equal(normalizeWeatherQuery('上海天气 分析'), '上海天气')
  assert.equal(normalizeWeatherQuery('北京天气 穿什么'), '北京天气')
})

test('canonicalUrl strips www, trailing slash, tracking params and sorts kept params', () => {
  assert.equal(
    canonicalUrl('https://www.Example.com/a/?utm_source=x&b=2&a=1'),
    'example.com/a?a=1&b=2',
  )
  assert.equal(canonicalUrl('https://x.com/a?b=2&a=1'), canonicalUrl('https://www.x.com/a/?a=1&b=2&spm=1'))
  // Non-tracking query values are preserved (they can change page meaning).
  assert.notEqual(canonicalUrl('https://x.com/search?q=a'), canonicalUrl('https://x.com/search?q=b'))
})

test('nearDuplicateTitle: boilerplate variants collapse, distinct pages do not', () => {
  assert.equal(nearDuplicateTitle('决策树算法原理详解 从入门到实战', '决策树算法原理详解 从入门到实战 - CSDN博客'), true)
  assert.equal(nearDuplicateTitle('决策树算法原理详解 从入门到实战', '决策树算法原理详解 从入门到实战（1）'), true)
  // False-positive guard: a shorter title inside a longer, distinct title.
  assert.equal(nearDuplicateTitle('决策树', '决策树算法'), false)
  assert.equal(nearDuplicateTitle('决策树算法', '决策树算法原理详解从入门到实战'), false)
  assert.equal(nearDuplicateTitle('决策树算法原理', '决策树算法实现'), false)
  // Near-identical titles with a trivial suffix do collapse.
  assert.equal(nearDuplicateTitle('天气预报 谁发明的', '天气预报 谁发明的 - CSDN博客'), true)
  // Different numbers mean different pages (releases, years, list indices).
  assert.equal(nearDuplicateTitle('Title 0', 'Title 1'), false)
  assert.equal(nearDuplicateTitle('Release 1.2 notes', 'Release 1.3 notes'), false)
  // Short Latin titles sharing a generic prefix are not duplicates.
  assert.equal(nearDuplicateTitle('Title A', 'Title B'), false)
  // Latin boilerplate variants still collapse on word overlap.
  assert.equal(nearDuplicateTitle('Async iterators in Node.js guide', 'Async iterators in Node.js guide - CSDN博客'), true)
})

test('dedupeNearDuplicates folds canonical-URL and same-site near-title duplicates', () => {
  const sources = [
    sampleSource({ url: 'https://www.example.com/a?utm_source=x', title: '决策树算法原理详解 从入门到实战' }),
    sampleSource({ url: 'https://example.com/a', title: '决策树算法原理详解 从入门到实战 - CSDN博客' }),
    sampleSource({ url: 'https://example.com/b', title: '决策树算法实现' }),
    sampleSource({ url: 'https://other.com/a', title: '决策树算法原理详解 从入门到实战' }),
  ]
  const kept = dedupeNearDuplicates(sources)
  assert.equal(kept.length, 3, 'two logical duplicates removed on different sites')
  assert.equal(kept[0].url, sources[0].url, 'best-ranked copy kept')
  assert.ok(kept.some(s => s.url === sources[2].url), 'distinct same-site page kept')
  assert.ok(kept.some(s => s.url === sources[3].url), 'same title on another site kept')
})

test('fuseByRrf merges canonical URLs and boosts two-list agreement', () => {
  const a = [
    sampleSource({ url: 'https://www.a.com/x?utm_source=1', title: 'A' }),
    sampleSource({ url: 'https://a.com/y', title: 'B' }),
  ]
  const b = [
    sampleSource({ url: 'https://a.com/x', title: 'A' }),
    sampleSource({ url: 'https://a.com/z', title: 'C' }),
  ]
  const entries = fuseByRrf([a, b])
  assert.equal(entries.length, 3, 'www/utm variant collapsed into one entry')
  assert.equal(entries[0].lists, 2, 'A appeared in both lists and has the highest score')
  assert.equal(entries[0].key, 'a.com/x')
})

test('mergeRanked returns up to limit results after duplicates collapse', () => {
  const primary = [
    sampleSource({ url: 'https://www.a.com/1', title: '决策树 算法 原理 入门 详解' }),
    sampleSource({ url: 'https://a.com/1?utm_source=x', title: '决策树 算法 原理 入门 详解 - CSDN' }),
    sampleSource({ url: 'https://b.com/2', title: '决策树 算法 原理 实现' }),
    sampleSource({ url: 'https://c.com/3', title: '决策树 算法 原理 教程' }),
  ]
  const merged = mergeRanked(primary, [], '决策树 算法 原理', 5)
  assert.equal(merged.length, 3)
  assert.equal(new Set(merged.map(s => canonicalUrl(s.url))).size, 3, 'no duplicate URLs')
})

test('selectDiverse counts sites (registrable domains), not raw hostnames', () => {
  const ranked = [
    { source: sampleSource({ url: 'https://blog.csdn.net/a', title: '决策树 算法 原理' }), score: 1 },
    { source: sampleSource({ url: 'https://bbs.csdn.net/b', title: '决策树 算法 原理' }), score: 0.9 },
    { source: sampleSource({ url: 'https://other.com/c', title: '决策树 算法 原理' }), score: 0.8 },
  ]
  const selected = selectDiverse(ranked, 3)
  assert.equal(selected.length, 3)
  // The fresh site must be picked before the second csdn.net subdomain despite
  // the latter being slightly more relevant.
  assert.equal(selected[1].url, 'https://other.com/c')
})

test('mergeTermResults enforces maxResults and per-site cap of two', () => {
  const lists = [
    Array.from({ length: 6 }, (_, i) => sampleSource({
      url: `https://blog.csdn.net/a${i}`,
      title: `决策树 算法 ${i}`,
      snippet: '决策树 算法 原理',
    })),
    Array.from({ length: 4 }, (_, i) => sampleSource({
      url: `https://bbs.csdn.net/b${i}`,
      title: `决策树 算法 ${i}`,
      snippet: '决策树 算法 原理',
    })),
    [
      sampleSource({ url: 'https://other.com/x', title: '决策树 算法', snippet: '决策树 算法 原理' }),
      sampleSource({ url: 'https://other2.com/y', title: '决策树 算法', snippet: '决策树 算法 原理' }),
    ],
  ]
  const { sources, truncated } = mergeTermResults(lists, ['决策树', '算法'], 5)
  // Two csdn.net subdomains share one site cap of two, and the two other sites
  // contribute one each: only four sources are eligible under the cap.
  assert.equal(sources.length, 4)
  assert.equal(truncated, false, 'four eligible results fit under maxResults=5')
  const siteCounts = new Map()
  for (const s of sources) {
    const host = new URL(s.url).hostname
    const site = host.split('.').slice(-2).join('.')
    siteCounts.set(site, (siteCounts.get(site) ?? 0) + 1)
  }
  assert.ok([...siteCounts.values()].every(n => n <= 2), JSON.stringify([...siteCounts]))
  assert.ok(sources.some(s => s.url.includes('other.com')), 'other sites survive the csdn flood')
})

test('isWordLookup: CJK-only heuristic, English terms and dictionary hosts', () => {
  assert.equal(isWordLookup({ title: '新（汉语汉字）', url: 'https://baike.baidu.com/x' }), true)
  assert.equal(isWordLookup({ title: 'Go（编程语言）', url: 'https://example.com/go' }), false)
  assert.equal(isWordLookup({ title: '决策树（计算机科学）', url: 'https://example.com/dt' }), false)
  assert.equal(isWordLookup({ title: '新', url: 'https://www.zdict.net/x' }), true)
})

test('onTopicCount is case-insensitive for Latin terms', () => {
  const sources = [
    sampleSource({ title: 'Async Iterator in TypeScript', snippet: '' }),
    sampleSource({ title: 'ASYNC AWAIT GUIDE', snippet: '' }),
    sampleSource({ title: 'Unrelated page', snippet: '' }),
  ]
  assert.equal(onTopicCount(sources, ['async', 'typescript']), 2)
  assert.equal(onTopicCount(sources, ['ASYNC', 'TYPESCRIPT']), 2)
})

test('queryTokens keeps dotted identifiers and drops stopwords', () => {
  assert.deepEqual(queryTokens('node.js sqlite DatabaseSync example'), ['node.js', 'sqlite', 'databasesync', 'example'])
  assert.deepEqual(queryTokens('The async iterator in TypeScript'), ['async', 'iterator', 'typescript'])
})

test('isSingleTermRebuild detects no-op term splits', () => {
  assert.equal(isSingleTermRebuild('北京天气'), true)
  assert.equal(isSingleTermRebuild('新规施行'), true)
  assert.equal(isSingleTermRebuild('决策树 算法 原理'), false)
  assert.equal(splitQueryTerms('北京天气').length, 1)
})

test('runSearch over mocked HTTP: pure-Chinese query exercises isSingleTermRebuild path', async () => {
  clearPageCache()
  // Unique query: the persistent SQLite page cache would otherwise short-circuit
  // the mocked fetch for a query already used in an earlier test run.
  const query = ` osmotic ${Date.now()} 长沙明日天气`
  // The query still contains Chinese and a place, so normalizeWeatherQuery rewrites
  // it to 长沙天气, which is a single term → no per-term rebuild.
  const soHtml = `<ul><li class="res-list"><h3><a href="https://weather.com/cs" data-mdurl="https://weather.com/cs">长沙天气预报 - 中国天气网</a></h3><p class="res-desc">长沙天气 实时预报</p></li><li class="res-list"><h3><a href="https://example.org/cs2" data-mdurl="https://example.org/cs2">长沙明日天气 分析</a></h3><p class="res-desc">长沙天气 温度</p></li></ul>`
  const bingHtml = `<ol id="b_results"><li class="b_algo"><h2><a href="https://bing-weather.com/cs">长沙天气</a></h2><p>长沙天气</p></li></ol>`
  const stub = stubFetch((url) => {
    if (url.includes('so.com')) return soHtml
    if (url.includes('bing.com')) return bingHtml
    throw new Error(`unexpected fetch ${url}`)
  })
  const harness = createHarness()
  try {
    const result = await harness.providers.search.search({ query, maxResults: 5 })
    assert.ok(result.sources.some(s => /weather\.com|example\.org/.test(s.url)), 'so.com result used')
    assert.ok(stub.calls.some(c => c.url.includes('so.com')), 'rewritten query sent to 360')
    assert.ok(result.content.includes('长沙天气'), 'content mentions normalized query')
  } finally {
    stub.restore()
    await harness.dispose()
  }
})

test('runSearch over mocked HTTP: English query goes out as one request', async () => {
  clearPageCache()
  const query = `node.js sqlite ${Date.now()} DatabaseSync example`
  const bingHtml = `<ol id="b_results">
    <li class="b_algo"><h2><a href="https://nodejs.org/api/sqlite">DatabaseSync | Node.js</a></h2><p>DatabaseSync example</p></li>
    <li class="b_algo"><h2><a href="https://example.org/sqlite">Node.js sqlite guide</a></h2><p>DatabaseSync usage</p></li>
  </ol>`
  const stub = stubFetch((url) => {
    if (url.includes('bing.com')) return bingHtml
    throw new Error(`unexpected fetch ${url}`)
  })
  const harness = createHarness()
  try {
    const result = await harness.providers.search.search({ query, maxResults: 5 })
    assert.ok(result.sources.length >= 1)
    const searchCalls = stub.calls.filter(c => c.url.includes('bing.com'))
    assert.equal(searchCalls.length, 1, 'English query issued a single combined request')
    assert.match(searchCalls[0].url, /DatabaseSync/)
  } finally {
    stub.restore()
    await harness.dispose()
  }
})

test('runSearch: pure-Chinese non-weather query is safe with isSingleTermRebuild guard', async () => {
  clearPageCache()
  // Unique query string avoids the persistent SQLite cache. Both engines return
  // pages that rank highly on the terms so no degraded-relevance retry fires.
  const stamp = Date.now()
  const q = `${stamp} 决策树 算法 原理`
  const page = `<ol id="b_results">
    <li class="b_algo"><h2><a href="https://a.com/dt">决策树 算法 原理 详解</a></h2><p>决策树 算法 原理</p></li>
    <li class="b_algo"><h2><a href="https://b.com/dt">决策树 算法 原理 实现</a></h2><p>决策树 算法 原理</p></li>
  </ol>`
  const soPage = `<ul><li class="res-list"><h3><a href="https://c.com/dt" data-mdurl="https://c.com/dt">决策树 算法 原理 教程</a></h3><p class="res-desc">决策树 算法 原理</p></li></ul>`
  const stub = stubFetch((url) => {
    if (url.includes('bing.com')) return page
    if (url.includes('so.com')) return soPage
    throw new Error(`unexpected fetch ${url}`)
  })
  const harness = createHarness()
  try {
    const result = await harness.providers.search.search({ query: q, maxResults: 5 })
    assert.ok(result.sources.length >= 1, 'search returned results without ReferenceError')
    // Chinese queries start on 360, which segments correctly, so the combined
    // request stands; the isSingleTermRebuild guard is evaluated eagerly and
    // must not throw. (Only a Bing start triggers the per-term rebuild.)
    assert.equal(stub.calls.filter(c => c.url.includes('so.com')).length, 1, 'one combined 360 request')
  } finally {
    stub.restore()
    await harness.dispose()
  }
})
