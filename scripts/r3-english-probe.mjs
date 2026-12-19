/**
 * R3 English-query live probe: runs real English queries through the registered search
 * provider (real network, real engines) and records per-query latency, result count,
 * top-3 title/host, snippet and whether a fallback / rewrite path was used.
 *
 * Run:
 *   WEB_SEARCH_CACHE_DB=/tmp/r3-en-$$.db node scripts/r3-english-probe.mjs out.json [index.js]
 *
 * The optional second argument lets the same probe run against a baseline copy so
 * before/after tables come from identical code paths.
 */
process.env.WEB_SEARCH_CACHE_DB = process.env.WEB_SEARCH_CACHE_DB || `/tmp/r3-english-probe-${process.pid}.db`
const OUT = process.argv[2] || '/tmp/r3-english-probe.json'
const MODULE = process.argv[3]

const { writeFileSync } = await import('node:fs')
const { pathToFileURL } = await import('node:url')
const { dirname, resolve } = await import('node:path')
const { fileURLToPath } = await import('node:url')
// Default to the plugin entry beside `scripts/`, independent of the shell's cwd.
const here = dirname(fileURLToPath(import.meta.url))
const MODULE_PATH = MODULE ? resolve(process.cwd(), MODULE) : resolve(here, '..', 'index.js')
const moduleUrl = pathToFileURL(MODULE_PATH).href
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
  { id: 'node-sqlite', query: 'node.js sqlite DatabaseSync' },
  { id: 'ml-tutorial', query: 'machine learning tutorial' },
  { id: 'ts-async', query: 'typescript async await' },
  { id: 'react-hooks', query: 'react hooks tutorial' },
  { id: 'tree-python', query: 'how to implement decision tree in python' },
  { id: 'git-rebase', query: 'git rebase interactive squash' },
  { id: 'dns-resolver', query: 'python dns resolver dnspython' },
  { id: 'rust-borrow', query: 'rust borrow checker explained' },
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
  return { providers, async dispose() { for (const c of disposers.splice(0)) { try { await c() } catch {} } } }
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
      row.content = String(result?.content ?? '')
      row.truncated = Boolean(result?.truncated)
      row.top3 = results.slice(0, 3).map(r => ({ title: r.title ?? '', url: r.url ?? '', host: hostOf(r.url ?? ''), snippet: String(r.snippet ?? '').slice(0, 100) }))
      // The full list, so the degradation check can be re-evaluated offline against
      // exactly the rows the provider saw rather than only the first three.
      row.rows = results.map(r => ({ title: r.title ?? '', url: r.url ?? '', snippet: String(r.snippet ?? '') }))
      row.allHosts = [...new Set(results.map(r => hostOf(r.url ?? '')))]
      row.emptySnippets = results.filter(r => !String(r.snippet ?? '').trim()).length
      console.log(JSON.stringify({ id, ms: row.ms, count: row.count, content: row.content.slice(0, 160) }))
      for (const t of row.top3) console.log(`   - ${t.title} | ${t.host}`)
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
