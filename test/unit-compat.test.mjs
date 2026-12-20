import './setup-cache.mjs'
/**
 * Offline unit tests for the DSH seam compatibility workstream.
 *
 * Every test here is mocked: no real browser, no real network. Browser lifecycle tests
 * use the internal `__setBrowserTestHooks` seam to install fake connect/launch functions.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHarness, stubFetch, htmlResponse, textResponse, waitFor, TEST_CONFIG } from './helpers.mjs'
import {
  apply,
  __setBrowserTestHooks,
  __browserState,
  clampNumber,
  clampMaxResults,
  sanitizeCdpUrl,
  normalizeSearchResult,
  getEngineBrowser,
  getChromiumBrowser,
  getLightpandaBrowser,
  closeSharedBrowser,
  noteLightpandaFailure,
  runFetch,
  MAX_RESULTS_CAP,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_FETCH_TIMEOUT_MS,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_IDLE_MS,
  setDnsResolverForTests,
} from '../index.js'

// Hermetic DNS: the article fetch path resolves the host via `assertHostResolvesPublic`.
// Pin a fake public resolver so mocked-fetch tests never depend on real DNS availability.
setDnsResolverForTests(async () => [{ address: '93.184.216.34', family: 4 }])

/** A minimal Cordis context so `apply` can register providers without a running Host. */
function testCtx() {
  return {
    web: {
      registerSearchProvider() { return () => {} },
      registerFetchProvider() { return () => {} },
    },
    effect(fn) { this._cleanup = fn },
  }
}
function applyTest(config = {}) {
  return apply(testCtx(), config)
}

// ---------------------------------------------------------------------------
// Config sanitisation
// ---------------------------------------------------------------------------

test('clampNumber: rejects NaN/Infinity/strings-with-garbage, clamps range', () => {
  assert.equal(clampNumber(NaN, 1, 10, 5), 5)
  assert.equal(clampNumber(Infinity, 1, 10, 5), 5)
  assert.equal(clampNumber(undefined, 1, 10, 5), 5)
  assert.equal(clampNumber('abc', 1, 10, 5), 5)
  assert.equal(clampNumber(-3, 1, 10, 5), 1)
  assert.equal(clampNumber(999, 1, 10, 5), 10)
  assert.equal(clampNumber(3.9, 1, 10, 5, true), 3)
})

test('clampMaxResults: invalid values fall back, huge values clamp to cap', () => {
  assert.equal(clampMaxResults(undefined), 8)
  assert.equal(clampMaxResults('not a number'), 8)
  assert.equal(clampMaxResults(0), 1)
  assert.equal(clampMaxResults(-7), 1)
  assert.equal(clampMaxResults(2.9), 2)
  assert.equal(clampMaxResults(100000), MAX_RESULTS_CAP)
})

test('sanitizeCdpUrl: accepts http(s) with port, rejects malformed/port-less', () => {
  assert.equal(sanitizeCdpUrl('http://127.0.0.1:9222'), 'http://127.0.0.1:9222/')
  assert.equal(sanitizeCdpUrl('https://example.com:1234/cdp'), 'https://example.com:1234/cdp')
  assert.equal(sanitizeCdpUrl('http://127.0.0.1'), undefined)
  assert.equal(sanitizeCdpUrl('ftp://127.0.0.1:9222'), undefined)
  assert.equal(sanitizeCdpUrl('not a url'), undefined)
})

