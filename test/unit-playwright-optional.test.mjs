import './setup-cache.mjs'
/**
 * A host without Playwright must still search and fetch over plain HTTP.
 *
 * Before 3.2.0 the browser getters and the HTTP paths called loadChromium()
 * eagerly, so a missing Playwright module turned even a plain HTTP search into
 * `cannot load playwright` and `apply()` failed the host's plugin boot.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  __setBrowserTestHooks, browserAvailable, browserUnavailableError, getChromiumBrowser,
  runSearch, runFetch, clearPageCache, engineBlockedUntil,
} from '../index.js'
import { stubFetch, htmlResponse } from './helpers.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const fixture = (name) => readFileSync(join(root, 'test/fixtures', name), 'utf8')
const bingHtml = fixture('bing-cn.html')
const longPage = '<html><head><title>Example Domain</title></head><body><h1>Example Domain</h1>'
  + '<p>This domain is for use in illustrative examples in documents. You may use this domain in '
  + 'literature without prior coordination or asking for permission. It is a complete little page.</p></body></html>'

test('without Playwright, HTTP search works and the browser getter reports a clear unavailability', async () => {
  __setBrowserTestHooks({ chromiumUnavailable: true })
  const stub = stubFetch(() => htmlResponse(bingHtml))
  try {
    clearPageCache()
    engineBlockedUntil.clear()
    assert.equal(browserAvailable(), false)
    const unavailable = browserUnavailableError()
    assert.equal(unavailable.code, 'WEB_PROVIDER_ERROR')
    assert.match(unavailable.message, /browser engine unavailable/)
    assert.match(unavailable.message, /HTTP search and fetch still work/)
    assert.throws(
      () => getChromiumBrowser(),
      (e) => e.code === 'WEB_PROVIDER_ERROR' && /browser engine unavailable/.test(e.message),
    )
    const result = await runSearch('linux docker install', 3, 5000)
    assert.ok(result.sources.length >= 1, 'Bing rows over plain HTTP are returned')
    assert.doesNotMatch(result.content, /cannot load playwright|playwright is not installed/i)
    assert.doesNotMatch(result.content, /WEB_PROVIDER_ERROR/)
  } finally {
    stub.restore()
    __setBrowserTestHooks({})
    clearPageCache()
    engineBlockedUntil.clear()
  }
})

test('without Playwright, a static page fetches over HTTP and a thin page reports the HTTP reason', async () => {
  __setBrowserTestHooks({ chromiumUnavailable: true })
  const stub = stubFetch((url) => htmlResponse(url.endsWith('/thin') ? '<html><body><p>Short page.</p></body></html>' : longPage))
  try {
    const full = await runFetch('https://93.184.216.34/', 7000)
    assert.equal(full.body.kind, 'text')
    assert.match(full.body.content, /illustrative examples/)
    await assert.rejects(
      () => runFetch('https://93.184.216.34/thin', 7000),
      (e) => e.code === 'WEB_FETCH_FAILED' && /chars over HTTP/i.test(e.message)
        && !/playwright/i.test(e.message),
    )
  } finally {
    stub.restore()
    __setBrowserTestHooks({})
  }
})

test('a real process with PLAYWRIGHT_MODULE pointing at a missing module still searches', () => {
  // The child imports the real module with Playwright made unavailable at the only
  // place the loader looks, so this exercises the actual loadPlaywright() failure path.
  const script = `
    import { runSearch, getChromiumBrowser } from './index.js'
    const html = ${JSON.stringify(bingHtml)}
    globalThis.fetch = async () => new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
    const result = await runSearch('linux docker install', 3, 5000)
    let browserError = null
    try { await getChromiumBrowser() } catch (e) { browserError = e.code + ':' + e.message }
    console.log(JSON.stringify({ sources: result.sources.length, browserError }))
  `
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: root,
    timeout: 15000,
    env: { ...process.env, PLAYWRIGHT_MODULE: '/nonexistent/playwright-module', WEB_SEARCH_CACHE_DB: '/tmp/dsh-no-playwright-test-cache.db' },
    encoding: 'utf8',
  })
  const line = out.trim().split('\n').pop()
  const parsed = JSON.parse(line)
  assert.ok(parsed.sources >= 1, 'plain HTTP search succeeds with no Playwright installed')
  assert.match(parsed.browserError, /^WEB_PROVIDER_ERROR:.*browser engine unavailable/)
})
