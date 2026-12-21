import './setup-cache.mjs'
/**
 * R7 search-quality fixes: the engine answers a *question*, not the topic it asks about.
 *
 * Measured live on Bing (docs/r7-quality.md): `为什么高铁没有安全带` matched 1 of 8 rows on
 * topic, `如何在Linux上安装Docker` answered about the word 如何 itself (0/8), and
 * `what is quantum entanglement` returned nothing at all. A space-separated noun-phrase
 * form of the same question resolves (8/8, 8/8, 8/8). This file covers:
 *
 * 1. The rewrite templates, as pure functions (every live-verified pair).
 * 2. The degradation detector, which is what gates them.
 * 3. `runSearch`: one rewrite is tried only when the answer is degraded, adopted only when
 *    the ORIGINAL query's on-topic count strictly improves, and a weather query never
 *    rewrites.
 * 4. The honest low-confidence signal, including the three-row sample when nothing at all
 *    is on topic.
 * 5. The no-op rebuild guard.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { stubFetch } from './helpers.mjs'
import {
  answerIsDegraded, buildAnchorRewriteCandidates, buildEnglishRewriteCandidates,
  degradedRewriteCandidates, LOW_CONFIDENCE_NOTICE, OFF_TOPIC_FALLBACK_ROWS,
  filterOffTopicResults, queryTokens, topicTokens, onTopicCount, runSearch,
} from '../index.js'

/** A minimal Bing-shaped result page the parser understands. */
function bingHtml(rows) {
  const items = rows.map((row, i) => (
    `<li class="b_algo"><h2><a href="${row.url ?? `https://example.org/${i}`}">${row.title}</a></h2>`
    + `<p>${row.snippet ?? ''}</p></li>`
  ))
  return `<ol id="b_results">${items.join('')}</ol>`
}

/**
 * Simulate a Bing-only run: 360 answers with its rate-limit redirect, so `runSearch`
 * records the cooldown and falls back to Bing, and only Bing reaches `handler`.
 * Without this, a mixed Chinese query starts on `m.so.com`, the stub hands it Bing HTML
 * (which `parseSoHtml` cannot parse), and `runSearch` spends its whole budget in the
 * browser fallback.
 */
