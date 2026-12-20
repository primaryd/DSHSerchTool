import './setup-cache.mjs'
/**
 * Unit tests for the engine-adapters scope: Bing query localization, URL/header
 * selection, redirect unwrapping, URL canonicalization, entity decoding, and the
 * live-HTML shapes of the Bing / 360 parsers. All offline — no network, no browser.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { stubFetch, createHarness } from './helpers.mjs'
import {
  bingEnsearch, bingSearchUrl, searchAcceptLanguage, unwrapBingRedirect, canonicalUrlKey,
  decodeEntities, keepSource, parseBingHtml, parseSoHtml, fetchEnginePage,
  attemptSearchHttp, runSearch, clearPageCache, engineBlockedUntil,
  resetSoHealth, soHealth,
} from '../index.js'

// The plugin's page cache is backed by a SQLite file shared with live probes, so
// tests that exercise the fetch path must use query strings that cannot already
// be cached. Map a timestamp to Chinese numerals to keep the query "pure Chinese"
// (ASCII digits would change isPureChineseQuery / ensearch selection).
const cnNum = (n) => String(n).split('').map(d => '零一二三四五六七八九'[Number(d)]).join('')
const uniqueCnQuery = () => `决策树 算法${cnNum(Date.now())}`
const uniqueEnQuery = (base) => `${base} ${process.pid} ${Date.now()}`

/* ------------------------------------------------------------------ *
 * Bing locale selection
 * ------------------------------------------------------------------ */

test('bingEnsearch selects the Chinese index for any Han query and short English', () => {
  // Pure Chinese stays on the Chinese index.
  assert.equal(bingEnsearch('决策树 算法'), '0')
  assert.equal(bingEnsearch('北京天气'), '0')
  // Mixed Latin + Han stays on the Chinese index: live probes showed
  // ensearch=1 + en-US turns "2026 最新 AI 模型" and "site:..." into unrelated
  // English pages, while ensearch=0 + zh-CN keeps the Han anchors on-topic.
  assert.equal(bingEnsearch('决策树 algorithm'), '0')
  assert.equal(bingEnsearch('2026 最新 AI 模型'), '0')
  // Short English (≤3 words) uses the Chinese index's English corpus, which
  // measured better for generic 3-word queries such as "machine learning tutorial".
  assert.equal(bingEnsearch('machine learning tutorial'), '0')
  assert.equal(bingEnsearch('python asyncio'), '0')
  // Longer English (>=4 words) goes international, where technical docs surface.
  assert.equal(bingEnsearch('Node.js sqlite DatabaseSync example'), '1')
  assert.equal(bingEnsearch('Rust async trait 2025'), '1')
})

test('bingSearchUrl builds the correct index switch, encoding and paging', () => {
  const short = bingSearchUrl('machine learning tutorial')
  assert.match(short, /^https:\/\/cn\.bing\.com\/search\?ensearch=0&count=20&q=machine%20learning%20tutorial$/)
  const long = bingSearchUrl('Node.js sqlite DatabaseSync example')
  assert.match(long, /^https:\/\/cn\.bing\.com\/search\?ensearch=1&count=20&q=/)
  const paged = bingSearchUrl('决策树 算法', 3)
  assert.match(paged, /ensearch=0/)
  assert.match(paged, /&first=21$/, 'page 3 starts at result 21')
  // Query text must be percent-encoded, not raw.
  assert.ok(!bingSearchUrl('决策树 算法').includes('决策树'))
})

test('searchAcceptLanguage matches the selected Bing index', () => {
  assert.equal(searchAcceptLanguage('决策树 算法'), 'zh-CN,zh;q=0.9,en;q=0.8')
  assert.equal(searchAcceptLanguage('决策树 algorithm'), 'zh-CN,zh;q=0.9,en;q=0.8')
  // The header follows the query language, not the index switch: an English
  // query keeps en-US even when the ≤3-word rule routes it through ensearch=0.
  assert.equal(searchAcceptLanguage('machine learning tutorial'), 'en-US,en;q=0.9,zh-CN;q=0.8')
  assert.equal(searchAcceptLanguage('Node.js sqlite DatabaseSync example'), 'en-US,en;q=0.9,zh-CN;q=0.8')
})

/* ------------------------------------------------------------------ *
 * URL helpers
 * ------------------------------------------------------------------ */

test('unwrapBingRedirect decodes ck/a u=a1<base64url> links and passes others through', () => {
  const target = 'https://nodejs.org/en/download'
  const base64 = Buffer.from(target, 'utf8').toString('base64url')
  const redirect = `https://www.bing.com/ck/a?&&u=a1${base64}&ntb=1`
  assert.equal(unwrapBingRedirect(redirect), target)
  // Freebase-style base64 from the live HTML uses url-safe alphabet too.
  assert.equal(unwrapBingRedirect('https://example.com/a'), 'https://example.com/a')
  assert.equal(unwrapBingRedirect(''), '')
  // Malformed base64 must not throw.
  assert.equal(unwrapBingRedirect('https://www.bing.com/ck/a?u=a1!!!'), 'https://www.bing.com/ck/a?u=a1!!!')
})

