import './setup-cache.mjs'
/**
 * R4 search-quality scope: 360's short healthy window.
 *
 * Everything here is offline. The point of the scope is that m.so.com answers with real
 * cards for only ~2–3 consecutive requests before it redirects to qcaptcha, so the plugin
 * has to (a) recognise the limiter on the cheap hop, (b) stop spending extra requests when
 * the window is used up, (c) keep 360 requests from leaving together, and (d) fall back to
 * Bing without probing the throttled host again. Those are state-machine decisions, so
 * they are tested against the exported hooks rather than against a live engine.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { stubFetch, createHarness } from './helpers.mjs'
import {
  soSearchUrl, isSoCaptchaRedirect, isSoBlockedHtml,
  soHealth, resetSoHealth, resetSoPacing, soBudgetAvailable, noteSoOutcome, soProbeCooldownMs,
  soEndpoints,
  SO_REQUEST_GAP_MS, SO_HEALTH_MAX_REQUESTS, SO_PAGING_ENABLED, SO_PAGES,
  SO_PROBE_COOLDOWN_MS, SO_PROBE_BACKOFF_MAX_MS,
  attemptSearchHttp, clearPageCache, engineBlockedUntil, parseBingHtml, parseSoHtml,
} from '../index.js'

/** A Chinese query that cannot collide with a cached page from another test or probe. */
const uniqueCn = (suffix = '') => `决策树 算法 限流${String(Date.now())}${suffix}`

/** One m.so.com result card with a distinct URL and title. */
function soCard(n, tag = 'p1') {
  return `<div class="g-card res-list" data-pcurl="https://blog.csdn.net/r4q/${tag}/${n}">`
    + `<a class=alink href="https://m.so.com/jump?u=${n}"><h3 class="res-title">决策树 算法教程 ${tag}-${n}</h3>`
    + `<p class="g-main summary">决策树 算法的实现说明，来自第${tag}页第${n}条。</p></a></div>`
}

function soPage(tag, count) {
  return Array.from({ length: count }, (_, i) => soCard(i + 1, tag)).join('')
}

/** The qcaptcha hop exactly as measured: 302 with a location header, empty body. */
function captchaRedirect() {
  return {
    status: 302,
    headers: new Headers({ location: 'http://qcaptcha.so.com/?ret=https%3A%2F%2Fm.so.com%2Fs%3Fq%3Dx' }),
    text: async () => '',
  }
}

function reset() {
  clearPageCache()
  engineBlockedUntil.clear()
  resetSoHealth()
  resetSoPacing()
}

/** Let any leaked in-flight fetch settle before the stub is restored. */
const settle = () => new Promise(resolve => setTimeout(resolve, 5))

/* ------------------------------------------------------------------ *
 * URL construction and limiter recognition (pure)
 * ------------------------------------------------------------------ */

test('soSearchUrl builds page 1 without pn and page N with pn=N', () => {
  assert.equal(soSearchUrl('决策树 算法'), 'https://m.so.com/s?q=%E5%86%B3%E7%AD%96%E6%A0%91%20%E7%AE%97%E6%B3%95')
  assert.equal(soSearchUrl('决策树 算法', 2), 'https://m.so.com/s?q=%E5%86%B3%E7%AD%96%E6%A0%91%20%E7%AE%97%E6%B3%95&pn=2')
  assert.equal(soSearchUrl('a&b=c', 3), 'https://m.so.com/s?q=a%26b%3Dc&pn=3')
  // `+` and `%20` are both accepted by 360; the plugin standardises on %20 so the probe
  // script and the request path cannot drift apart.
  assert.ok(!soSearchUrl('a b').includes('+'))
})