test('apply re-derives every setting on re-apply and clamps invalid values', () => {
  try {
    applyTest({
      ...TEST_CONFIG,
      timeoutMs: 90000,
      fetchTimeoutMs: -1,
      maxConcurrency: 99,
      idleMs: NaN,
      lightpandaCdpUrl: 'http://127.0.0.1:9333',
      lightpandaBin: '/tmp/custom-lp',
      lightpandaAutoStart: false,
      lightpandaFailThreshold: 0,
      lightpandaCooldownMs: 10,
    })
    let state = __browserState()
    assert.equal(state.timeoutMs, 90000)
    // -1 is clamped up to the minimum allowed timeout (1000 ms), not the default.
    assert.equal(state.fetchTimeoutMs, 1000)
    assert.equal(state.maxConcurrency, 16)
    assert.equal(state.idleMs, DEFAULT_IDLE_MS)
    assert.equal(state.lightpandaCdpUrl, 'http://127.0.0.1:9333/')
    assert.equal(state.lightpandaBin, '/tmp/custom-lp')
    assert.equal(state.lightpandaAutoStart, false)
    assert.equal(state.lightpandaFailThreshold, 1)
    assert.equal(state.lightpandaCooldownMs, 10)

    // A second apply with a minimal config resets all derived settings to defaults.
    applyTest({})
    state = __browserState()
    assert.equal(state.timeoutMs, DEFAULT_TIMEOUT_MS)
    assert.equal(state.fetchTimeoutMs, DEFAULT_FETCH_TIMEOUT_MS)
    assert.equal(state.maxConcurrency, DEFAULT_MAX_CONCURRENCY)
    assert.equal(state.idleMs, DEFAULT_IDLE_MS)
    assert.equal(state.lightpandaCdpUrl, 'http://127.0.0.1:9222/')
    assert.equal(state.lightpandaBin, process.env.LIGHTPANDA_BIN || '/usr/local/bin/lightpanda')
    assert.equal(state.lightpandaAutoStart, true)
    assert.equal(state.lightpandaFailThreshold, 3)
    assert.equal(state.lightpandaCooldownMs, 600000)
    assert.equal(state.lightpandaBlockedUntil, 0)
    assert.equal(state.lightpandaFailCount, 0)
  } finally {
    __setBrowserTestHooks({})
    applyTest(TEST_CONFIG)
  }
})

test('apply accepts lightpandaPort and rejects invalid browserEngine', () => {
  try {
    applyTest({ lightpandaPort: 9333, browserEngine: 'BAD_ENGINE' })
    assert.equal(__browserState().browserEngine, 'lightpanda')
    assert.equal(__browserState().lightpandaCdpUrl, 'http://127.0.0.1:9333/')
    applyTest({ browserEngine: 'CHROMIUM' })
    assert.equal(__browserState().browserEngine, 'chromium')
  } finally {
    applyTest(TEST_CONFIG)
  }
})

// ---------------------------------------------------------------------------
// available() / provider registration matrix
// ---------------------------------------------------------------------------

test('available() is true with no browser binary and no Playwright (HTTP works)', () => {
  try {
    __setBrowserTestHooks({ fetchAvailable: true })
    applyTest({
      ...TEST_CONFIG,
      browserEngine: 'lightpanda',
      lightpandaBin: '/nonexistent/path/to/lightpanda',
    })
    const harness = createHarness({ lightpandaBin: '/nonexistent/path/to/lightpanda' })
    try {
      assert.equal(harness.providers.search.available(), true)
      assert.equal(harness.providers.fetch.available(), true)
    } finally {
      // createHarness applied its own config; restore state below.
      void harness
    }
  } finally {
    __setBrowserTestHooks({})
    applyTest(TEST_CONFIG)
  }
})

test('available() is false when the Host has no Web fetch', () => {
  try {
    __setBrowserTestHooks({ fetchAvailable: false })
    const harness = createHarness()
    assert.equal(harness.providers.search.available(), false)
    assert.equal(harness.providers.fetch.available(), false)
  } finally {
    __setBrowserTestHooks({})
  }
})

test('provider registration works with and without fetch capability and tools', () => {
  const withAll = createHarness()
  try {
    assert.ok(withAll.providers.search)
    assert.ok(withAll.providers.fetch)
    assert.equal(withAll.tools.length, 1)
  } finally {
    void withAll.dispose()
  }
  const noFetch = createHarness({}, { fetchProvider: false })
  try {
    assert.ok(noFetch.providers.search)
    assert.equal(noFetch.providers.fetch, null)
  } finally {
    void noFetch.dispose()
  }
  const noTools = createHarness({}, { tools: false })
  try {
    assert.ok(noTools.providers.search)
    assert.equal(noTools.tools.length, 0)
  } finally {
    void noTools.dispose()
  }
})

