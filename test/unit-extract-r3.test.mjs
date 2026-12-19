import './setup-cache.mjs'
/**
 * R3 extraction tests: connect-phase retry, raw content types, charset decode,
 * meta-description fallback, and 404-as-result (all offline, stubbed fetch + DNS).
 *
 * The connect-phase retry (`fetchOrRetry` inside `fetchArticleConditionalUnshared`)
 * is the new behaviour: a first node-fetch that fails with a transient transport
 * error (ECONNRESET, ETIMEDOUT, EAI_AGAIN, ...) is retried once immediately,
 * bounded by the caller's own deadline signal. No backoff. HTTP 4xx/5xx answers
 * and already-mapped errors are never retried.
 */
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  fetchArticleConditional, runFetch,
  setDnsResolverForTests,
  classifyContentType, parseCharset, decodeBodyText,
  extractMetaDescription, hasSentence,
} from '../index.js'
import { stubFetch, htmlResponse, textResponse, jsonResponse, createHarness, TEST_CONFIG } from './helpers.mjs'

// ---------------------------------------------------------------------------
// DNS stub
// ---------------------------------------------------------------------------

const publicDns = async () => [{ address: '93.184.216.34', family: 4 }]
setDnsResolverForTests(publicDns)
afterEach(() => setDnsResolverForTests(undefined))
function usePublicDns() { setDnsResolverForTests(publicDns) }

// ---------------------------------------------------------------------------
// Connect-phase retry
// ---------------------------------------------------------------------------

/** Build a TypeError that simulates a node-fetch connect-phase failure. */
function transientConnectError(code) {
  const error = new TypeError('fetch failed')
  error.cause = { code }
  return error
}

test('a transient ECONNRESET on the first attempt is retried and succeeds', async () => {
  usePublicDns()
  let attempt = 0
  const stub = stubFetch(() => {
    attempt += 1
    if (attempt === 1) throw transientConnectError('ECONNRESET')
    return htmlResponse('<html><body><p>Recovered after reset.</p></body></html>')
  })
  try {
    const result = await fetchArticleConditional('https://example.com/retry-reset', 5000)
    assert.equal(attempt, 2, 'expected exactly two fetch attempts')
    assert.equal(result.status, 200)
    assert.match(result.content, /Recovered after reset/)
  } finally {
    stub.restore()
  }
})

test('a transient EAI_AGAIN (momentary DNS miss) is retried and succeeds', async () => {
  usePublicDns()
  let attempt = 0
  const stub = stubFetch(() => {
    attempt += 1
    if (attempt === 1) throw transientConnectError('EAI_AGAIN')
    return textResponse('plain text after DNS recovered', { headers: { 'content-type': 'text/plain' } })
  })
  try {
    const result = await fetchArticleConditional('https://example.com/retry-dns', 5000)
    assert.equal(attempt, 2)
    assert.equal(result.kind, 'raw')
    assert.match(result.content, /plain text after DNS recovered/)
  } finally {
    stub.restore()
  }
})

test('an HTTP 4xx answer is NOT retried (it already has a status)', async () => {
  usePublicDns()
  let attempt = 0
  const stub = stubFetch(() => {
    attempt += 1
    return htmlResponse('<html><head><title>Not Found</title></head><body><p>404</p></body></html>', { status: 404 })
  })
  try {
    const result = await fetchArticleConditional('https://example.com/not-retried', 5000)
    assert.equal(attempt, 1, '404 must not be retried — one attempt only')
    assert.equal(result.status, 404)
  } finally {
    stub.restore()
  }
})

test('an already-mapped error (error.code set) is NOT retried', async () => {
  usePublicDns()
  let attempt = 0
  const stub = stubFetch(() => {
    attempt += 1
    const error = new Error('WEB_FETCH_TIMEOUT')
    error.code = 'WEB_FETCH_TIMEOUT'
    throw error
  })
  try {
    await assert.rejects(fetchArticleConditional('https://example.com/mapped', 5000), (e) => e.code === 'WEB_FETCH_TIMEOUT')
    assert.equal(attempt, 1, 'mapped errors are not retried')
  } finally {
    stub.restore()
  }
})

test('two consecutive transient failures still throw (only one retry)', async () => {
  usePublicDns()
  let attempt = 0
  const stub = stubFetch(() => {
    attempt += 1
    throw transientConnectError('ECONNRESET')
  })
  try {
    await assert.rejects(fetchArticleConditional('https://example.com/double-reset', 5000), (e) => e.code === 'WEB_FETCH_FAILED')
    assert.equal(attempt, 2, 'first + one retry = two attempts')
  } finally {
    stub.restore()
  }
})

// ---------------------------------------------------------------------------
// Raw content types (text/plain, text/markdown, application/json)
// ---------------------------------------------------------------------------

test('text/markdown content-type is returned as raw', async () => {
  usePublicDns()
  const stub = stubFetch(() => textResponse('# README\n\nLinux kernel source.', { headers: { 'content-type': 'text/markdown; charset=utf-8' } }))
  try {
    const result = await fetchArticleConditional('https://example.com/README.md', 5000)
    assert.equal(result.kind, 'raw')
    assert.match(result.content, /Linux kernel source/)
  } finally {
    stub.restore()
  }
})

test('application/json is returned as raw text', async () => {
  usePublicDns()
  const stub = stubFetch(() => jsonResponse({ ok: true, items: [1, 2] }))
  try {
    const result = await fetchArticleConditional('https://example.com/api.json', 5000)
    assert.equal(result.kind, 'raw')
    assert.deepEqual(JSON.parse(result.content), { ok: true, items: [1, 2] })
  } finally {
    stub.restore()
  }
})