test('isSoCaptchaRedirect recognises the limiter hop and nothing else', () => {
  assert.equal(isSoCaptchaRedirect(302, 'http://qcaptcha.so.com/?ret=x'), true)
  assert.equal(isSoCaptchaRedirect(307, 'https://qcaptcha.so.com/'), true)
  assert.equal(isSoCaptchaRedirect(302, 'https://m.so.com/so/jump?u=x'), false, 'ordinary result redirect')
  assert.equal(isSoCaptchaRedirect(200, 'http://qcaptcha.so.com/'), false, 'status must be a redirect')
  assert.equal(isSoCaptchaRedirect(302, ''), false)
  assert.equal(isSoCaptchaRedirect(302, undefined), false)
})

/* ------------------------------------------------------------------ *
 * Health window state machine
 * ------------------------------------------------------------------ */

test('health window grants a bounded number of requests and then closes', () => {
  reset()
  assert.equal(soBudgetAvailable(), false, 'no window before any successful answer')
  for (let i = 1; i <= SO_HEALTH_MAX_REQUESTS; i++) {
    noteSoOutcome(false)
    assert.equal(soHealth.requests, i)
    assert.equal(soBudgetAvailable(), i < SO_HEALTH_MAX_REQUESTS, `budget after ${i} request(s)`)
  }
})

test('a block resets the window and opens an exponential probe backoff', () => {
  reset()
  noteSoOutcome(false)
  noteSoOutcome(false)
  assert.ok(soBudgetAvailable())
  noteSoOutcome(true)
  assert.equal(soHealth.requests, 0, 'a block discards whatever budget was left')
  assert.equal(soHealth.blocks, 1)
  assert.equal(soBudgetAvailable(), false)
  assert.equal(soProbeCooldownMs(), SO_PROBE_COOLDOWN_MS, 'first block waits the base cooldown')
  noteSoOutcome(true)
  assert.equal(soProbeCooldownMs(), SO_PROBE_COOLDOWN_MS * 2, 'a second block doubles it')
  for (let i = 0; i < 12; i++) noteSoOutcome(true)
  assert.equal(soProbeCooldownMs(), SO_PROBE_BACKOFF_MAX_MS, 'the backoff is capped')
  noteSoOutcome(false)
  assert.equal(soHealth.blocks, 0, 'a clean answer clears the streak')
  assert.equal(soProbeCooldownMs(), SO_PROBE_COOLDOWN_MS)
})

/* ------------------------------------------------------------------ *
 * Request pacing
 * ------------------------------------------------------------------ */

test('360 requests are spaced by SO_REQUEST_GAP_MS', async () => {
  reset()
  const stub = stubFetch(() => soPage('p1', 3))
  try {
    const start = Date.now()
    await attemptSearchHttp('so', uniqueCn('gap'), 1, Date.now() + 8000)
    // maxResults 1 means page 1 already fills the request, so exactly one request is sent.
    assert.equal(stub.calls.length, 1)
    await attemptSearchHttp('so', uniqueCn('gap2'), 1, Date.now() + 8000)
    const elapsed = Date.now() - start
    assert.ok(elapsed >= SO_REQUEST_GAP_MS - 50, `second request waited for the gap (${elapsed}ms)`)
  } finally {
    await settle()
    stub.restore()
    reset()
  }
})

test('a 360 page that cannot fit the pacing gap is skipped, not sent late', async () => {
  reset()
  const stub = stubFetch(() => soPage('p1', 3))
  try {
    // Burn the first request so the gap is active.
    await attemptSearchHttp('so', uniqueCn('burn'), 1, Date.now() + 8000)
    const callsBefore = stub.calls.length
    await assert.rejects(
      attemptSearchHttp('so', uniqueCn('tight'), 4, Date.now() + 400),
      (error) => error.code === 'WEB_SEARCH_TIMEOUT',
    )
    assert.equal(stub.calls.length, callsBefore, 'no request left the process for a page it could not read')
    // A caller that gives up must not leave a request running behind it either.
    await new Promise(resolve => setTimeout(resolve, SO_REQUEST_GAP_MS + 300))
    assert.equal(stub.calls.length, callsBefore, 'the abandoned fetch never reached the engine')
  } finally {
    await settle()
    stub.restore()
    reset()
  }
})