test('missing ctx.get and ctx.tools never crash apply or dispose', async () => {
  const providers = {}
  const ctx = {
    web: { registerSearchProvider(p) { providers.search = p; return () => { providers.search = null } } },
    effect(fn) { const cleanup = fn(); this._cleanup = cleanup },
  }
  assert.doesNotThrow(() => apply(ctx, TEST_CONFIG))
  assert.ok(providers.search)
  await ctx._cleanup()
})

// ---------------------------------------------------------------------------
// Result contract: source shape, dedupe, truncation, error codes, cancellation
// ---------------------------------------------------------------------------

test('normalizeSearchResult dedupes, strips extra fields and sets truncated', () => {
  const result = normalizeSearchResult({
    content: 'hello',
    sources: [
      { url: 'https://a.test/1', title: 'A', snippet: 'a', extra: 'dropped' },
      { url: 'https://a.test/1', title: 'duplicate' },
      { url: 'https://a.test/2', title: 'B', snippet: 'b' },
      null,
      {},
      { snippet: 'no url' },
    ],
    truncated: false,
  }, 1)
  assert.deepEqual(result, {
    content: 'hello',
    sources: [{ url: 'https://a.test/1', title: 'A', snippet: 'a' }],
    truncated: true,
  })
})

test('search maxResults clamps and search results are deduped/normalized', async () => {
  const harness = createHarness()
  // Rows echo the query word so the answer stays on topic (R7 trims a wholly off-topic
  // answer to three rows, which would make this test measure the topic filter instead of
  // the maxResults clamp). The same word is reused on purpose, so the page cache serves
  // the same 30-row page to every call below.
  const word = `zonk${Math.random().toString(36).slice(2)}`
  const unique = () => word
  const page = `<ol id="b_results">${Array.from({ length: 30 }, (_, i) =>
    `<li class="b_algo"><h2><a href="https://example.org/${i}">${word} Title ${i}</a></h2><p>${word} snippet ${i}</p></li>`,
  ).join('')}</ol>`
  const stub = stubFetch((url) => url.includes('bing.com') ? htmlResponse(page) : undefined)
  try {
    const result = await harness.providers.search.search({ query: unique(), maxResults: 2 })
    assert.equal(result.sources.length, 2)
    assert.equal(result.truncated, true)
    for (const s of result.sources) {
      assert.deepEqual(Object.keys(s).sort(), ['snippet', 'title', 'url'])
    }

    const huge = await harness.providers.search.search({ query: unique(), maxResults: 1e9 })
    assert.equal(huge.sources.length, MAX_RESULTS_CAP)
    assert.equal(huge.truncated, true)

    const bad = await harness.providers.search.search({ query: unique(), maxResults: -1 })
    // Negative is clamped to the minimum of 1, not silently replaced by the default.
    assert.equal(bad.sources.length, 1)
  } finally {
    stub.restore()
    await harness.dispose()
  }
})

test('search/fetch/tool validate input with structured error codes', async () => {
  const harness = createHarness()
  try {
    await assert.rejects(
      () => harness.providers.search.search({ query: '  ' }),
      (e) => e.code === 'WEB_INVALID_QUERY' && e.message.includes('empty search query'),
    )
    await assert.rejects(
      () => harness.providers.search.search({}),
      (e) => e.code === 'WEB_INVALID_QUERY',
    )
    await assert.rejects(
      () => harness.providers.fetch.fetch({ url: '  ' }),
      (e) => e.code === 'WEB_INVALID_URL',
    )
    await assert.rejects(
      () => harness.providers.fetch.fetch({}),
      (e) => e.code === 'WEB_INVALID_URL',
    )
    await assert.rejects(
      () => harness.tools[0].execute({ queries: [] }),
      (e) => e.code === 'WEB_INVALID_QUERY',
    )
  } finally {
    await harness.dispose()
  }
})

