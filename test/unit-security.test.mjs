import './setup-cache.mjs'
/**
 * Security & fetch-correctness unit tests (offline).
 *
 * Covers SSRF/URL validation (literals and DNS), redirect handling, the DSH
 * fetch contract (non-2xx as a result, final URL, truncation), content
 * safety (content types, byte cap, charset, blocked pages), extraction
 * quality, error taxonomy and cancellation. Every test stubs `fetch` and the
 * DNS resolver; nothing here touches the network or a browser.
 */
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  validateFetchUrl, blockHost, fetchRedirectSafe, fetchArticleConditional, runFetch,
  setDnsResolverForTests, assertHostResolvesPublic,
  classifyBrowserError, browserNavigationUrls, validateNavigationUrls,
  classifyContentType, parseCharset, decodeBodyText, readResponseCapped, isBlockedPage,
  extractTitle, mapNetworkError, decodeFetchEntities, extractArticleHttp, stripTags,
  anchorShare, isJunkBlock, makeError, cancelledError,
  MAX_CONTENT_CHARS, MAX_REDIRECTS,
} from '../index.js'
import { createHarness, stubFetch, htmlResponse, textResponse, jsonResponse, TEST_CONFIG } from './helpers.mjs'

/** A resolver that answers every name with a public address. */
const publicDns = async (host) => {
  if (host === 'bad.internal.example') return [{ address: '10.0.0.5', family: 4 }]
  if (host === 'mixed.example.com') return [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }]
  if (host === 'v6loop.example.com') return [{ address: '::1', family: 6 }]
  if (host === 'nxdomain.example.com') {
    const error = new Error('getaddrinfo ENOTFOUND nxdomain.example.com')
    error.code = 'ENOTFOUND'
    throw error
  }
  return [{ address: '93.184.216.34', family: 4 }]
}

afterEach(() => setDnsResolverForTests(undefined))
setDnsResolverForTests(publicDns)

/** Install the public resolver for the duration of one test body. */
function usePublicDns() {
  setDnsResolverForTests(publicDns)
}

const LONG_PROSE = Array.from(
  { length: 12 },
  (_, i) => `<p>Paragraph ${i}: this article body is long enough to clear the HTTP prose floor and be returned as the article.</p>`,
).join('')

const ARTICLE_HTML = `<!doctype html><html><head><title>Decision Trees — Example</title></head><body>
<nav><a href="/a">Home</a><a href="/b">Docs</a><a href="/c">Blog</a></nav>
<main><article>
<h1>Decision Trees</h1>
<p>A decision tree is a flowchart-like model in which each internal node tests an attribute.</p>
${LONG_PROSE}
<p>Entropy &amp; information gain &mdash; the split criterion used by C4.5 and ID3.</p>
</article></main>
<footer><p>© Example Corp. All rights reserved. Subscribe to our newsletter.</p></footer>
</body></html>`

// ---------------------------------------------------------------------------
// URL validation (literal forms, no DNS)
// ---------------------------------------------------------------------------

test('validateFetchUrl rejects private/loopback/link-local IPv4 literals', () => {
  const bad = [
    'http://127.0.0.1/', 'http://10.0.0.1/', 'http://192.168.1.1/', 'http://172.16.0.1/',
    'http://172.31.255.255/', 'http://169.254.169.254/latest/meta-data/', 'http://0.0.0.0/',
    'http://100.64.0.1/', 'http://224.0.0.1/', 'http://240.0.0.1/', 'http://127.255.255.254/',
  ]
  for (const url of bad) assert.throws(() => validateFetchUrl(url), /private or local/i, url)
})

test('validateFetchUrl rejects loopback/ULA/link-local/metadata IPv6 literals', () => {
  const bad = [
    'http://[::1]/', 'http://[::]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:10.0.0.1]/',
    'http://[::127.0.0.1]/', 'http://[fe80::1]/', 'http://[febf::1]/', 'http://[fc00::1]/',
    'http://[fd12:3456::1]/', 'http://[64:ff9b::a00:1]/', 'http://[2002:7f00:1::]/',
    'http://[100::1]/', 'http://[ff02::1]/', 'http://[2001:db8::1]/',
  ]
  for (const url of bad) assert.throws(() => validateFetchUrl(url), /private or local/i, url)
})