/* ------------------------------------------------------------------ *
 * Paging, gated on health
 * ------------------------------------------------------------------ */

test('paging is enabled and page 2 is fused with page 1, duplicates dropped', async () => {
  assert.equal(SO_PAGING_ENABLED, true)
  assert.equal(SO_PAGES, 2)
  reset()
  const stub = stubFetch((url) => {
    if (!url.includes('&pn=')) return soPage('p1', 5)
    // Page 2 repeats one page-1 row and adds three new ones: 8 unique rows total.
    return soCard(1, 'p1') + soPage('p2', 3)
  })
  try {
    const result = await attemptSearchHttp('so', uniqueCn('page'), 10, Date.now() + 12000)
    assert.equal(stub.calls.length, 2, 'page 1 and page 2')
    assert.match(stub.calls[1].url, /&pn=2$/)
    const urls = result.sources.map(s => s.url)
    assert.equal(urls.length, 8)
    assert.equal(new Set(urls).size, 8, 'the repeated row appears once')
    assert.ok(urls.includes('https://blog.csdn.net/r4q/p2/2'), 'page 2 contributed new rows')
  } finally {
    await settle()
    stub.restore()
    reset()
  }
})

test('a spent health window suppresses the extra page but keeps page 1', async () => {
  reset()
  // Exhaust the window with successful answers before the paged search.
  for (let i = 0; i < SO_HEALTH_MAX_REQUESTS; i++) noteSoOutcome(false)
  const stub = stubFetch(() => soPage('p1', 3))
  try {
    const result = await attemptSearchHttp('so', uniqueCn('spent'), 10, Date.now() + 12000)
    assert.equal(stub.calls.length, 1, 'no follow-up page when the window is spent')
    assert.ok(!stub.calls[0].url.includes('&pn='))
    assert.equal(result.sources.length, 3, 'page 1 rows are never withheld')
  } finally {
    await settle()
    stub.restore()
    reset()
  }
})

test('a full first page stops paging without spending the window', async () => {
  reset()
  const stub = stubFetch(() => soPage('p1', 8))
  try {
    const result = await attemptSearchHttp('so', uniqueCn('full'), 6, Date.now() + 12000)
    assert.equal(stub.calls.length, 1)
    assert.equal(result.sources.length, 6)
    assert.equal(result.truncated, true)
  } finally {
    await settle()
    stub.restore()
    reset()
  }
})

/* ------------------------------------------------------------------ *
 * Limiter recognition on the fetch path
 * ------------------------------------------------------------------ */