test('canonicalUrlKey strips fragments, tracking params and normalizes host', () => {
  const key = canonicalUrlKey('https://Blog.Example.com/a?utm_source=x&id=7#frag')
  assert.equal(key, 'https://blog.example.com/a?id=7')
  assert.equal(canonicalUrlKey('https://example.com/a?fbclid=1&gclid=2'), 'https://example.com/a')
  assert.equal(canonicalUrlKey('not a url'), 'not a url')
})

/* ------------------------------------------------------------------ *
 * Entity decoding
 * ------------------------------------------------------------------ */

test('decodeEntities handles HTML and numeric entities and survives invalid ones', () => {
  assert.equal(decodeEntities('A &amp; B &lt; C &gt; D &quot; E &#39; F'), `A & B < C > D " E ' F`)
  assert.equal(decodeEntities('&#x4e2d;&#x6587;'), '中文')
  assert.equal(decodeEntities('&#20013;&#25991;'), '中文')
  // Out-of-range / surrogate numeric entities used to throw RangeError.
  assert.doesNotThrow(() => decodeEntities('&#x110000; &#xD800; &#-1;'))
  assert.equal(decodeEntities('bad &#x110000; entity'), 'bad &#x110000; entity')
})

/* ------------------------------------------------------------------ *
 * Parser fixtures (live HTML shapes)
 * ------------------------------------------------------------------ */

test('parseBingHtml unwraps ck/a redirects, drops internal rows and dedupes by canonical URL', () => {
  const b64 = (u) => Buffer.from(u, 'utf8').toString('base64url')
  const html = `<ol id="b_results">
    <li class="b_algo" data-id="1"><h2><a href="https://www.bing.com/ck/a?&u=a1${b64('https://nodejs.org/en/download')}">Download Node.js</a></h2><p class="b_lineclamp2">Official Node.js download page.</p></li>
    <li class="b_algo" data-id="2"><h2><a href="https://www.bing.com/ck/a?&u=a1${b64('https://nodejs.org/en/download?utm_source=bing')}">Download Node.js</a></h2><p>Duplicate with tracking param.</p></li>
    <li class="b_algo" data-id="3"><h2><a href="https://www.bing.com/ck/a?&u=a1${b64('https://www.w3schools.com/nodejs/')}">Node.js Tutorial - W3Schools</a></h2><p>Learn Node.js.</p></li>
    <li class="b_algo"><h2><a href="https://www.bing.com/aclick?u=ad">Ad internal</a></h2><p>Ignored.</p></li>
  </ol>`
  const results = parseBingHtml(html)
  assert.equal(results.length, 2, 'tracking-param duplicate is de-duplicated')
  assert.equal(results[0].url, 'https://nodejs.org/en/download')
  assert.equal(results[0].title, 'Download Node.js')
  assert.match(results[0].snippet, /Official Node.js/)
  assert.equal(results[1].url, 'https://www.w3schools.com/nodejs/')
})

test('parseSoHtml extracts res-list-summary snippets, real targets and dedupes', () => {
  const html = `<ul class="res-list">
    <li class="res-list"><h3><a href="https://so.com/redirect?u=1" data-mdurl="https://blog.csdn.net/a/article/details/1">决策树算法详解</a></h3>
      <span class="res-list-summary" data-result-summary>决策树是一种常见的机器学习算法。</span></li>
    <li class="res-list"><h3><a href="https://so.com/redirect?u=2" data-mdurl="https://www.cnblogs.com/b/p/2.html">决策树算法 - 博客园</a></h3>
      <span class="res-list-summary">本文了解决策树的原理。</span></li>
    <li class="res-list"><h3><a href="https://so.com/redirect?u=3" data-mdurl="https://www.cnblogs.com/b/p/2.html?utm_source=so">重复结果</a></h3>
      <span class="res-list-summary">重复。</span></li>
  </ul>`
  const results = parseSoHtml(html)
  assert.equal(results.length, 2, 'canonical duplicate dropped')
  assert.equal(results[0].url, 'https://blog.csdn.net/a/article/details/1', 'uses data-mdurl, not the redirector')
  assert.equal(results[0].title, '决策树算法详解')
  assert.match(results[0].snippet, /机器学习算法/)
  assert.equal(results[1].url, 'https://www.cnblogs.com/b/p/2.html')
})