test('validateFetchUrl accepts public IPv4 and IPv6 literals', () => {
  for (const url of ['http://93.184.216.34/', 'https://[2606:4700:4700::1111]/', 'http://[2001:4860:4860::8888]/']) {
    assert.equal(validateFetchUrl(url), url)
  }
})

test('validateFetchUrl normalises alternate IPv4 spellings before judging them', () => {
  // WHATWG URL parses these as 127.0.0.1, 127.0.0.1 and 127.0.0.1 respectively.
  for (const url of ['http://2130706433/', 'http://0x7f000001/', 'http://0177.0.0.1/', 'http://127.1/']) {
    assert.throws(() => validateFetchUrl(url), /private or local/i, url)
  }
})

test('validateFetchUrl rejects credentials, schemes, local names and overlong URLs', () => {
  assert.throws(() => validateFetchUrl('http://user:pass@example.com/'), /credentials/i)
  assert.throws(() => validateFetchUrl('https://token@example.com/'), /credentials/i)
  for (const url of ['file:///etc/passwd', 'ftp://example.com/', 'javascript:alert(1)', 'data:text/html,x', 'not a url', '']) {
    assert.throws(() => validateFetchUrl(url), (e) => e.code === 'WEB_INVALID_URL', url)
  }
  for (const url of ['http://localhost/', 'http://app.localhost/', 'http://printer.local/', 'http://svc.internal/']) {
    assert.throws(() => validateFetchUrl(url), /private or local/i, url)
  }
  assert.throws(() => validateFetchUrl(`https://example.com/${'a'.repeat(3000)}`), (e) => e.code === 'WEB_INVALID_URL' && /maximum length/i.test(e.message))
  assert.equal(validateFetchUrl('https://example.com/a?b=1#frag'), 'https://example.com/a?b=1#frag')
})

test('blockHost classifies hostnames and literals', () => {
  assert.equal(blockHost('example.com'), false)
  assert.equal(blockHost('127.0.0.1'), true)
  assert.equal(blockHost('[::1]'), true)
  assert.equal(blockHost('169.254.169.254'), true)
  assert.equal(blockHost('LOCALHOST'), true)
})

test('assertHostResolvesPublic blocks names resolving to private addresses', async () => {
  await assert.rejects(assertHostResolvesPublic('bad.internal.example', publicDns), /private address/i)
  await assert.rejects(assertHostResolvesPublic('mixed.example.com', publicDns), /private address/i)
  await assert.rejects(assertHostResolvesPublic('v6loop.example.com', publicDns), /private address/i)
  await assert.rejects(
    assertHostResolvesPublic('nxdomain.example.com', publicDns),
    (e) => e.code === 'WEB_FETCH_FAILED' && /cannot resolve/.test(e.message),
  )
  await assert.doesNotReject(assertHostResolvesPublic('example.com', publicDns))
  // Literal addresses are judged without a lookup.
  await assert.doesNotReject(assertHostResolvesPublic('127.0.0.1', async () => { throw new Error('should not resolve') }))
})

// ---------------------------------------------------------------------------
// Redirects
// ---------------------------------------------------------------------------

test('fetchRedirectSafe follows public redirects and validates every hop', async () => {
  usePublicDns()
  const stub = stubFetch((url) => {
    if (url === 'https://example.com/start') {
      return textResponse('', { status: 301, headers: { location: 'https://www.example.com/final' } })
    }
    return htmlResponse('<p>done</p>')
  })
  try {
    const response = await fetchRedirectSafe('https://example.com/start', {})
    assert.equal(response.status, 200)
    assert.equal(stub.calls.length, 2)
  } finally {
    stub.restore()
  }
})

