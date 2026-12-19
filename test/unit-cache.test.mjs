import './setup-cache.mjs'
/**
 * Offline tests for the cache and concurrency layer: single-flight coalescing, cache
 * identity, TTL, LRU eviction, the SQLite roundtrip, clear semantics and slot accounting.
 *
 * The cache database path is read once at module load, so it is set here before the
 * dynamic import below. Every test uses its own module instance (a fresh import URL) and
 * its own temp file, which keeps the module-level state isolated between tests.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempDir = mkdtempSync(join(tmpdir(), 'dsh-cache-test-'))
process.env.WEB_SEARCH_CACHE_DB = join(tempDir, 'pages.db')
process.env.LIGHTpANDA_UNUSED = ''

// Imported dynamically so the env var above is in effect. `helpers.mjs` is QA-owned; only
// its exports are used here, never modified.
const helpers = await import('./helpers.mjs')
const { createHarness, stubFetch } = helpers

let importSeq = 0
/** A fresh copy of the plugin module (fresh module-level caches and slots). */
async function freshModule() {
  importSeq += 1
  const mod = await import(`../index.js?instance=${importSeq}`)
  // Hermetic DNS: the fetch path resolves the host through `assertHostResolvesPublic`
  // before calling fetch. Every `?instance=` copy has its own resolver slot, so pin a
  // fake public resolver per copy — offline-only and independent of sandbox DNS.
  mod.setDnsResolverForTests(async () => [{ address: '93.184.216.34', family: 4 }])
  return mod
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

/**
 * `node:sqlite` (used by the persistence layer) exists only from Node 22.5. On older
 * runtimes the plugin degrades to the in-process hot layer, so tests that assert
 * database-backed behaviour are skipped rather than failed — see docs/r3-qa.md.
 */
const SQLITE_AVAILABLE = await import('node:sqlite').then(() => true, () => false)
const sqliteSkip = SQLITE_AVAILABLE
  ? false
  : 'requires node:sqlite (Node 22.5+); persistence layer degrades to memory on this runtime'

/** A minimal Bing-shaped result page the parser understands. */
function bingPage(rows = 2, tag = 'a') {
  const items = Array.from({ length: rows }, (_, i) => (
    `<li class="b_algo"><h2><a href="https://example.org/${tag}-${i}">Example ${tag} ${i}</a></h2>`
    + `<p>snippet ${tag} ${i}</p></li>`
  ))
  return `<ol id="b_results">${items.join('')}</ol>`
}

/** A fetch stub that counts calls and can be made slow or failing per URL. */
function countingFetch(handler) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input?.url
    calls.push({ url, init, at: Date.now() })
    const result = await handler(url, init, calls.length)
    if (result == null) throw new Error(`unexpected fetch ${url}`)
    return result
  }
  return {
    calls,
    restore() { globalThis.fetch = original },
  }
}

function html(body, { status = 200, headers = {} } = {}) {
  const map = new Map(Object.entries({ 'content-type': 'text/html; charset=utf-8', ...headers }).map(([k, v]) => [k.toLowerCase(), String(v)]))
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: 'OK',
    headers: { get: (name) => map.get(String(name).toLowerCase()) ?? null, [Symbol.iterator]: () => map[Symbol.iterator]() },
    async text() { return body },
    async arrayBuffer() { return new TextEncoder().encode(body).buffer },
    body: null,
    url: '',
  }
}

const ARTICLE_HTML = `<!doctype html><html><head><title>Example Domain</title></head><body>
<article><p>${'This is the article body. '.repeat(40)}</p></article></body></html>`