test('keepSource keeps short alphanumeric model names and drops bare numbers', () => {
  assert.equal(keepSource({ url: 'https://example.com/a', title: 'GPT-4o', snippet: '' }), true)
  assert.equal(keepSource({ url: 'https://example.com/a', title: 'Node 22', snippet: '' }), true)
  assert.equal(keepSource({ url: 'https://example.com/a', title: 'Python 3.15', snippet: '' }), true)
  assert.equal(keepSource({ url: 'https://example.com/a', title: '2024', snippet: '' }), false)
  assert.equal(keepSource({ url: 'https://example.com/a', title: '123.45', snippet: '' }), false)
  assert.equal(keepSource({ url: 'https://ranks.hao.360.com/x', title: '360文库', snippet: '' }), false)
})

/* ------------------------------------------------------------------ *
 * HTTP path: 360 paging and outbound headers
 * ------------------------------------------------------------------ */

test('fetchEnginePage sends the index-matched Accept-Language header', async () => {
  const validPage = '<ol id="b_results"><li class="b_algo"><h2><a href="https://example.org/a">Example A</a></h2><p>Snippet</p></li></ol>'
  const stub = stubFetch(() => validPage)
  try {
    await fetchEnginePage('bing', uniqueCnQuery(), 1, Date.now() + 5000)
    assert.equal(stub.calls[0].init.headers['Accept-Language'], 'zh-CN,zh;q=0.9,en;q=0.8')
    assert.match(stub.calls[0].url, /ensearch=0/)

    await fetchEnginePage('bing', uniqueEnQuery('Node.js sqlite DatabaseSync example header'), 1, Date.now() + 5000)
    assert.equal(stub.calls[1].init.headers['Accept-Language'], 'en-US,en;q=0.9,zh-CN;q=0.8')
    assert.match(stub.calls[1].url, /ensearch=1/)
  } finally {
    stub.restore()
  }
})

test('360 uses the m.so.com mobile endpoint and stops paging when a page adds nothing', async () => {
  const page1Url = 'https://blog.csdn.net/a/article/details/1'
  const html = `<div class="g-card res-list" data-pcurl="${page1Url}"><a class=alink href="https://m.so.com/jump?u=x"><h3 class="res-title">决策树算法详解</h3><p class="g-main summary">来自第一页。</p></a></div>`
  const stub = stubFetch(() => html)
  const before = engineBlockedUntil.get('so')
  resetSoHealth()
  try {
    const results = await attemptSearchHttp('so', uniqueCnQuery(), 8, Date.now() + 8000)
    // R4: paging is enabled but health-gated. The stub repeats page 1 for every URL, so
    // page 2 contributes nothing new and the walk stops before page 3 (SO_PAGES = 2).
    assert.equal(stub.calls.length, 2, 'page 1 plus exactly one health-budgeted follow-up')
    assert.match(stub.calls[0].url, /^https:\/\/m\.so\.com\/s\?q=/)
    assert.ok(!stub.calls[0].url.includes('&pn='), 'page 1 carries no pn parameter')
    assert.match(stub.calls[1].url, /&pn=2$/, 'the follow-up is page 2')
    assert.match(stub.calls[0].init.headers['User-Agent'], /Mobile/)
    assert.equal(results.sources.length, 1)
    assert.equal(results.sources[0].url, page1Url)
    assert.equal(results.sources[0].title, '决策树算法详解')
    assert.equal(results.sources[0].snippet, '来自第一页。')
  } finally {
    stub.restore()
    resetSoHealth()
    if (before === undefined) engineBlockedUntil.delete('so')
    else engineBlockedUntil.set('so', before)
    clearPageCache()
  }
})

test('search over the full HTTP path returns citeable Bing URLs for an English query', async () => {
  const harness = createHarness()
  const target = 'https://docs.npmjs.com/downloading-and-installing-node-js-and-npm'
  const b64 = Buffer.from(target, 'utf8').toString('base64url')
  // Unique query so a stale row in the persistent SQLite page cache (shared with
  // live probes) can never make this test pass/fetch from a different fixture.
  const query = `Node sqlite DatabaseSync example testcase ${process.pid}`
  const stub = stubFetch((url) => {
    if (url.includes('bing.com')) {
      return `<ol id="b_results"><li class="b_algo"><h2><a href="https://www.bing.com/ck/a?&u=a1${b64}">Downloading and installing Node.js and npm - npm Docs</a></h2><p class="b_lineclamp2">npm documentation.</p></li></ol>`
    }
    throw new Error(`unexpected fetch ${url}`)
  })
  try {
    clearPageCache()
    engineBlockedUntil.clear()
    const result = await harness.providers.search.search({ query, maxResults: 4 })
    assert.ok(result.sources.length >= 1)
    assert.equal(result.sources[0].url, target, 'ck/a redirect unwrapped on the real search path')
    assert.match(result.sources[0].snippet, /npm documentation/)
  } finally {
    stub.restore()
    engineBlockedUntil.clear()
    clearPageCache()
    await harness.dispose()
  }
})