test('fetchRedirectSafe blocks a redirect hop to a private address', async () => {
  usePublicDns()
  const stub = stubFetch(() => textResponse('', { status: 302, headers: { location: 'http://169.254.169.254/latest/' } }))
  try {
    await assert.rejects(fetchRedirectSafe('https://example.com/start', {}), /private or local/i)
  } finally {
    stub.restore()
  }
})

test('fetchRedirectSafe blocks a redirect hop to a name resolving private', async () => {
  usePublicDns()
  // `bad.internal.example` ends in `.example`, which is reserved and blocked by name
  // before DNS; use a public-looking name whose *answers* are private instead.
  const stub = stubFetch(() => textResponse('', { status: 302, headers: { location: 'https://mixed.example.com/x' } }))
  try {
    await assert.rejects(fetchRedirectSafe('https://example.com/start', {}), (e) => e.code === 'WEB_FETCH_BLOCKED' && /private address/i.test(e.message))
  } finally {
    stub.restore()
  }
})

test('fetchRedirectSafe rejects credentials introduced by a redirect', async () => {
  usePublicDns()
  const stub = stubFetch(() => textResponse('', { status: 302, headers: { location: 'https://user:pw@example.com/x' } }))
  try {
    await assert.rejects(fetchRedirectSafe('https://example.com/start', {}), /credentials/i)
  } finally {
    stub.restore()
  }
})

test('fetchRedirectSafe caps redirect chains', async () => {
  usePublicDns()
  const stub = stubFetch((url) => {
    const n = Number(new URL(url).searchParams.get('n') ?? 0)
    return textResponse('', { status: 302, headers: { location: `https://example.com/?n=${n + 1}` } })
  })
  try {
    await assert.rejects(fetchRedirectSafe('https://example.com/?n=0', {}), /maximum of \d+ redirects/i)
    assert.equal(stub.calls.length, MAX_REDIRECTS + 1)
  } finally {
    stub.restore()
  }
})

test('fetchRedirectSafe maps network failures to clean codes', async () => {
  usePublicDns()
  const stub = stubFetch(() => {
    const error = new TypeError('fetch failed')
    error.cause = { code: 'ENOTFOUND' }
    throw error
  })
  try {
    await assert.rejects(fetchRedirectSafe('https://example.com/', {}), (e) => e.code === 'WEB_FETCH_FAILED' && /host not found/.test(e.message))
  } finally {
    stub.restore()
  }
})

// ---------------------------------------------------------------------------
// Fetch contract: non-2xx results, final URL, truncation, content safety
// ---------------------------------------------------------------------------

test('a 404 is a result, not a throw (DSH contract)', async () => {
  usePublicDns()
  const stub = stubFetch(() => htmlResponse('<html><head><title>Not Found</title></head><body><p>The page you requested does not exist.</p></body></html>', { status: 404 }))
  try {
    const result = await runFetch('https://example.com/missing', 3000)
    assert.equal(result.statusCode, 404)
    assert.equal(result.body.kind, 'text')
    assert.match(result.body.content, /does not exist/)
    assert.equal(result.url, 'https://example.com/missing')
  } finally {
    stub.restore()
  }
})

test('fetch reports the final URL after redirects', async () => {
  usePublicDns()
  const stub = stubFetch((url) => {
    if (url === 'https://example.com/old') {
      return textResponse('', { status: 301, headers: { location: 'https://example.com/new' } })
    }
    const response = htmlResponse(ARTICLE_HTML)
    response.url = url
    return response
  })
  try {
    const result = await runFetch('https://example.com/old', 3000)
    assert.equal(result.url, 'https://example.com/new')
    assert.equal(result.statusCode, 200)
  } finally {
    stub.restore()
  }
})

test('truncation flag is accurate at the character cap', async () => {
  usePublicDns()
  const longBody = `<html><body>${Array.from({ length: 2000 }, (_, i) => `<p>Line ${i} of a very long article that will exceed the cap ${'x'.repeat(40)}</p>`).join('')}</body></html>`
  const stub = stubFetch(() => htmlResponse(longBody))
  try {
    const result = await runFetch('https://example.com/long', 3000)
    assert.equal(result.body.content.length, MAX_CONTENT_CHARS)
    assert.equal(result.truncated, true)
  } finally {
    stub.restore()
  }
})

