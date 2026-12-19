import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stubFetch, createHarness } from './helpers.mjs'
import { parseSoHtml, parseBingHtml, isSoBlockedHtml, clearPageCache, engineBlockedUntil } from '../index.js'

/** Mobile 360 snapshots captured on 2026-12-19 from m.so.com with a mobile UA. */
const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')

const cnNum = (n) => String(n).split('').map(d => '零一二三四五六七八九'[Number(d)]).join('')
const uniqueCnQuery = (base) => `${base} 测试${cnNum(Date.now() % 10000)}`

/* ------------------------------------------------------------------ *
 * Mobile card parsing
 * ------------------------------------------------------------------ */

test('parseSoHtml extracts m.so.com data-pcurl cards with titles, snippets and real targets', () => {
  const decision = parseSoHtml(fixture('mso-decision-tree.html'))
  // 7 data-pcurl cards in the snapshot, 1 is an ai.so.com vertical and is dropped as internal.
  assert.equal(decision.length, 6)
  assert.equal(decision[0].title, '决策树原理详解 CSDN博客')
  assert.equal(decision[0].url, 'https://blog.csdn.net/sxf1061926959/article/details/78132949')
  assert.match(decision[0].snippet, /决策树模型的基本概念/)
  assert.ok(decision.every(s => s.snippet.length > 0), 'every mobile card carries its summary')
  assert.ok(decision.every(s => !/^https?:\/\/([^/]+\.)?so\.com\//.test(s.url)), 'no so.com redirector survives')
  assert.ok(!decision.some(s => s.url.includes('m.so.com/jump')), 'data-pcurl wins over the jump href')

  const python = parseSoHtml(fixture('mso-python.html'))
  assert.equal(python.length, 7)
  assert.equal(python[0].title, 'python决策树算法的实现步骤 Python教程')
  assert.match(python[0].snippet, /实现决策树/)
  assert.ok(!python.some(s => s.url.includes('ai.so.com')), '360 AI vertical is internal')

  const weather = parseSoHtml(fixture('mso-weather.html'))
  assert.equal(weather.length, 9)
  assert.equal(weather[0].url, 'https://m.weather.com.cn/mweather/101010100.shtml')
  assert.match(weather[0].snippet, /北京天气预报/)

  const ai = parseSoHtml(fixture('mso-ai.html'))
  assert.equal(ai.length, 7)
  assert.match(ai[0].title, /2026最新AI大模型排行榜/)
})

test('m.so.com rate-limit page is detected and parses to zero sources', () => {
  const blocked = fixture('mso-blocked.html')
  assert.equal(isSoBlockedHtml(blocked), true)
  assert.equal(parseSoHtml(blocked).length, 0)
  assert.equal(isSoBlockedHtml(fixture('mso-decision-tree.html')), false)
})

/* ------------------------------------------------------------------ *
 * Search path
 * ------------------------------------------------------------------ */

test('Chinese query over the mobile endpoint returns the parsed mobile cards', async () => {
  const harness = createHarness()
  const query = uniqueCnQuery('决策树 算法 原理')
  const stub = stubFetch((url) => {
    if (url.startsWith('https://m.so.com/s?q=')) return fixture('mso-decision-tree.html')
    throw new Error(`unexpected fetch ${url}`)
  })
  try {
    clearPageCache()
    engineBlockedUntil.clear()
    const result = await harness.providers.search.search({ query, maxResults: 6 })
    assert.equal(result.sources.length, 6)
    const urls = result.sources.map(s => s.url)
    assert.equal(new Set(urls).size, 6)
    assert.ok(urls.includes('https://blog.csdn.net/sxf1061926959/article/details/78132949'), 'first parsed card survived reranking')
    assert.ok(result.sources.some(s => s.title === '决策树原理详解 CSDN博客'))
    assert.ok(result.sources.every(s => s.snippet), 'snippets survive the full search path')
    assert.ok(stub.calls.some(c => c.url.startsWith('https://m.so.com/s?q=')))
    const soCall = stub.calls.find(c => c.url.startsWith('https://m.so.com/s?q='))
    assert.match(soCall.init.headers['User-Agent'], /Mobile/)
  } finally {
    stub.restore()
    engineBlockedUntil.clear()
    clearPageCache()
    await harness.dispose()
  }
})

test('rate-limited 360 falls back to Bing and is skipped while cooling down', async () => {
  const harness = createHarness()
  const query = uniqueCnQuery('决策树 算法 限流回退')
  const stub = stubFetch((url) => {
    if (url.startsWith('https://m.so.com/s?q=')) return fixture('mso-blocked.html')
    if (url.includes('bing.com')) return fixture('bing-cn.html')
    throw new Error(`unexpected fetch ${url}`)
  })
  const norm = (u) => { try { return decodeURI(u) } catch { return u } }
  const bingUrls = new Set(parseBingHtml(fixture('bing-cn.html')).map(r => norm(r.url)))
  const soCalls = () => stub.calls.filter(c => c.url.startsWith('https://m.so.com/')).length
  try {
    clearPageCache()
    engineBlockedUntil.clear()
    const first = await harness.providers.search.search({ query, maxResults: 4 })
    assert.ok(first.sources.length >= 1, 'Bing fallback answered the Chinese query')
    assert.ok(first.sources.every(s => bingUrls.has(norm(s.url))), 'Bing results are returned after 360 is blocked')
    assert.ok((engineBlockedUntil.get('so') ?? 0) > Date.now(), '360 is put in cooldown after the block page')
    assert.equal(soCalls(), 1, 'the block page is not retried')

    const second = await harness.providers.search.search({ query: `${query} 二`, maxResults: 4 })
    assert.ok(second.sources.length >= 1)
    assert.equal(soCalls(), 1, 'a cooling-down 360 is skipped, not probed again')
  } finally {
    stub.restore()
    engineBlockedUntil.clear()
    clearPageCache()
    await harness.dispose()
  }
})
