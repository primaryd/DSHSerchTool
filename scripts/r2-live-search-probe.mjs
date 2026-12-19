/**
 * R2 live search probe: runs real queries through the plugin's registered search
 * provider (real network, real engines) and records per-query latency, result count,
 * top-3 title/host, and whether a rate-limit page or fallback path was observed.
 *
 * Run (no cache so every query hits the network):
 *   WEB_SEARCH_CACHE_DB=/tmp/r2-live-search-probe-$$.db node scripts/r2-live-search-probe.mjs out.json [index.js]
 *
 * The optional second argument lets the same probe run against a baseline copy
 * (e.g. /tmp/r2b-baseline-index.js) so before/after tables come from identical code paths.
 */
process.env.WEB_SEARCH_CACHE_DB = process.env.WEB_SEARCH_CACHE_DB || `/tmp/r2-live-search-probe-${process.pid}.db`
const OUT = process.argv[2] || '/tmp/r2-live-search-probe.json'
const MODULE = process.argv[3] || '../index.js'

const { writeFileSync } = await import('node:fs')
const { pathToFileURL } = await import('node:url')
const { resolve } = await import('node:path')
const moduleUrl = pathToFileURL(MODULE.startsWith('/') ? MODULE : resolve(process.cwd(), MODULE)).href
const { apply } = await import(moduleUrl)

const CONFIG = {
  timeoutMs: 25000,
  fetchTimeoutMs: 20000,
  maxConcurrency: 2,
  idleMs: 50,
  browserEngine: 'lightpanda',
  lightpandaCdpUrl: 'http://127.0.0.1:9222',
  lightpandaAutoStart: false,
  lightpandaBin: '/usr/local/bin/lightpanda',
  lightpandaFailThreshold: 3,
  lightpandaCooldownMs: 60000,
}

const QUERIES = [
  { id: 'tree-algo', query: '决策树 算法' },
  { id: 'ai-2026', query: '2026 最新 AI 模型' },
  { id: 'python-tree', query: '如何用 Python 实现决策树' },
  { id: 'air-quality', query: '空气质量 标准' },
]

function createHarness(config) {
  const providers = { search: null, fetch: null }
  const disposers = []
  const ctx = {
    web: {
      registerSearchProvider(p) { providers.search = p; return () => { providers.search = null } },
      registerFetchProvider(p) { providers.fetch = p; return () => { providers.fetch = null } },
    },
    get(name) { return name === 'tools' ? { register() { return () => {} } } : null },
    effect(fn) { const c = fn(); if (typeof c === 'function') disposers.push(c) },
  }
  apply(ctx, config)
  return {
    providers,
    async dispose() { for (const c of disposers.splice(0)) { try { await c() } catch {} } },
  }
}

function hostOf(url) { try { return new URL(url).hostname } catch { return '' } }

const harness = createHarness(CONFIG)
const rows = []
try {
  for (const { id, query } of QUERIES) {
    const started = Date.now()
    const row = { id, query, startedAt: new Date().toISOString() }
    try {
      const result = await harness.providers.search.search({ query, maxResults: 8 })
      row.ok = true
      row.ms = Date.now() - started
      const results = Array.isArray(result?.sources) ? result.sources : []
      row.count = results.length
      row.engine = result?.engine ?? result?.provider ?? null
      row.contentChars = typeof result?.content === 'string' ? result.content.length : 0
      row.truncated = Boolean(result?.truncated)
      row.top3 = results.slice(0, 3).map(r => ({ title: r.title ?? '', url: r.url ?? '', host: hostOf(r.url ?? ''), snippet: String(r.snippet ?? '').slice(0, 80) }))
      row.yearHit = results.filter(r => /2026/.test(`${r.title ?? ''} ${r.snippet ?? ''} ${r.url ?? ''}`)).length
      row.allHosts = [...new Set(results.map(r => hostOf(r.url ?? '')))]
      console.log(JSON.stringify({ id, ms: row.ms, count: row.count, engine: row.engine, top3: row.top3.map(t => t.host) }))
    } catch (e) {
      row.ok = false
      row.ms = Date.now() - started
      row.code = e?.code ?? null
      row.message = String(e?.message ?? e).slice(0, 300)
      console.log(JSON.stringify({ id, ms: row.ms, ok: false, code: row.code, message: row.message }))
    }
    rows.push(row)
  }
} finally {
  await harness.dispose()
}
writeFileSync(OUT, JSON.stringify({ createdAt: new Date().toISOString(), module: MODULE, config: CONFIG, rows }, null, 2))
console.log('WROTE', OUT)