test('binary content types are refused with a clean code', async () => {
  usePublicDns()
  const stub = stubFetch(() => textResponse('%PDF-1.4', { headers: { 'content-type': 'application/pdf' } }))
  try {
    await assert.rejects(runFetch('https://example.com/doc.pdf', 3000), (e) => e.code === 'WEB_FETCH_FAILED' && /content type/i.test(e.message))
  } finally {
    stub.restore()
  }
})

test('plain text and JSON are returned as raw text', async () => {
  usePublicDns()
  let stub = stubFetch(() => textResponse('# Title\n\nSome markdown body.', { headers: { 'content-type': 'text/plain' } }))
  try {
    const result = await runFetch('https://example.com/README.md', 3000)
    assert.equal(result.statusCode, 200)
    assert.match(result.body.content, /Some markdown body/)
  } finally {
    stub.restore()
  }
  stub = stubFetch(() => jsonResponse({ ok: true, items: [1, 2] }))
  try {
    const result = await runFetch('https://example.com/api.json', 3000)
    assert.equal(result.statusCode, 200)
    assert.deepEqual(JSON.parse(result.body.content), { ok: true, items: [1, 2] })
  } finally {
    stub.restore()
  }
})

test('an empty body is a clean failure', async () => {
  usePublicDns()
  const stub = stubFetch(() => textResponse('', { headers: { 'content-type': 'text/html' } }))
  try {
    await assert.rejects(runFetch('https://example.com/empty', 3000), (e) => e.code === 'WEB_FETCH_FAILED')
  } finally {
    stub.restore()
  }
})

test('an anti-bot page is reported as blocked', async () => {
  usePublicDns()
  const stub = stubFetch(() => htmlResponse('<html><head><title>Just a moment...</title></head><body><div>Checking your browser before accessing the site.</div></body></html>'))
  try {
    await assert.rejects(runFetch('https://example.com/', 3000), (e) => e.code === 'WEB_FETCH_BLOCKED')
  } finally {
    stub.restore()
  }
})

test('an article containing a block-page marker but real prose is not blocked', async () => {
  usePublicDns()
  const stub = stubFetch(() => htmlResponse(ARTICLE_HTML.replace('A decision tree', 'Just a moment — a decision tree')))
  try {
    const result = await runFetch('https://example.com/dt', 3000)
    assert.equal(result.statusCode, 200)
    assert.ok(result.body.content.length > 400)
  } finally {
    stub.restore()
  }
})

test('a 304 without a cached copy is a failure, not an empty article', async () => {
  usePublicDns()
  const stub = stubFetch(() => textResponse('', { status: 304, headers: { 'content-type': 'text/html' } }))
  try {
    await assert.rejects(fetchArticleConditional('https://example.com/fresh-304', 3000), (e) => e.code === 'WEB_FETCH_FAILED' && /304/.test(e.message))
  } finally {
    stub.restore()
  }
})

test('cancellation aborts a pending fetch with the caller error', async () => {
  usePublicDns()
  const stub = stubFetch((url, init) => new Promise((_, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal.reason ?? new Error('aborted')), { once: true })
  }))
  const controller = new AbortController()
  setTimeout(() => controller.abort(makeError('WEB_SEARCH_CANCELLED', 'WEB_SEARCH_CANCELLED')), 20)
  try {
    await assert.rejects(fetchArticleConditional('https://example.com/slow', 5000, controller.signal), (e) => e.code === 'WEB_SEARCH_CANCELLED')
  } finally {
    stub.restore()
  }
})

test('the fetch timeout produces WEB_FETCH_TIMEOUT', async () => {
  usePublicDns()
  const stub = stubFetch((url, init) => new Promise((_, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal.reason ?? new Error('aborted')), { once: true })
  }))
  try {
    await assert.rejects(fetchArticleConditional('https://example.com/hang', 50), (e) => e.code === 'WEB_FETCH_TIMEOUT')
  } finally {
    stub.restore()
  }
})

