/**
 * Repeatable benchmark for the web-search lightpanda plugin.
 *
 * Usage:
 *   node scripts/bench.mjs                 # live matrix (default, ~1-2 min)
 *   node scripts/bench.mjs --offline        # no network: fixture + cache timing only
 *   node scripts/bench.mjs --queries "北京天气 决策树 算法"
 *
 * Outputs:
 *   - a JSON result file under ./bench-results/
 *   - a compact Markdown table printed to stdout (copy into docs/benchmark-*.md)
 *
 * Each run uses a fresh, throwaway page-cache DB (/tmp/bench-qa-*.db) so cold
 * vs warm comparisons are meaningful and the user's ~/.cache is never touched.
 */
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

// ---------------------------------------------------------------------------
// args
// ---------------------------------------------------------------------------

const args = process.argv.slice(2)
const offline = args.includes('--offline')
const queriesArg = args.find((a) => a === '--queries')
const queries = queriesArg
  ? args.slice(args.indexOf(queriesArg) + 1).filter((a) => a !== '--offline')
  : [
      '决策树 算法',
      '北京天气',
      '温度传感器 原理',
      'Node.js sqlite DatabaseSync example',
      'python asyncio timeout',
      'Rust async trait 2025',
      'machine learning tutorial',
      '上海 天气 明天',
    ]

// ---------------------------------------------------------------------------
// fresh cache DB (set BEFORE the dynamic import of index.js — module reads it
// at load time)
// ---------------------------------------------------------------------------

const cacheDb = join(mkdtempSync(join(tmpdir(), 'bench-qa-')), 'pages.db')
process.env.WEB_SEARCH_CACHE_DB = cacheDb

const index = await import(new URL('../index.js', import.meta.url))
const { apply, DEFAULT_TIMEOUT_MS } = index

// ---------------------------------------------------------------------------
// minimal DSH-style provider registration (no full DSH runtime needed)
// ---------------------------------------------------------------------------

const handlers = { search: null, fetch: null }

const ctx = {
  web: {
    registerSearchProvider: (p) => { handlers.search = p; return () => {} },
    registerFetchProvider: (p) => { handlers.fetch = p; return () => {} },
  },
  get: () => null,
  tools: undefined,
  effect: () => {},
}

apply(ctx, {
  timeoutMs: 15_000,
  fetchTimeoutMs: 20_000,
  maxResults: 8,
  cdpUrl: 'http://127.0.0.1:9',
  lightpandaAutoStart: false,
})

// Providers resolve to the body directly (runSearch/runFetch); wrap in the
// { statusCode, body } envelope that DSH's web_search/web_fetch surface uses.
function envelope(providerFn, methodName, request, signal) {
  return providerFn[methodName](request, signal).then(
    (body) => ({ statusCode: 200, body }),
    (error) => {
      error.response = undefined
      throw error
    },
  )
}

const searchResult = async (request, signal) => envelope(handlers.search, 'search', request, signal)
// The fetch provider already returns the DSH envelope { url, statusCode, body, truncated };
// wrapping it again would hide content behind body.body.
const fetchResult = async (request, signal) => handlers.fetch.fetch(request, signal)

// ---------------------------------------------------------------------------
// metrics helpers
// ---------------------------------------------------------------------------

