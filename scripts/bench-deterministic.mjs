/**
 * Deterministic, mocked benchmark comparing the baseline plugin against the working tree.
 *
 * No real network: globalThis.fetch is stubbed with a slow, counting handler, so the
 * numbers are stable and the coalescing counts are exact. Each module is imported with its
 * own cache database path so the two builds never share persisted rows.
 *
 * Usage: node scripts/bench-deterministic.mjs [--baseline /path/to/baseline/index.js] [--branch /path/to/branch/index.js]
 * Output: a JSON object with a `comparison` table plus per-build raw metrics.
 */
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const argv = process.argv.slice(2)
const arg = (name, fallback) => {
  const i = argv.indexOf(name)
  return i === -1 ? fallback : argv[i + 1]
}
const BASELINE = arg('--baseline', '/tmp/bench-baseline-index.mjs')
const BRANCH = arg('--branch', new URL('../index.js', import.meta.url).pathname)

// The baseline build is optional (it is a local checkout of an older index.js). Without it
// the comparison is measured branch-vs-branch so the JSON shape stays stable and the script
// still works on a fresh CI checkout; `baselineSource` records which case was used.
const { existsSync } = await import('node:fs')
const HAS_BASELINE = existsSync(BASELINE)

const now = () => Number(process.hrtime.bigint() / 1000n) / 1000
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  return s.length ? +s[Math.floor(s.length / 2)].toFixed(3) : 0
}

/** A Bing-shaped result page the parser understands. */
function bingPage(tag = 'x') {
  const items = Array.from({ length: 5 }, (_, i) => (
    `<li class="b_algo"><h2><a href="https://example.org/${tag}-${i}">Example ${tag} ${i}</a></h2>`
    + `<p>snippet ${tag} ${i}</p></li>`
  ))
  return `<ol id="b_results">${items.join('')}</ol>`
}
const ARTICLE_HTML = `<!doctype html><html><head><title>Example Domain</title></head><body>
<article><p>${'This is the article body. '.repeat(40)}</p></article></body></html>`

function response(body, { status = 200, headers = {} } = {}) {
  const map = new Map(Object.entries({ 'content-type': 'text/html; charset=utf-8', ...headers }).map(([k, v]) => [k.toLowerCase(), String(v)]))
  return {
    ok: status >= 200 && status < 300, status, statusText: 'OK',
    headers: { get: (n) => map.get(String(n).toLowerCase()) ?? null, [Symbol.iterator]: () => map[Symbol.iterator]() },
    async text() { return body }, async arrayBuffer() { return new TextEncoder().encode(body).buffer },
    body: null, url: '',
  }
}

/** Install a counting, slow fetch. Returns a handle with `.count` and `.restore()`. */
function mockFetch(delayMs) {
  const original = globalThis.fetch
  const handle = { count: 0 }
  globalThis.fetch = async (input) => {
    handle.count += 1
    await new Promise((r) => setTimeout(r, delayMs))
    const url = typeof input === 'string' ? input : input?.url
    return response(url.includes(' article') || url.includes('example.com') ? ARTICLE_HTML : bingPage())
  }
  handle.restore = () => { globalThis.fetch = original }
  return handle
}

async function load(label, path) {
  const DB = join(tmpdir(), `bench-det-${label}-${process.pid}.db`)
  for (const f of [DB, `${DB}-wal`, `${DB}-shm`]) { try { rmSync(f) } catch {} }
  process.env.WEB_SEARCH_CACHE_DB = DB
  const mod = await import(pathToFileURL(path).href + `?label=${label}`)
  return { mod, DB }
}