test('a qcaptcha 302 is recognised without following it, and rests 360', async () => {
  reset()
  const stub = stubFetch(() => captchaRedirect())
  try {
    await assert.rejects(
      attemptSearchHttp('so', uniqueCn('captcha'), 8, Date.now() + 8000),
      (error) => error.code === 'WEB_SEARCH_BLOCKED',
    )
    // m.so.com and www.so.com have separate limiters, so both hosts are tried once before
    // the engine as a whole is rested.
    assert.equal(stub.calls.length, 2, 'mobile then desktop, each without following the redirect')
    assert.match(stub.calls[0].url, /^https:\/\/m\.so\.com\//)
    assert.match(stub.calls[1].url, /^https:\/\/www\.so\.com\//)
    assert.ok(stub.calls.every(c => c.init.redirect === 'manual'), 'redirects are never followed')
    const until = engineBlockedUntil.get('so') ?? 0
    assert.ok(until > Date.now(), '360 is put on cooldown')
    assert.ok(until - Date.now() <= SO_PROBE_COOLDOWN_MS + 1000, 'with the probe cooldown, not a 10-minute ban')
    assert.equal(soHealth.blocks, 1)
    assert.ok((soEndpoints.mobile.blockedUntil ?? 0) > Date.now(), 'mobile host rested')
    assert.ok((soEndpoints.desktop.blockedUntil ?? 0) > Date.now(), 'desktop host rested')
  } finally {
    await settle()
    stub.restore()
    reset()
  }
})

test('the rate-limit page body is still recognised (HTTP 200 shape)', async () => {
  reset()
  const blocked = '<html><head><title>访问异常页面</title></head><body>请输入验证码</body></html>'
  assert.equal(isSoBlockedHtml(blocked), true)
  const stub = stubFetch(() => blocked)
  try {
    await assert.rejects(
      attemptSearchHttp('so', uniqueCn('blockbody'), 8, Date.now() + 8000),
      (error) => error.code === 'WEB_SEARCH_BLOCKED',
    )
    assert.equal(stub.calls.length, 2, 'each host is tried once before 360 is rested')
  } finally {
    await settle()
    stub.restore()
    reset()
  }
})

/* ------------------------------------------------------------------ *
 * Fallback through the public provider
 * ------------------------------------------------------------------ */

test('a throttled 360 falls back to Bing for a mixed how-to query and is not probed again', async () => {
  const harness = createHarness()
  const query = uniqueCn(' 如何用 Python 实现')
  const bingHtml = `<ol id="b_results">
    <li class="b_algo"><h2><a href="https://blog.csdn.net/x/article/details/1">Python 决策树实现教程 - CSDN</a></h2><p class="b_lineclamp2">sklearn 决策树代码示例。</p></li>
    <li class="b_algo"><h2><a href="https://cloud.tencent.com/developer/article/2">如何用 Python 构建决策树</a></h2><p class="b_lineclamp2">使用 sklearn DecisionTreeClassifier。</p></li>
  </ol>`
  const stub = stubFetch((url) => {
    if (url.startsWith('https://m.so.com/') || url.startsWith('https://www.so.com/')) return captchaRedirect()
    if (url.includes('bing.com')) return bingHtml
    throw new Error(`unexpected fetch ${url}`)
  })
  const soCalls = () => stub.calls.filter(c => c.url.startsWith('https://m.so.com/') || c.url.startsWith('https://www.so.com/')).length
  try {
    reset()
    const first = await harness.providers.search.search({ query, maxResults: 4 })
    assert.ok(first.sources.length >= 1, 'Bing answered the mixed query')
    const bingUrls = new Set(parseBingHtml(bingHtml).map(s => s.url))
    assert.ok(first.sources.every(s => bingUrls.has(s.url)), 'only Bing rows are returned')
    assert.equal(soCalls(), 2, 'each 360 host is probed once before Bing takes over')

    const second = await harness.providers.search.search({ query: `${query} 原理`, maxResults: 4 })
    assert.ok(second.sources.length >= 1)
    assert.equal(soCalls(), 2, 'a resting 360 is skipped instead of probed again')
  } finally {
    stub.restore()
    reset()
    await harness.dispose()
  }
})

test('a healthy 360 answers a mixed how-to query without touching Bing', async () => {
  const harness = createHarness()
  const query = uniqueCn(' 如何用 Python 实现')
  const html = soPage('p1', 4)
  const stub = stubFetch((url) => {
    if (url.startsWith('https://m.so.com/')) return html
    throw new Error(`unexpected fetch ${url}`)
  })
  try {
    reset()
    const result = await harness.providers.search.search({ query, maxResults: 4 })
    const soRows = new Set(parseSoHtml(html).map(s => s.url))
    assert.ok(result.sources.length >= 1)
    assert.ok(result.sources.every(s => soRows.has(s.url)), '360 rows are used while it is healthy')
    assert.ok(!stub.calls.some(c => c.url.includes('bing.com')), 'Bing is not spent as a fallback')
  } finally {
    stub.restore()
    reset()
    await harness.dispose()
  }
})