test('aborted signal maps to WEB_SEARCH_CANCELLED before any work', async () => {
  const harness = createHarness()
  try {
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(
      () => harness.providers.search.search({ query: 'example' }, controller.signal),
      (e) => e.code === 'WEB_SEARCH_CANCELLED',
    )
    await assert.rejects(
      () => harness.providers.fetch.fetch({ url: 'https://example.org/' }, controller.signal),
      (e) => e.code === 'WEB_SEARCH_CANCELLED',
    )
    await assert.rejects(
      () => harness.tools[0].execute({ queries: ['example'] }, { signal: controller.signal }),
      (e) => e.code === 'WEB_SEARCH_CANCELLED',
    )
  } finally {
    await harness.dispose()
  }
})

test('fetch non-2xx from HTTP path resolves descriptively, does not throw WEB_FETCH_FAILED', async () => {
  const harness = createHarness()
  const stub = stubFetch((url) => {
    if (url.includes('example.org')) {
      return textResponse('not found', { status: 404, headers: { 'content-type': 'text/plain' } })
    }
    return undefined
  })
  try {
    const result = await harness.providers.fetch.fetch({ url: 'https://example.org/missing' })
    assert.equal(result.statusCode, 404)
    assert.equal(result.body.content, 'not found')
  } finally {
    stub.restore()
    await harness.dispose()
  }
})

// ---------------------------------------------------------------------------
// Browser lifecycle collision (offline via injection seam)
// ---------------------------------------------------------------------------

function makeFakeBrowser(tag, onClose) {
  return {
    tag,
    connected: true,
    on() {},
    isConnected() { return this.connected },
    closeCalls: 0,
    async close() { this.closeCalls += 1; this.connected = false; onClose?.(tag) },
  }
}

test('Lightpanda failure falls back to a distinct Chromium handle, not the Lightpanda handle', async () => {
  const closed = []
  const lp = makeFakeBrowser('lp', (t) => closed.push(t))
  const cr = makeFakeBrowser('cr', (t) => closed.push(t))
  __setBrowserTestHooks({
    probeLightpanda: () => false,
    startLightpandaServe: () => {},
    connectOverCDP: async () => lp,
    chromiumLaunch: async () => cr,
    fetchAvailable: true,
  })
  try {
    applyTest(TEST_CONFIG)
    await assert.rejects(() => getLightpandaBrowser(), /CDP 不可用/)
    // noteLightpandaFailure must not kill the Chromium handle.
    noteLightpandaFailure()
    const browser = await getEngineBrowser()
    assert.equal(browser, cr)
    assert.equal(__browserState().chromiumConnected, true)
    assert.equal(__browserState().lightpandaConnected, false)
    assert.ok(!closed.includes('cr'), 'Chromium was closed by a Lightpanda failure')
  } finally {
    await closeSharedBrowser()
    __setBrowserTestHooks({})
    applyTest(TEST_CONFIG)
  }
})

test('Chromium launch failure is not disguised as a Lightpanda failure', async () => {
  const originalError = new Error('chromium launch exploded')
  __setBrowserTestHooks({
    chromiumLaunch: async () => { throw originalError },
    probeLightpanda: () => false,
    startLightpandaServe: () => {},
    fetchAvailable: true,
  })
  try {
    applyTest({ ...TEST_CONFIG, browserEngine: 'chromium' })
    await assert.rejects(() => getChromiumBrowser(), (e) => e === originalError)
  } finally {
    __setBrowserTestHooks({})
    applyTest(TEST_CONFIG)
  }
})

test('closing one engine leaves the other connected', async () => {
  const lp = makeFakeBrowser('lp')
  const cr = makeFakeBrowser('cr')
  __setBrowserTestHooks({
    probeLightpanda: () => true,
    connectOverCDP: async () => lp,
    chromiumLaunch: async () => cr,
    fetchAvailable: true,
  })
  try {
    applyTest(TEST_CONFIG)
    const lpBrowser = await getLightpandaBrowser()
    const crBrowser = await getChromiumBrowser()
    assert.equal(lpBrowser, lp)
    assert.equal(crBrowser, cr)
    // Simulate closing only the Lightpanda side by dropping its handle through the failure path.
    noteLightpandaFailure()
    assert.equal(__browserState().lightpandaConnected, false)
    assert.equal(__browserState().chromiumConnected, true)
    assert.equal(cr.closeCalls, 0)
  } finally {
    await closeSharedBrowser()
    __setBrowserTestHooks({})
    applyTest(TEST_CONFIG)
  }
})