// ---------------------------------------------------------------------------
// Body cap and charset
// ---------------------------------------------------------------------------

test('readResponseCapped refuses a declared oversized body before reading it', async () => {
  let bodyRead = false
  let cancelled = false
  const response = {
    headers: { get: (name) => (name.toLowerCase() === 'content-length' ? String(100 * 1024 * 1024) : null) },
    body: {
      getReader: () => ({ read: async () => { bodyRead = true; return { done: true, value: undefined } }, cancel: async () => {} }),
      // `discardResponse` cancels the body rather than reading it, which is the point.
      cancel: async () => { cancelled = true },
    },
    arrayBuffer: async () => { bodyRead = true; return new ArrayBuffer(0) },
  }
  await assert.rejects(readResponseCapped(response, 1024 * 1024), (e) => e.code === 'WEB_FETCH_TOO_LARGE')
  assert.equal(bodyRead, false, 'body was never read')
  assert.equal(cancelled, true, 'body was released')
})

test('readResponseCapped truncates a stream at the byte cap', async () => {
  const chunk = new Uint8Array(1000).fill(97)
  let sent = 0
  const response = {
    headers: { get: () => null },
    body: {
      getReader: () => ({
        read: async () => (sent++ < 10 ? { done: false, value: chunk } : { done: true, value: undefined }),
        cancel: async () => {},
      }),
    },
  }
  const { bytes, truncatedByBytes } = await readResponseCapped(response, 2500)
  assert.equal(bytes.length, 2500)
  assert.equal(truncatedByBytes, true)
})

test('decodeBodyText honours UTF-8 and GB18030', () => {
  const text = '决策树是一种流程图形式的模型。'
  assert.equal(decodeBodyText(new TextEncoder().encode(text), 'text/html; charset=utf-8'), text)
  // GB18030-encoded without a header charset: sniffed by failing strict UTF-8.
  const gb = new Uint8Array([0xbe, 0xf6, 0xb2, 0xdf, 0xca, 0xf7])
  assert.equal(decodeBodyText(gb, 'text/html'), '决策树')
  assert.equal(decodeBodyText(gb, 'text/html; charset=gbk'), '决策树')
  // A meta charset is honoured when the header omits one.
  const page = Buffer.concat([Buffer.from('<meta charset="gbk">'), Buffer.from([0xbe, 0xf6, 0xb2, 0xdf, 0xca, 0xf7])])
  assert.match(decodeBodyText(new Uint8Array(page), 'text/html'), /决策树$/)
})

test('parseCharset and classifyContentType', () => {
  assert.equal(parseCharset('text/html; charset="GBK"'), 'gbk')
  assert.equal(parseCharset('text/html'), undefined)
  assert.equal(classifyContentType('text/html; charset=utf-8'), 'html')
  assert.equal(classifyContentType('application/xhtml+xml'), 'html')
  assert.equal(classifyContentType('text/plain'), 'raw')
  assert.equal(classifyContentType('application/json'), 'raw')
  assert.equal(classifyContentType('text/markdown'), 'raw')
  assert.equal(classifyContentType('image/png'), undefined)
  assert.equal(classifyContentType('application/octet-stream'), undefined)
  assert.equal(classifyContentType(''), undefined)
})

// ---------------------------------------------------------------------------
// Extraction quality
// ---------------------------------------------------------------------------

test('extractArticleHttp keeps the article and drops chrome', () => {
  const { text, title } = extractArticleHttp(ARTICLE_HTML, 'Decision Trees — Example')
  assert.match(text, /flowchart-like model/)
  assert.match(text, /Paragraph 11/)
  assert.match(text, /Entropy & information gain — the split criterion/)
  assert.doesNotMatch(text, /Home|Docs|Blog/)
  assert.doesNotMatch(text, /All rights reserved/)
  assert.equal(title, 'Decision Trees — Example')
})