async function runBuild(label, path) {
  const { mod, DB } = await load(label, path)
  const out = { label }
  const deadline = () => Date.now() + 5000

  // 1. Cold page fetch latency (one network call).
  {
    mod.clearPageCache()
    const stub = mockFetch(5)
    const t = now()
    const r = await mod.fetchEnginePage('bing', `cold ${label}`, 1, deadline())
    out.coldMs = +(now() - t).toFixed(2)
    out.coldFetches = stub.count
    out.coldSources = r.sources.length
    stub.restore()
  }

  // 2. Cache-hit latency: repeat the same fetch 200 times, no network expected.
  {
    const stub = mockFetch(0)
    const xs = []
    for (let i = 0; i < 200; i++) {
      const t = now()
      await mod.fetchEnginePage('bing', `cold ${label}`, 1, deadline())
      xs.push(now() - t)
    }
    out.cacheHitMedianMs = median(xs)
    out.cacheHitFetches = stub.count // must be 0
    stub.restore()
  }

  // 3. Page single-flight: N concurrent identical uncached calls with a slow fetch.
  {
    mod.clearPageCache()
    const stub = mockFetch(25)
    for (const N of [4, 8]) {
      const q = `coalesce page ${label} ${N}`
      const t = now()
      await Promise.all(Array.from({ length: N }, () => mod.fetchEnginePage('bing', q, 1, deadline())))
      out[`pageCoalesce${N}`] = { fetches: stub.count, wallMs: +(now() - t).toFixed(2) }
      stub.count = 0
    }
    stub.restore()
  }

  // 4. Cache-write cost: 200 distinct writes (baseline prunes each; branch amortises).
  {
    mod.clearPageCache()
    const stub = mockFetch(0)
    const src = [{ url: 'https://example.org/w', title: 'W', snippet: '' }]
    const t = now()
    for (let i = 0; i < 200; i++) mod.writePageCache(`write ${label} ${i}`, src)
    out.write200Ms = +(now() - t).toFixed(2)
    stub.restore()
  }

  // 5. Article single-flight: 4 concurrent identical fetches of one URL.
  //    Baseline does not export fetchArticleConditional, so drive it through runFetch
  //    (which uses the same internal function on both builds).
  {
    const stub = mockFetch(25)
    const url = `https://example.com/article-${label}`
    const t = now()
    const fetchArticle = mod.fetchArticleConditional
      ? (u) => mod.fetchArticleConditional(u, 5000)
      : (u) => mod.runFetch(u, 5000)
    await Promise.all(Array.from({ length: 4 }, () => fetchArticle(url)))
    out.articleCoalesce4 = { fetches: stub.count, wallMs: +(now() - t).toFixed(2) }
    stub.restore()
  }

  // 6. Slot throughput: 12 acquisitions, cap 4, count how many run concurrently.
  {
    // apply() sets maxConcurrency; use a minimal web ctx.
    let active = 0
    let peak = 0
    const ctx = {
      web: { registerSearchProvider() {}, registerFetchProvider() {} },
      get: () => null,
      effect(fn) { this._d = fn },
      tools: null,
    }
    mod.apply(ctx, { maxConcurrency: 4, tools: false })
    const t = now()
    const work = async () => {
      await mod.acquireSlot()
      active += 1
      peak = Math.max(peak, active)
      try { await new Promise((r) => setTimeout(r, 5)) } finally { active -= 1; mod.releaseSlot() }
    }
    await Promise.all(Array.from({ length: 12 }, work))
    out.slots = { peak, wallMs: +(now() - t).toFixed(2) }
  }

  for (const f of [DB, `${DB}-wal`, `${DB}-shm`]) { try { rmSync(f) } catch {} }
  return out
}

const baseline = await runBuild('baseline', HAS_BASELINE ? BASELINE : BRANCH)
const branch = await runBuild('branch', BRANCH)

const comparison = {
  cacheHitMedianMs: { baseline: baseline.cacheHitMedianMs, branch: branch.cacheHitMedianMs },
  pageCoalesce4Fetches: { baseline: baseline.pageCoalesce4.fetches, branch: branch.pageCoalesce4.fetches },
  pageCoalesce4WallMs: { baseline: baseline.pageCoalesce4.wallMs, branch: branch.pageCoalesce4.wallMs },
  pageCoalesce8Fetches: { baseline: baseline.pageCoalesce8.fetches, branch: branch.pageCoalesce8.fetches },
  pageCoalesce8WallMs: { baseline: baseline.pageCoalesce8.wallMs, branch: branch.pageCoalesce8.wallMs },
  articleCoalesce4Fetches: { baseline: baseline.articleCoalesce4.fetches, branch: branch.articleCoalesce4.fetches },
  write200Ms: { baseline: baseline.write200Ms, branch: branch.write200Ms },
  slotsPeak: { baseline: baseline.slots.peak, branch: branch.slots.peak },
}

console.log(JSON.stringify({
  baselineSource: HAS_BASELINE ? BASELINE : null,
  comparison,
  baseline,
  branch,
}, null, 2))