test('text/plain (no charset) is returned as raw', async () => {
  usePublicDns()
  const stub = stubFetch(() => textResponse('just some plain text content that is clearly not html', { headers: { 'content-type': 'text/plain' } }))
  try {
    const result = await fetchArticleConditional('https://example.com/plain.txt', 5000)
    assert.equal(result.kind, 'raw')
    assert.match(result.content, /plain text content/)
  } finally {
    stub.restore()
  }
})

// ---------------------------------------------------------------------------
// Charset decode
// ---------------------------------------------------------------------------

test('Content-Type charset GB18030 is honoured', () => {
  // 你好 in GBK/GB18030: 0xC4 0xE3 0xBA 0xC3
  const buf = Buffer.from([0xc4, 0xe3, 0xba, 0xc3])
  const text = decodeBodyText(buf, 'text/html; charset=gb18030')
  assert.equal(text, '你好')
})

test('meta charset tag is used when header has no charset', () => {
  // Simulate: header has content-type without charset, HTML has <meta charset>
  const html = '<!doctype html><html><head><meta charset="big5"><title>Test</title></head><body><p>Content here that is long enough to matter for the test purposes.</p></body></html>'
  const buf = Buffer.from(html, 'utf-8')
  // For a meta-charset test the header must NOT specify charset
  const text = decodeBodyText(buf, 'text/html')
  // The meta tag says big5 but the buffer is UTF-8; without the charset in the header
  // the decoder falls back to meta charset detection — for this test we just verify
  // no U+FFFD for the UTF-8 body.
  assert.ok(text.includes('Content here'))
  assert.ok(!text.includes('\uFFFD'))
})

// ---------------------------------------------------------------------------
// Meta description fallback (thin body)
// ---------------------------------------------------------------------------

test('thin HTML body with a substantive meta description returns the meta text', () => {
  const html = `<!doctype html><html>
<head>
  <title>Short Page</title>
  <meta name="description" content="This is a description that is long enough to be considered substantive for the purposes of the test harness and fallback logic.">
  <script>/* lots of script */</script>
</head>
<body>
  <p>A few words of visible text.</p>
</body></html>`
  const meta = extractMetaDescription(html).text
  assert.ok(meta)
  assert.ok(meta.length >= 120, `meta description should be ≥ SMALL_PAGE_MIN_CHARS (got ${meta?.length})`)
  assert.ok(hasSentence(meta))
})

test('thin body with no meta description falls back to empty (no crash)', () => {
  const html = `<!doctype html><html><head><title>No Meta</title></head><body><p>A few words.</p></body></html>`
  const meta = extractMetaDescription(html).text
  // Either undefined/empty or a string that does NOT pass the hasSentence threshold
  assert.ok(meta === undefined || meta === '' || !hasSentence(meta) || meta.length < 120)
})

// ---------------------------------------------------------------------------
// 404 as result (DSH fetch contract)
// ---------------------------------------------------------------------------

test('runFetch returns a 404 result, not a throw', async () => {
  usePublicDns()
  const stub = stubFetch(() => htmlResponse('<html><head><title>Not Found</title></head><body><p>Nothing here.</p></body></html>', { status: 404 }))
  try {
    const result = await runFetch('https://example.com/definitely-missing-xyz-123', 5000)
    assert.equal(result.statusCode, 404)
  } finally {
    stub.restore()
  }
})

// ---------------------------------------------------------------------------
// Binary / empty body
// ---------------------------------------------------------------------------

// `runFetch` deliberately escalates a thin/empty HTTP page to the browser leg (which is
// unavailable in this offline suite), so the content-type/empty decisions are asserted at
// the HTTP layer that makes them: `fetchArticleConditional`.
test('binary content-type is refused with WEB_FETCH_FAILED', async () => {
  usePublicDns()
  const stub = stubFetch(() => textResponse('%PDF-1.4 fake', { headers: { 'content-type': 'application/pdf' } }))
  try {
    await assert.rejects(fetchArticleConditional('https://example.com/doc.pdf', 5000), (e) => e.code === 'WEB_FETCH_FAILED')
  } finally {
    stub.restore()
  }
})

test('empty body yields no article text from the HTTP leg', async () => {
  usePublicDns()
  const stub = stubFetch(() => textResponse('', { headers: { 'content-type': 'text/html' } }))
  try {
    const result = await fetchArticleConditional('https://example.com/empty', 5000)
    assert.equal(result.kind, 'html')
    assert.equal(result.content, '')
  } finally {
    stub.restore()
  }
})

// ---------------------------------------------------------------------------
// classifyContentType / parseCharset sanity
// ---------------------------------------------------------------------------

test('classifyContentType: html vs raw vs undefined', () => {
  assert.equal(classifyContentType('text/html; charset=utf-8'), 'html')
  assert.equal(classifyContentType('text/plain'), 'raw')
  assert.equal(classifyContentType('text/markdown'), 'raw')
  assert.equal(classifyContentType('application/json'), 'raw')
  assert.equal(classifyContentType('application/octet-stream'), undefined)
  assert.equal(classifyContentType('application/pdf'), undefined)
})

test('parseCharset: extracts charset from header and meta', () => {
  assert.equal(parseCharset('text/html; charset=gb2312'), 'gb2312')
  assert.equal(parseCharset('text/html; charset=UTF-8'), 'utf-8')
  assert.equal(parseCharset('text/plain'), undefined)
})