function hostOf(url) {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

function hasHan(s) {
  return /[\u4e00-\u9fff]/.test(s)
}

function keywordOverlap(query, sources) {
  const tokens = query.toLowerCase().split(/\s+/).filter((t) => t.length > 1)
  let hits = 0
  let total = 0
  for (const s of sources) {
    const text = `${s.title} ${s.snippet ?? ''}`.toLowerCase()
    for (const t of tokens) {
      total += 1
      if (text.includes(t)) hits += 1
    }
  }
  return total === 0 ? 0 : Math.round((hits / total) * 100)
}

// ---------------------------------------------------------------------------
// run one query (cold + warm)
// ---------------------------------------------------------------------------

async function runQuery(query) {
  const out = { query, cold: null, warm: null }
  const controller = new AbortController()

  const t0 = Date.now()
  try {
    const result = await searchResult({ query }, controller.signal)
    const sources = result.body?.sources ?? []
    out.cold = {
      ms: Date.now() - t0,
      sources: sources.length,
      uniqueHosts: new Set(sources.map((s) => hostOf(s.url))).size,
      dupTitles: countDupTitles(sources),
      snippetCoverage: snippetCoverage(sources),
      cnTitleRatio: cnTitleRatio(sources),
      keywordRelevance: keywordOverlap(query, sources),
      truncated: result.truncated ?? false,
      top: sources.slice(0, 3).map((s) => ({
        title: s.title.slice(0, 60),
        url: s.url,
        snippet: (s.snippet ?? '').slice(0, 80),
      })),
    }
  } catch (error) {
    out.cold = { ms: Date.now() - t0, error: `${error.code ?? ''} ${error.message}`.trim() }
  }

  // warm: same query again, page cache should hit (fast even if sources are 0)
  const t1 = Date.now()
  try {
    const result = await searchResult({ query }, controller.signal)
    out.warm = {
      ms: Date.now() - t1,
      sources: result.body?.sources?.length ?? 0,
      truncated: result.body?.truncated ?? false,
    }
  } catch (error) {
    out.warm = { ms: Date.now() - t1, error: `${error.code ?? ''} ${error.message}`.trim() }
  }

  return out
}

function countDupTitles(sources) {
  const seen = new Set()
  let dups = 0
  for (const s of sources) {
    const key = s.title.slice(0, 80)
    if (seen.has(key)) dups += 1
    else seen.add(key)
  }
  return dups
}

function snippetCoverage(sources) {
  if (sources.length === 0) return 0
  return Math.round(
    (sources.filter((s) => (s.snippet ?? '').length > 10).length / sources.length) * 100,
  )
}

function cnTitleRatio(sources) {
  if (sources.length === 0) return 0
  return Math.round((sources.filter((s) => hasHan(s.title)).length / sources.length) * 100)
}

// ---------------------------------------------------------------------------
// fetch benchmark
// ---------------------------------------------------------------------------

async function runFetch(url) {
  const out = { url, cold: null, warm: null }
  const controller = new AbortController()

  const t0 = Date.now()
  try {
    const result = await fetchResult({ url }, controller.signal)
    out.cold = {
      ms: Date.now() - t0,
      status: result.statusCode,
      kind: result.body?.kind,
      contentChars: result.body?.content?.length ?? 0,
      truncated: result.body?.truncated ?? false,
    }
  } catch (error) {
    out.cold = { ms: Date.now() - t0, error: `${error.code ?? ''} ${error.message}`.trim() }
  }

  const t1 = Date.now()
  try {
    const result = await fetchResult({ url }, controller.signal)
    out.warm = {
      ms: Date.now() - t1,
      status: result.statusCode,
      kind: result.body?.kind,
      contentChars: result.body?.content?.length ?? 0,
    }
  } catch (error) {
    out.warm = { ms: Date.now() - t1, error: `${error.code ?? ''} ${error.message}`.trim() }
  }

  return out
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

const startedAt = new Date().toISOString()
const results = {
  startedAt,
  cacheDb,
  mode: offline ? 'offline' : 'live',
  timeoutMs: DEFAULT_TIMEOUT_MS,
  queries: [],
  fetches: [],
}

if (!offline) {
  for (const q of queries) {
    console.error(`[bench] ${q}`)
    results.queries.push(await runQuery(q))
  }
  const fetchTargets = ['https://example.com/', 'https://zh.wikipedia.org/wiki/%E5%86%B3%E7%AD%96%E6%A0%91']
  for (const url of fetchTargets) {
    console.error(`[bench] fetch ${url}`)
    results.fetches.push(await runFetch(url))
  }
} else {
  console.error('[bench] offline mode: skipping live network calls')
  const { readPageCache, writePageCache } = index
  // offline: measure cache primitives only
  const t0 = Date.now()
  writePageCache('https://example.com/', { etag: null, lastModified: null, html: '<html><body>x</body></html>', fetchedAt: Date.now() })
  const hit = readPageCache('https://example.com/')
  results.offline = {
    cacheRoundtripMs: Date.now() - t0,
    cacheHit: !!hit,
  }
}

// ---------------------------------------------------------------------------
// output
// ---------------------------------------------------------------------------

const outFile = join(process.cwd(), 'bench-results', `bench-${Date.now()}.json`)
mkdirSync(join(process.cwd(), 'bench-results'), { recursive: true })
writeFileSync(outFile, JSON.stringify(results, null, 2))
console.error(`[bench] wrote ${outFile}`)

// compact Markdown table
console.log('## Benchmark: search')
console.log('| query | cold ms | cold sources | unique hosts | dup titles | snippet % | CN-title % | kw relevance % | warm ms | warm sources |')
console.log('|---|---|---|---|---|---|---|---|---|---|')
for (const r of results.queries) {
  const c = r.cold
  const w = r.warm
  if (c?.error) {
    console.log(`| ${r.query} | **ERR** ${c.error.slice(0, 40)} | - | - | - | - | - | - | ${w?.error ?? '-'} | - |`)
  } else {
    console.log(
      `| ${r.query} | ${c.ms} | ${c.sources} | ${c.uniqueHosts} | ${c.dupTitles} | ${c.snippetCoverage} | ${c.cnTitleRatio} | ${c.keywordRelevance} | ${w?.ms ?? '-'} | ${w?.sources ?? '-'} |`,
    )
  }
}
console.log()
console.log('## Benchmark: fetch')
console.log('| url | cold ms | status | kind | content chars | warm ms | warm status |')
console.log('|---|---|---|---|---|---|---|')
for (const r of results.fetches) {
  const c = r.cold
  const w = r.warm
  if (c?.error) {
    console.log(`| ${r.url} | **ERR** ${c.error.slice(0, 50)} | - | - | - | ${w?.error ?? '-'} | - |`)
  } else {
    console.log(
      `| ${r.url} | ${c.ms} | ${c.status} | ${c.kind} | ${c.contentChars} | ${w?.ms ?? '-'} | ${w?.status ?? '-'} |`,
    )
  }
}
if (results.offline) {
  console.log()
  console.log('## Benchmark: offline cache roundtrip')
  console.log(`| cache roundtrip ms | hit |`)
  console.log(`|---|---|`)
  console.log(`| ${results.offline.cacheRoundtripMs} | ${results.offline.cacheHit} |`)
}