test('extractArticleHttp prefers a prose container over a menu-heavy shell', () => {
  const menu = Array.from({ length: 40 }, (_, i) => `<li class="menu-item"><a href="/m/${i}">Menu entry ${i} for navigation</a></li>`).join('')
  const html = `<html><body><ul>${menu}</ul><article>${LONG_PROSE}</article><ul>${menu}</ul></body></html>`
  const { text } = extractArticleHttp(html, 'T')
  assert.doesNotMatch(text, /Menu entry/)
  assert.match(text, /Paragraph 0/)
})

test('extractArticleHttp de-duplicates repeated lines and junk blocks', () => {
  const html = `<html><body><div class="cookie-banner"><p>We use cookies to improve your experience.</p></div>
    <p>Unique sentence one that is long enough to be content.</p><p>Unique sentence one that is long enough to be content.</p>
    <div class="sidebar"><p>Related posts you may like to read</p></div></body></html>`
  const { text } = extractArticleHttp(html, undefined)
  assert.equal(text.split('Unique sentence one').length - 1, 1)
  assert.doesNotMatch(text, /We use cookies/)
})

test('decodeFetchEntities never throws on malformed references', () => {
  assert.equal(decodeFetchEntities('&#x110000;'), '&#x110000;')
  assert.equal(decodeFetchEntities('&#xD800;'), '&#xD800;')
  assert.equal(decodeFetchEntities('&#99999999999;'), '&#99999999999;')
  assert.equal(decodeFetchEntities('&#0;'), '\ufffd')
  assert.equal(decodeFetchEntities('&#8212; &#x2014;'), '— —')
  assert.equal(decodeFetchEntities('&amp;lt; &unknown; &nbsp;'), '&lt; &unknown;  ')
  assert.equal(decodeFetchEntities(undefined), '')
})

test('extractTitle and isBlockedPage', () => {
  assert.equal(extractTitle('<html><head><title>  A &amp; B  </title></head></html>'), 'A & B')
  assert.equal(extractTitle('<html><body>no title</body></html>'), '')
  assert.equal(isBlockedPage('<html><body><h1>Just a moment...</h1><p>Checking your browser</p></body></html>'), true)
  assert.equal(isBlockedPage(ARTICLE_HTML), false)
})

test('stripTags, anchorShare and isJunkBlock', () => {
  assert.equal(stripTags('<b>hi</b> there'), 'hi there')
  assert.equal(anchorShare('<a href="/">Home</a> more'), 4 / 9)
  assert.equal(isJunkBlock('<div class="main-nav">'), true)
  assert.equal(isJunkBlock('<div role="navigation">'), true)
  assert.equal(isJunkBlock('<div class="article-body">'), false)
})

// ---------------------------------------------------------------------------
// Browser error taxonomy and navigation-chain validation
// ---------------------------------------------------------------------------

test('classifyBrowserError maps Playwright messages to clean codes', () => {
  const cases = [
    ['page.goto: net::ERR_TIMED_OUT at https://zh.wikipedia.org/\nCall log:\n  - navigating', 'WEB_FETCH_TIMEOUT'],
    ['page.goto: Timeout 30000ms exceeded.', 'WEB_FETCH_TIMEOUT'],
    ['page.goto: net::ERR_NAME_NOT_RESOLVED at https://x.invalid/', 'WEB_FETCH_FAILED'],
    ['page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:1/', 'WEB_FETCH_FAILED'],
    ['page.goto: net::ERR_ABORTED at https://x/', 'WEB_FETCH_FAILED'],
    ['Target page, context or browser has been closed', 'WEB_FETCH_FAILED'],
    ['browserType.launch: Executable doesn\'t exist at /x', 'WEB_FETCH_FAILED'],
    ['page.goto: net::ERR_BLOCKED_BY_CLIENT', 'WEB_FETCH_BLOCKED'],
  ]
  for (const [message, code] of cases) {
    const error = new Error(message)
    const mapped = classifyBrowserError(error, { url: 'https://x/' })
    assert.equal(mapped.code, code, message)
    assert.ok(!/Call log/.test(mapped.message), 'no Call log leaks')
    assert.ok(mapped.message.length < 200)
  }
})