test('dispose during Chromium launch closes the freshly launched browser', async () => {
  let resolveLaunch
  const cr = makeFakeBrowser('cr')
  cr.on = () => {}
  __setBrowserTestHooks({
    chromiumLaunch: () => new Promise((resolve) => { resolveLaunch = resolve }),
    fetchAvailable: true,
  })
  try {
    applyTest({ ...TEST_CONFIG, browserEngine: 'chromium' })
    const launching = getChromiumBrowser()
    await new Promise((r) => setImmediate(r))
    // Simulate HMR disposal while the launch is still pending.
    await closeSharedBrowser()
    resolveLaunch(cr)
    // The pending launch must reject (not hand back a disposed browser) and must
    // close the fresh browser it just created.
    await assert.rejects(() => launching, (e) => e.code === 'WEB_PROVIDER_ERROR')
    assert.equal(cr.closeCalls, 1, 'fresh browser leaked after dispose')
  } finally {
    __setBrowserTestHooks({})
    applyTest(TEST_CONFIG)
  }
})

test('double dispose is safe: no crash, no double close', async () => {
  const lp = makeFakeBrowser('lp')
  const cr = makeFakeBrowser('cr')
  __setBrowserTestHooks({
    probeLightpanda: () => true,
    connectOverCDP: async () => lp,
    chromiumLaunch: async () => cr,
    fetchAvailable: true,
  })
  const harness = createHarness()
  try {
    await getLightpandaBrowser()
    await getChromiumBrowser()
  } finally {
    await harness.dispose()
  }
  await harness.dispose() // second cleanup is a no-op
  assert.equal(lp.closeCalls, 1)
  assert.equal(cr.closeCalls, 1)
  __setBrowserTestHooks({})
  applyTest(TEST_CONFIG)
})

// ---------------------------------------------------------------------------
// HMR / idempotency
// ---------------------------------------------------------------------------

test('HMR dispose then re-apply registers fresh providers and clears cooldowns', async () => {
  const first = createHarness({ lightpandaFailThreshold: 1 })
  noteLightpandaFailure()
  assert.ok(__browserState().lightpandaBlockedUntil > 0)
  await first.dispose()
  const second = createHarness()
  assert.ok(second.providers.search)
  assert.equal(__browserState().lightpandaBlockedUntil, 0)
  assert.equal(__browserState().disposed, false)
  await second.dispose()
})

test('a browser-leg timeout reports WEB_FETCH_TIMEOUT, not cancellation', async () => {
  const stub = stubFetch(() => htmlResponse('<html><body><p>Short page.</p></body></html>'))
  // A browser whose newContext never settles: only the fetch budget can end this call.
  const hanging = {
    connected: true,
    on() {},
    isConnected() { return this.connected },
    async close() { this.connected = false },
    newContext() { return new Promise(() => {}) },
  }
  __setBrowserTestHooks({ chromiumLaunch: async () => hanging, fetchAvailable: true })
  applyTest({ ...TEST_CONFIG, browserEngine: 'chromium', timeoutMs: 7000, fetchTimeoutMs: 7000 })
  const startedAt = Date.now()
  try {
    await assert.rejects(
      () => runFetch('https://93.184.216.34/', 7000),
      (e) => e.code === 'WEB_FETCH_TIMEOUT' && !/CANCEL/.test(e.code),
    )
    const elapsed = Date.now() - startedAt
    assert.ok(elapsed >= 3000 && elapsed < 7000, `timed out within the fetch budget (${elapsed}ms)`)
  } finally {
    stub.restore()
    __setBrowserTestHooks({})
    applyTest(TEST_CONFIG)
  }
})