function stubBingOnly(handler) {
  return stubFetch(async (url, init) => {
    const host = new URL(url).hostname
    if (host === 'm.so.com' || host.endsWith('.so.com')) {
      return new Response(null, {
        status: 302,
        headers: { location: 'http://qcaptcha.so.com/?ret=x' },
      })
    }
    if (host === 'api.anysearch.com') {
      return new Response(JSON.stringify({ code: 0, data: { results: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return handler(url, init)
  })
}

const row = (url, title, snippet = '') => ({ url, title, snippet })
const onTopic = (sources, query) => onTopicCount(sources, topicTokens(queryTokens(query)).filter(t => t.length >= 2))

// ---------------------------------------------------------------------------
// 1. Templates — every pair here was measured live (docs/r7-quality.md, probe table).
// ---------------------------------------------------------------------------

test('anchor templates turn the live-verified questions into their verified forms', () => {
  const cases = [
    ['为什么高铁没有安全带', '高铁为什么没有安全带'],
    ['上海迪士尼门票怎么买', '上海迪士尼门票'],
    ['如何在Linux上安装Docker', 'Linux Docker 安装'],
    ['如何用 FastAPI 写一个 WebSocket 服务', 'FastAPI WebSocket 服务'],
    ['用Python写一个爬虫抓取豆瓣电影', '豆瓣电影 爬虫 Python'],
    ['如何学习机器学习', '机器学习 入门'],
    ['如何系统学习机器学习', '机器学习 入门'],
    ['办理护照需要什么材料', '护照 办理 材料'],
    ['C罗现在效力哪个俱乐部', '罗纳尔多 现在效力哪个俱乐部'],
  ]
  for (const [input, expected] of cases) {
    assert.deepEqual(buildAnchorRewriteCandidates(input), [expected], input)
  }
})

test('anchor templates keep the site: prefix and skip quoted phrases', () => {
  assert.deepEqual(
    buildAnchorRewriteCandidates('site:zhihu.com 如何学习机器学习'),
    ['site:zhihu.com 机器学习 入门'],
  )
  // A quoted phrase is the caller pinning an exact string; do not rewrite around it.
  assert.deepEqual(buildAnchorRewriteCandidates('"如何学习机器学习"'), [])
  assert.deepEqual(buildAnchorRewriteCandidates('site:zhihu.com "机器学习"'), [])
})

test('anchor templates never return the query itself or more than one candidate', () => {
  for (const query of ['机器学习', '决策树 算法 原理', 'Redis 和 Memcached 区别', 'Excel 和 MySQL 的区别']) {
    const candidates = buildAnchorRewriteCandidates(query)
    assert.ok(candidates.length <= 1, query)
    assert.ok(!candidates.includes(query), query)
  }
})

test('the Python crawler template puts the language last, not first', () => {
  // Measured: 「Python 豆瓣电影 爬虫」 answers Python tutorials; 「豆瓣电影 爬虫 Python」 answers
  // the site. The word order is the whole fix.
  const [candidate] = buildAnchorRewriteCandidates('用Python写一个爬虫抓取豆瓣电影')
  assert.equal(candidate, '豆瓣电影 爬虫 Python')
  assert.ok(!candidate.startsWith('Python'))
  // A crawler word already in the middle is not duplicated.
  assert.deepEqual(buildAnchorRewriteCandidates('用 Go 写一个爬取 GitHub 的爬虫'), [])
})

test('English templates strip the question frame and the shopping modifiers', () => {
  const cases = [
    ['what is quantum entanglement', 'quantum entanglement'],
    ['how does mRNA vaccine work', 'mRNA vaccine'],
    ['how to center a div in css', 'center a div in css'],
    ['best budget mechanical keyboard 2026', 'budget mechanical keyboard 2026'],
    ['best mechanical keyboard 2026', 'mechanical keyboard 2026'],
  ]
  for (const [input, expected] of cases) {
    assert.deepEqual(buildEnglishRewriteCandidates(input), [expected], input)
  }
  // A bare year is a modifier, not a topic: it is stripped when the frame is already gone.
  assert.deepEqual(buildEnglishRewriteCandidates('mechanical keyboard 2026'), ['mechanical keyboard'])
})

test('English templates refuse to strip down to a stopword-only query', () => {
  // "how to be" would collapse to "be", which is not a topic.
  assert.deepEqual(buildEnglishRewriteCandidates('how to be'), [])
  // A query with no frame has no candidate.
  assert.deepEqual(buildEnglishRewriteCandidates('quantum entanglement'), [])
})

test('degradedRewriteCandidates keeps the two families apart', () => {
  // Mixed Chinese query: anchor templates only, and the Latin identifier survives intact.
  const cn = degradedRewriteCandidates('如何在Linux上安装Docker')
  assert.equal(cn[0], 'Linux Docker 安装')
  // English query: frame-stripping templates, never the Chinese anchor rules.
  assert.equal(degradedRewriteCandidates('what is quantum entanglement')[0], 'quantum entanglement')
  // A weather query is normalised elsewhere and is not a rewrite target.
  assert.ok(!degradedRewriteCandidates('成都天气').includes('成都天气'))
})

// ---------------------------------------------------------------------------
// 2. Degradation detector.
// ---------------------------------------------------------------------------

test('answerIsDegraded flags a list that answers a different subject', () => {
  const query = '如何在Linux上安装Docker'
  const offTopic = [
    row('https://baike.baidu.com/1', '如何（2012年张悬演唱歌曲）_百度百科', '歌曲'),
    row('https://hanyu.com/2', '如何（rú hé）- 意思', '如何的意思'),
    row('https://zhihu.com/3', '张悬《如何》歌词解析', '歌词'),
    row('https://bilibili.com/4', 'bilibili', ''),
  ]
  assert.ok(answerIsDegraded(offTopic, topicTokens(queryTokens(query))) !== undefined)
})

test('answerIsDegraded accepts a list that addresses the query', () => {
  const query = '如何在Linux上安装Docker'
  const good = [
    row('https://docs.docker.com/1', '在 Linux 上安装 Docker', 'Linux Docker 安装'),
    row('https://zhihu.com/2', 'Linux Docker 安装教程', 'Linux Docker 安装'),
    row('https://csdn.net/3', 'Linux 安装 Docker 完整步骤', 'Linux Docker 安装'),
    row('https://runoob.com/4', 'Linux Docker 安装', 'Linux Docker 安装'),
    row('https://docker.com/5', 'Docker Linux install', 'Linux Docker 安装'),
  ]
  assert.equal(answerIsDegraded(good, topicTokens(queryTokens(query))), undefined)
})

test('answerIsDegraded returns undefined for an empty list and a token-less query', () => {
  assert.equal(answerIsDegraded([], ['docker']), undefined)
  assert.equal(answerIsDegraded([row('https://a.test/1', 'x')], []), undefined)
})

// ---------------------------------------------------------------------------
// 3. runSearch: the rewrite loop.
// ---------------------------------------------------------------------------

test('runSearch rewrites a degraded Chinese answer once and adopts the improvement', async () => {
  const suffix = `r7cn${Date.now()}`
  // The suffix is a separate token so it does not fuse into the template's subject.
  const query = `如何在Linux上安装Docker ${suffix}`
  const rewrite = `Linux Docker ${suffix} 安装`
  const badRows = [
    { url: 'https://baike.baidu.com/1', title: '如何（rú hé）', snippet: '意思' },
    { url: 'https://hanyu.com/2', title: '如何', snippet: '读音' },
    { url: 'https://zhihu.com/3', title: '张悬《如何》', snippet: '歌词' },
    { url: 'https://bilibili.com/4', title: 'bilibili', snippet: '' },
  ]
  const goodRows = [
    { url: 'https://docs.docker.com/1', title: `Linux Docker 安装 ${suffix}`, snippet: 'Linux Docker 安装 教程' },
    { url: 'https://zhihu.com/2', title: `Linux 上安装 Docker ${suffix}`, snippet: 'Linux Docker 安装' },
    { url: 'https://csdn.net/3', title: `Linux Docker 安装 ${suffix}`, snippet: 'Linux Docker 安装 步骤' },
  ]
  const calls = []
  const stub = stubBingOnly(async (url) => {
    const q = new URL(url).searchParams.get('q')
    calls.push(q)
    if (q === query) return bingHtml(badRows)
    if (q === rewrite) return bingHtml(goodRows)
    return bingHtml([])
  })
  try {
    const result = await runSearch(query, 5, 8000)
    assert.deepEqual(calls, [query, rewrite])
    assert.ok(result.sources.some(source => source.url.includes('docs.docker.com')), JSON.stringify(result.sources))
    assert.ok(result.content.includes(`改写为「${rewrite}」重试`), result.content)
    assert.ok(!result.content.includes(LOW_CONFIDENCE_NOTICE), result.content)
  } finally {
    stub.restore()
  }
})

test('runSearch reports an English dictionary word-lookup answer as low confidence', async () => {
  const suffix = `r7dict${Date.now()}`
  const query = `center a div ${suffix}`
  const rows = [
    { url: 'https://dictionary.cambridge.org/1', title: `CENTER ${suffix}`, snippet: '中文翻译' },
    { url: 'https://dict.zhuaniao.com/2', title: `center ${suffix}`, snippet: '什么意思' },
    { url: 'https://www.iciba.com/3', title: `center ${suffix}`, snippet: '翻译' },
    { url: 'https://zhihu.com/4', title: `center ${suffix}`, snippet: '用法' },
  ]
  const calls = []
  const stub = stubBingOnly(async (url) => {
    calls.push(new URL(url).searchParams.get('q'))
    return bingHtml(rows)
  })
  try {
    const result = await runSearch(query, 5, 8000)
    assert.ok(result.sources.length >= 2, JSON.stringify(result.sources))
    // The generic term-coverage test passes (every row says "center"), but the answer is
    // still a dictionary lookup for one word of the question and must say so.
    assert.match(result.content, /准确性存疑|结果仅供参考/, result.content)
    assert.deepEqual(calls, [query], 'there is no better English rewrite for this query')
  } finally {
    stub.restore()
  }
})

test('runSearch does not rewrite a healthy answer', async () => {
  const suffix = `r7ok${Date.now()}`
  const query = `如何在Linux上安装Docker ${suffix}`
  const goodRows = [
    { url: 'https://docs.docker.com/1', title: `Linux Docker 安装 ${suffix}`, snippet: 'Linux Docker 安装 教程' },
    { url: 'https://zhihu.com/2', title: `Linux 上安装 Docker ${suffix}`, snippet: 'Linux Docker 安装' },
    { url: 'https://csdn.net/3', title: `Linux Docker 安装 ${suffix}`, snippet: 'Linux Docker 安装 步骤' },
    { url: 'https://runoob.com/4', title: `Linux Docker 安装 ${suffix}`, snippet: 'Linux Docker 安装' },
  ]
  const calls = []
  const stub = stubBingOnly(async (url) => {
    const q = new URL(url).searchParams.get('q')
    calls.push(q)
    return q === query ? bingHtml(goodRows) : bingHtml([])
  })
  try {
    const result = await runSearch(query, 5, 8000)
    assert.deepEqual(calls, [query], 'a healthy answer must not pay for a second request')
    assert.ok(!result.content.includes('改写为'), result.content)
    assert.ok(!result.content.includes(LOW_CONFIDENCE_NOTICE), result.content)
  } finally {
    stub.restore()
  }
})

test('runSearch keeps the original answer when the rewrite does not improve it', async () => {
  const suffix = `r7no${Date.now()}`
  const query = `如何学习机器学习${suffix}`
  const badRows = [
    { url: 'https://baike.baidu.com/1', title: `如何${suffix}`, snippet: '读音' },
    { url: 'https://hanyu.com/2', title: `如何${suffix}`, snippet: '意思' },
    { url: 'https://zhihu.com/3', title: `如何${suffix}`, snippet: '歌词' },
  ]
  const calls = []
  const stub = stubBingOnly(async (url) => {
    const q = new URL(url).searchParams.get('q')
    calls.push(q)
    // The rewrite answers its own words but not the question: not an improvement.
    return bingHtml(badRows)
  })
  try {
    const result = await runSearch(query, 5, 8000)
    assert.equal(calls.length, 2)
    assert.ok(!result.content.includes('改写为'), result.content)
    // Nothing on topic survived the fallback either, so the caller is told.
    assert.ok(result.content.includes(LOW_CONFIDENCE_NOTICE), result.content)
  } finally {
    stub.restore()
  }
})

test('runSearch leaves a weather query alone even when the answer looks degraded', async () => {
  const suffix = `r7w${Date.now()}`
  const query = `成都天气${suffix}`
  const calls = []
  const stub = stubBingOnly(async (url) => {
    const q = new URL(url).searchParams.get('q')
    calls.push(q)
    return bingHtml([
      { url: 'https://weather.com/1', title: `成都天气预报${suffix}`, snippet: '成都天气' },
      { url: 'https://tianqi.com/2', title: `成都天气${suffix}`, snippet: '成都天气 预报' },
      { url: 'https://weather.com/3', title: `成都${suffix}`, snippet: '成都天气' },
    ])
  })
  try {
    await runSearch(query, 5, 8000)
    // Whatever the engine is asked, it is never asked a rewrite of the weather query.
    assert.ok(!calls.some(q => q.includes('入门')), calls.join(' | '))
  } finally {
    stub.restore()
  }
})

// ---------------------------------------------------------------------------
// 4. Honest signal.
// ---------------------------------------------------------------------------

test('filterOffTopicResults keeps a three-row sample when nothing is on topic', () => {
  const query = '如何用 Python 实现决策树'
  const rows = Array.from({ length: 8 }, (_, i) => row(`https://junk.example.org/${i}`, `junk ${i}`))
  const kept = filterOffTopicResults(rows, query)
  assert.equal(kept.length, OFF_TOPIC_FALLBACK_ROWS)
  assert.deepEqual(kept.map(s => s.url), rows.slice(0, OFF_TOPIC_FALLBACK_ROWS).map(s => s.url))
})

test('filterOffTopicResults keeps a single on-topic row', () => {
  // kept.length === 1 is the R3 behaviour and stays: there IS one good row.
  const query = '决策树 算法'
  const rows = [
    row('https://baike.baidu.com/1', '如何（2012年张悬演唱歌曲）_百度百科', '歌曲'),
    row('https://zhihu.com/2', '张悬《如何》歌词解析', '歌词'),
    row('https://runoob.com/3', '决策树算法详解', '决策树 算法'),
  ]
  const kept = filterOffTopicResults(rows, query)
  assert.deepEqual(kept.map(s => s.url), ['https://runoob.com/3'])
})

test('runSearch marks a wholly off-topic answer low-confidence with a three-row sample', async () => {
  const suffix = `r7low${Date.now()}`
  const query = `how to center a div in css ${suffix}`
  const rows = Array.from({ length: 8 }, (_, i) => (
    { url: `https://junk.example.org/${i}`, title: `unrelated topic ${i} ${suffix}`, snippet: 'nothing here' }
  ))
  const stub = stubBingOnly(async () => bingHtml(rows))
  try {
    const result = await runSearch(query, 8, 3000)
    assert.ok(result.sources.length <= OFF_TOPIC_FALLBACK_ROWS, `got ${result.sources.length}`)
    assert.ok(result.content.includes(LOW_CONFIDENCE_NOTICE), result.content)
  } finally {
    stub.restore()
  }
})

test('LOW_CONFIDENCE_NOTICE is a stable, greppable string', () => {
  // Evaluation harnesses and the renderer detect the notice by this substring.
  assert.ok(LOW_CONFIDENCE_NOTICE.includes('引擎可能未命中查询关键词'))
  assert.ok(LOW_CONFIDENCE_NOTICE.includes('仅供参考'))
})

// ---------------------------------------------------------------------------
// 5. No-op rebuild guard.
// ---------------------------------------------------------------------------

test('runSearch does not rebuild a one-term query into itself', async () => {
  const suffix = `r7nore${Date.now()}`
  // A one-word Chinese query is the shape the old `retryTerms.length >= 1` guard rebuilt:
  // splitQueryTerms returns one term, the rebuild searched the same term again, merged a
  // single list, and labelled the answer 「已按词分别搜索并合并」 for a second request.
  const query = `决策树${suffix}`
  const calls = []
  const stub = stubBingOnly(async (url) => {
    const q = new URL(url).searchParams.get('q')
    calls.push(q)
    return bingHtml([
      { url: 'https://runoob.com/1', title: `决策树算法详解${suffix}`, snippet: '决策树 算法' },
      { url: 'https://zhihu.com/2', title: `决策树算法原理${suffix}`, snippet: '决策树 算法' },
    ])
  })
  try {
    const result = await runSearch(query, 5, 8000)
    assert.ok(!result.content.includes('已按词分别搜索并合并'), result.content)
    // Every request is the same query — a rebuild would have issued one per term.
    assert.ok(calls.every(q => q === query), calls.join(' | '))
  } finally {
    stub.restore()
  }
})

test('onTopicCount counts rows that mention any topic term', () => {
  const query = 'Linux Docker 安装'
  const tokens = topicTokens(queryTokens(query)).filter(t => t.length >= 2)
  assert.equal(onTopicCount([
    row('https://a.test/1', 'Linux Docker 安装', ''),
    row('https://a.test/2', 'unrelated', ''),
    row('https://a.test/3', 'Linux 使用', ''),
  ], tokens), 2)
})