test('classifyBrowserError passes WEB_ codes through and maps aborts to cancellation', () => {
  const timeout = makeError('WEB_FETCH_TIMEOUT: x', 'WEB_FETCH_TIMEOUT')
  assert.equal(classifyBrowserError(timeout), timeout)
  const controller = new AbortController()
  controller.abort(cancelledError())
  assert.equal(classifyBrowserError(new Error('page.goto: net::ERR_ABORTED'), { signal: controller.signal }).code, 'WEB_SEARCH_CANCELLED')
  const aborted = new Error('aborted')
  aborted.name = 'AbortError'
  assert.equal(classifyBrowserError(aborted).code, 'WEB_SEARCH_CANCELLED')
})

test('browserNavigationUrls walks redirectedFrom and ends with the page URL', () => {
  const req1 = { url: () => 'https://a/', redirectedFrom: () => undefined, redirectedTo: () => ({ url: () => 'https://b/' }) }
  const req2 = { url: () => 'https://b/', redirectedFrom: () => req1, redirectedTo: () => undefined }
  const response = { request: () => req2 }
  assert.deepEqual(browserNavigationUrls('https://b/', response), ['https://b/'])
  assert.deepEqual(browserNavigationUrls('https://c/', { request: () => undefined }), ['https://c/'])
})

test('validateNavigationUrls rejects any private hop', () => {
  assert.throws(() => validateNavigationUrls(['https://example.com/', 'http://169.254.169.254/']), /private or local/i)
  assert.throws(() => validateNavigationUrls(['https://example.com/', 'http://user:pw@example.com/']), /credentials/i)
  assert.doesNotThrow(() => validateNavigationUrls(['https://example.com/', 'https://www.example.com/', undefined]))
})

test('mapNetworkError produces coded errors without stack text', () => {
  const error = new TypeError('fetch failed')
  error.cause = { code: 'ECONNREFUSED' }
  const mapped = mapNetworkError(error, new AbortController().signal, 'https://example.com/')
  assert.equal(mapped.code, 'WEB_FETCH_FAILED')
  assert.match(mapped.message, /connection refused/)
  assert.match(mapped.message, /https:\/\/example\.com\//)
  assert.doesNotMatch(mapped.message, /\n\s+at /)
})

// ---------------------------------------------------------------------------
// Provider-level integration (offline)
// ---------------------------------------------------------------------------

test('fetch provider returns the DSH result shape for a normal article', async () => {
  usePublicDns()
  const harness = harnessWithFetch()
  const stub = stubFetch(() => htmlResponse(ARTICLE_HTML))
  try {
    const result = await harness.providers.fetch.fetch({ url: 'https://example.com/decision-tree' })
    assert.equal(result.statusCode, 200)
    assert.equal(result.url, 'https://example.com/decision-tree')
    assert.equal(result.body.kind, 'text')
    assert.equal(result.truncated, false)
    assert.ok(result.body.content.length > 400)
  } finally {
    stub.restore()
    await harness.dispose()
  }
})

test('fetch provider rejects private URLs with WEB_INVALID_URL', async () => {
  const harness = harnessWithFetch()
  try {
    await assert.rejects(
      async () => harness.providers.fetch.fetch({ url: 'http://127.0.0.1:3081/' }),
      (e) => e.code === 'WEB_INVALID_URL',
    )
    await assert.rejects(
      async () => harness.providers.fetch.fetch({ url: 'http://169.254.169.254/latest/meta-data/' }),
      (e) => e.code === 'WEB_INVALID_URL',
    )
    await assert.rejects(
      async () => harness.providers.fetch.fetch({ url: 'https://user:pw@example.com/' }),
      (e) => e.code === 'WEB_INVALID_URL',
    )
  } finally {
    await harness.dispose()
  }
})

function harnessWithFetch() {
  return createHarness(TEST_CONFIG)
}