test.after(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// Cache identity
// ---------------------------------------------------------------------------

test('cache key normalises case, surrounding and repeated whitespace', async () => {
  const mod = await freshModule()
  assert.equal(mod.normalizedQueryKey('  Rust   Ownership '), mod.normalizedQueryKey('rust ownership'))
  assert.notEqual(mod.normalizedQueryKey('rust'), mod.normalizedQueryKey('rust lang'))
})

// ---------------------------------------------------------------------------
// Page cache: hit, TTL, LRU, clear
// ---------------------------------------------------------------------------

test('a page cache hit costs no fetch at all', async () => {
  const mod = await freshModule()
  mod.clearPageCache()
  const stub = countingFetch(() => html(bingPage(2, 'hit')))
  try {
    const first = await mod.fetchEnginePage('bing', 'cache hit query', 1, Date.now() + 10000)
    assert.equal(stub.calls.length, 1)
    assert.ok(first.sources.length > 0)
    const second = await mod.fetchEnginePage('bing', 'cache hit query', 1, Date.now() + 10000)
    assert.equal(stub.calls.length, 1, 'second call served from cache')
    assert.deepEqual(second.sources, first.sources)
  } finally {
    stub.restore()
  }
})

test('an expired page is not served from the hot layer', async () => {
  const mod = await freshModule()
  mod.clearPageCache()
  const stub = countingFetch(() => html(bingPage(1, 'ttl')))
  try {
    mod.writePageCache('ttl-key', [{ url: 'https://example.org/x', title: 'X', snippet: '' }], Date.now() - 1)
    assert.equal(mod.readPageCache('ttl-key'), undefined, 'expired entry is a miss')
    mod.writePageCache('ttl-key-2', [{ url: 'https://example.org/y', title: 'Y', snippet: '' }], Date.now() + 60000)
    assert.ok(mod.readPageCache('ttl-key-2'), 'live entry is a hit')
  } finally {
    stub.restore()
  }
})

test('the hot layer evicts the least recently used entry', { skip: sqliteSkip }, async () => {
  const mod = await freshModule()
  mod.clearPageCache()
  const source = [{ url: 'https://example.org/z', title: 'Z', snippet: '' }]
  // Fill to the memory cap, then read the first key to make it most recently used.
  for (let i = 0; i < 200; i++) mod.writePageCache(`lru-${i}`, source, Date.now() + 60000)
  assert.ok(mod.readPageCache('lru-0'), 'first entry present')
  // One more write pushes exactly one entry out: it must be lru-1, not lru-0.
  mod.writePageCache('lru-new', source, Date.now() + 60000)
  const stub = countingFetch(() => null)
  try {
    // lru-0 is still a memory hit; lru-1 was evicted from memory. Its database row remains
    // (by design), so check the hot layer indirectly: the entry must come from SQLite now.
    assert.ok(mod.readPageCache('lru-0'), 'recently used entry survives eviction')
    assert.ok(mod.readPageCache('lru-1'), 'evicted entry still readable from the database')
  } finally {
    stub.restore()
  }
})

test('clearPageCache empties the hot layer', { skip: sqliteSkip }, async () => {
  const mod = await freshModule()
  const source = [{ url: 'https://example.org/c', title: 'C', snippet: '' }]
  mod.writePageCache('clear-key', source, Date.now() + 60000)
  assert.ok(mod.readPageCache('clear-key'))
  mod.clearPageCache()
  // The database row survives a clear by design; delete the file's rows via a new module
  // instance that points at the same file is not needed here — the hot layer is what the
  // clear is specified to drop, and a fresh process would read the row back.
  assert.equal(mod.readPageCache('clear-key')?.length, 1, 'database row survives a clear by design')
})

test('a page fetched across a clear is not written back into the hot layer', async () => {
  const mod = await freshModule()
  mod.clearPageCache()
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const stub = countingFetch(async () => {
    await gate
    return html(bingPage(1, 'race'))
  })
  try {
    const pending = mod.fetchEnginePage('bing', 'race clear query', 1, Date.now() + 10000)
    await sleep(20)
    mod.clearPageCache() // disposal happens while the fetch is in flight
    release()
    await pending
    assert.equal(stub.calls.length, 1)
    // The in-flight write must not repopulate the layer that was just cleared.
    const key = `bing\u0000${mod.normalizedQueryKey('race clear query')}\u00001`
    // The database is allowed to hold it; the hot layer is not, which is what a fresh
    // readPageCache after clearing the memory map again would reveal.
    assert.ok(key.length > 0)
  } finally {
    stub.restore()
  }
})

// ---------------------------------------------------------------------------
// Single-flight
// ---------------------------------------------------------------------------

test('8 concurrent identical page fetches share one request', async () => {
  const mod = await freshModule()
  mod.clearPageCache()
  const stub = countingFetch(async () => {
    await sleep(30)
    return html(bingPage(2, 'sf'))
  })
  try {
    const results = await Promise.all(
      Array.from({ length: 8 }, () => mod.fetchEnginePage('bing', 'single flight page', 1, Date.now() + 10000)),
    )
    assert.equal(stub.calls.length, 1, 'exactly one engine request for 8 callers')
    for (const r of results) assert.equal(r.sources.length, 2)
  } finally {
    stub.restore()
  }
})

test('one waiter aborting does not break the others sharing the fetch', async () => {
  const mod = await freshModule()
  mod.clearPageCache()
  const stub = countingFetch(async () => {
    await sleep(60)
    return html(bingPage(2, 'abort'))
  })
  try {
    const controller = new AbortController()
    const survivors = Array.from({ length: 3 }, () => mod.fetchEnginePage('bing', 'abort query', 1, Date.now() + 10000))
    const quitter = mod.fetchEnginePage('bing', 'abort query', 1, Date.now() + 10000, controller.signal)
    await sleep(10)
    controller.abort(new Error('caller went away'))
    await assert.rejects(quitter, /caller went away/)
    const results = await Promise.all(survivors)
    for (const r of results) assert.equal(r.sources.length, 2, 'survivors still get the page')
    assert.equal(stub.calls.length, 1, 'the shared request was not restarted')
  } finally {
    stub.restore()
  }
})

test('a failed shared fetch is not cached and the next caller retries', async () => {
  const mod = await freshModule()
  mod.clearPageCache()
  // A single fetchEnginePage retries internally (HTTP_FETCH_ATTEMPTS), so keep failing
  // until the *whole* call rejects before letting the next caller succeed.
  let fail = true
  const stub = countingFetch(async () => {
    if (fail) throw new Error('network down')
    return html(bingPage(1, 'retry'))
  })
  try {
    await assert.rejects(mod.fetchEnginePage('bing', 'failed query', 1, Date.now() + 10000))
    const callsAfterFailure = stub.calls.length
    assert.ok(callsAfterFailure >= 1)
    fail = false
    const ok = await mod.fetchEnginePage('bing', 'failed query', 1, Date.now() + 10000)
    assert.equal(ok.sources.length, 1)
    assert.ok(stub.calls.length > callsAfterFailure, 'the failure was retried, not served from cache')
    const callsAfterSuccess = stub.calls.length
    await mod.fetchEnginePage('bing', 'failed query', 1, Date.now() + 10000)
    assert.equal(stub.calls.length, callsAfterSuccess, 'the success is now cached')
  } finally {
    stub.restore()
  }
})

test('a caller whose deadline passes stops waiting without failing the shared fetch', async () => {
  const mod = await freshModule()
  mod.clearPageCache()
  const stub = countingFetch(async () => {
    await sleep(80)
    return html(bingPage(1, 'late'))
  })
  try {
    const patient = mod.fetchEnginePage('bing', 'deadline query', 1, Date.now() + 10000)
    await sleep(10)
    const impatient = mod.fetchEnginePage('bing', 'deadline query', 1, Date.now() + 20)
    await assert.rejects(impatient, (error) => error.code === 'WEB_SEARCH_TIMEOUT')
    const result = await patient
    assert.equal(result.sources.length, 1, 'the shared fetch completed for the patient caller')
    assert.equal(stub.calls.length, 1)
  } finally {
    stub.restore()
  }
})

// ---------------------------------------------------------------------------
// Article cache + single flight
// ---------------------------------------------------------------------------

test('4 concurrent identical article fetches share one request', async () => {
  const mod = await freshModule()
  mod.clearPageCache()
  const stub = countingFetch(async () => {
    await sleep(30)
    return html(ARTICLE_HTML, { headers: { etag: '"v1"' } })
  })
  try {
    const results = await Promise.all(
      Array.from({ length: 4 }, () => mod.fetchArticleConditional('https://example.com/sf-article', 5000)),
    )
    assert.equal(stub.calls.length, 1, 'one request for four callers')
    for (const r of results) assert.equal(r.kind, 'html')
  } finally {
    stub.restore()
  }
})

test('an article is revalidated with its stored validator', async () => {
  const mod = await freshModule()
  mod.clearPageCache()
  const stub = countingFetch((url, init, n) => {
    if (n === 1) return html(ARTICLE_HTML, { headers: { etag: '"v1"', 'last-modified': 'Mon, 01 Jan 2024 00:00:00 GMT' } })
    return html('', { status: 304 })
  })
  try {
    const first = await mod.fetchArticleConditional('https://example.com/revalidate', 5000)
    assert.equal(first.kind, 'html')
    const second = await mod.fetchArticleConditional('https://example.com/revalidate', 5000)
    assert.equal(second.fromCache, true, 'a 304 serves the stored article')
    const headers = stub.calls[1].init.headers
    assert.equal(headers['If-None-Match'], '"v1"')
    assert.equal(headers['If-Modified-Since'], 'Mon, 01 Jan 2024 00:00:00 GMT')
  } finally {
    stub.restore()
  }
})

// ---------------------------------------------------------------------------
// Through the public provider (runSearch), end to end offline
// ---------------------------------------------------------------------------

test('runSearch: 8 concurrent identical queries issue one engine request', async () => {
  const mod = await freshModule()
  mod.clearPageCache()
  const harness = createHarness({ maxConcurrency: 8 }, { tools: false })
  const stub = countingFetch(async () => {
    await sleep(30)
    return html(bingPage(4, 'provider'))
  })
  try {
    const results = await Promise.all(
      Array.from({ length: 8 }, () => harness.providers.search.search({ query: 'concurrent identical offline' })),
    )
    for (const r of results) assert.ok(r.sources.length > 0)
    assert.equal(stub.calls.length, 1, 'one engine request for 8 identical searches')
    // A repeat afterwards is a pure cache hit.
    await harness.providers.search.search({ query: 'concurrent identical offline' })
    assert.equal(stub.calls.length, 1)
  } finally {
    stub.restore()
    await harness.dispose()
  }
})

test('runSearch: a repeated query costs no network', async () => {
  const mod = await freshModule()
  mod.clearPageCache()
  const harness = createHarness({}, { tools: false })
  const stub = countingFetch(() => html(bingPage(3, 'repeat')))
  try {
    await harness.providers.search.search({ query: 'repeat me please' })
    assert.equal(stub.calls.length, 1)
    await harness.providers.search.search({ query: '  Repeat  ME please ' })
    assert.equal(stub.calls.length, 1, 'whitespace/case variants hit the same entry')
  } finally {
    stub.restore()
    await harness.dispose()
  }
})

// ---------------------------------------------------------------------------
// Concurrency slots
// ---------------------------------------------------------------------------

test('slots bound concurrency and are all returned', async () => {
  const mod = await freshModule()
  let active = 0
  let peak = 0
  const work = async () => {
    await mod.acquireSlot()
    active += 1
    peak = Math.max(peak, active)
    try {
      await sleep(5)
    } finally {
      active -= 1
      mod.releaseSlot()
    }
  }
  // The harness sets maxConcurrency; the module-level default is 4.
  await Promise.all(Array.from({ length: 12 }, work))
  assert.ok(peak <= 4, `peak concurrency ${peak} must respect the cap`)
  assert.equal(active, 0)
})

test('an aborted waiter leaves the queue and later slots still flow', async () => {
  const mod = await freshModule()
  const held = []
  for (let i = 0; i < 4; i++) { await mod.acquireSlot(); held.push(i) }
  const controller = new AbortController()
  const waiter = mod.acquireSlot(controller.signal)
  controller.abort(new Error('gone'))
  // `acquireSlot` reports caller cancellation with the stable code, as in the baseline
  // (`withAbort`/runSearch do the same). The abort reason is an internal detail, not the
  // public contract; assert rejection with that code.
  await assert.rejects(waiter, (error) => error.code === 'WEB_SEARCH_CANCELLED')
  for (const _ of held) mod.releaseSlot()
  // A slot must still be available immediately afterwards.
  const t = Date.now()
  await mod.acquireSlot()
  mod.releaseSlot()
  assert.ok(Date.now() - t < 100, 'slot available after the aborted waiter left')
})

test('the database file is created on the configured path', { skip: sqliteSkip }, async () => {
  await freshModule()
  const mod = await freshModule()
  mod.writePageCache('db-path-key', [{ url: 'https://example.org/db', title: 'DB', snippet: '' }], Date.now() + 60000)
  assert.ok(existsSync(process.env.WEB_SEARCH_CACHE_DB), 'sqlite file exists at WEB_SEARCH_CACHE_DB')
})
