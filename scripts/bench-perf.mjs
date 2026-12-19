/**
 * Live latency benchmark for the search/fetch providers (network required).
 *
 * Usage: node scripts/bench-perf.mjs [--label NAME]
 * Set WEB_SEARCH_CACHE_DB to a fresh path per run to measure cold behaviour; the script
 * deletes the file first and reuses it between the warm/coalescing phases.
 */
import { rmSync } from 'node:fs'

const label = process.argv.includes('--label') ? process.argv[process.argv.indexOf('--label') + 1] : 'run'
const DB = process.env.WEB_SEARCH_CACHE_DB ?? '/tmp/bench-perf.db'
process.env.WEB_SEARCH_CACHE_DB = DB
for (const f of [DB, `${DB}-wal`, `${DB}-shm`]) { try { rmSync(f) } catch {} }

const mod = await import('../index.js')
const { runSearch, runFetch, clearPageCache } = mod

const now = () => Number(process.hrtime.bigint() / 1000n) / 1000
const stats = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  const at = (q) => s[Math.min(s.length - 1, Math.floor(q * s.length))]
  return { n: s.length, min: +at(0).toFixed(0), median: +at(0.5).toFixed(0), p90: +at(0.9).toFixed(0), max: +at(s.length - 1).toFixed(0) }
}

async function timed(fn) { const t = now(); try { await fn(); return now() - t } catch (e) { return { error: e.code ?? e.message, ms: +(now() - t).toFixed(0) } } }

const out = { label, phases: {} }
const banner = (s) => console.log(`\n== ${s}`)

// 1. Cold search (unique query each time so nothing is cached).
banner('cold search (unique queries)')
{
  const xs = []
  for (let i = 0; i < 5; i++) {
    const q = `decision tree algorithm benchmark ${label} ${Date.now()}-${i}`
    xs.push(await timed(() => runSearch(q, 8, 30000)))
  }
  const ok = xs.filter(x => typeof x === 'number')
  out.phases.cold = stats(ok)
  console.log('cold', out.phases.cold, xs.filter(x => typeof x !== 'number'))
}

// 2. Warm identical query (memory hit).
banner('warm identical query')
{
  // Unique per run so a stale DB from an earlier run cannot make the "first" call a hit.
  const q = `决策树 算法 ${label} ${Date.now()}`
  const first = await timed(() => runSearch(q, 8, 30000))
  const warm = []
  for (let i = 0; i < 5; i++) warm.push(await timed(() => runSearch(q, 8, 30000)))
  out.phases.warm = { first: typeof first === 'number' ? +first.toFixed(0) : first, ...stats(warm.filter(x => typeof x === 'number')) }
  console.log('first', out.phases.warm.first, 'warm', stats(warm.filter(x => typeof x === 'number')))
}

// 3. 8 concurrent identical (uncached) — coalescing.
banner('8 concurrent identical (uncached)')
{
  const q = `concurrent identical ${label} ${Date.now()}`
  const t = now()
  const rs = await Promise.allSettled(Array.from({ length: 8 }, () => runSearch(q, 8, 30000)))
  const total = now() - t
  const okCount = rs.filter(r => r.status === 'fulfilled').length
  out.phases.concurrentSame = { totalMs: +total.toFixed(0), ok: okCount, fail: 8 - okCount }
  console.log('total', +total.toFixed(0), 'ms  ok', okCount, '/8')
}

// 4. 8 concurrent distinct (throughput / slot serialization).
banner('8 concurrent distinct')
{
  const tag = Date.now()
  const t = now()
  const rs = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => runSearch(`concurrent distinct ${label} ${tag} ${i}`, 8, 30000)))
  const total = now() - t
  const okCount = rs.filter(r => r.status === 'fulfilled').length
  const errs = rs.filter(r => r.status === 'rejected').map(r => r.reason?.code ?? r.reason?.message)
  out.phases.concurrentDistinct = { totalMs: +total.toFixed(0), ok: okCount, fail: 8 - okCount, errs: [...new Set(errs)] }
  console.log('total', +total.toFixed(0), 'ms  ok', okCount, '/8', [...new Set(errs)])
}

// 5. Article fetch twice (HTTP path + cache).
banner('article fetch twice')
{
  const url = 'https://example.com/'
  const a = await timed(() => runFetch(url, 30000))
  const b = await timed(() => runFetch(url, 30000))
  out.phases.article = { first: typeof a === 'number' ? +a.toFixed(0) : a, second: typeof b === 'number' ? +b.toFixed(0) : b }
  console.log('first', out.phases.article.first, 'second', out.phases.article.second)
}

// 6. 4 concurrent identical article fetches.
banner('4 concurrent identical article fetches')
{
  const url = 'https://example.com/'
  clearPageCache()
  const t = now()
  const rs = await Promise.allSettled(Array.from({ length: 4 }, () => runFetch(url, 30000)))
  out.phases.articleConcurrent = { totalMs: +(now() - t).toFixed(0), ok: rs.filter(r => r.status === 'fulfilled').length }
  console.log('total', out.phases.articleConcurrent.totalMs, 'ms ok', out.phases.articleConcurrent.ok, '/4')
}

console.log('\nRESULT ' + JSON.stringify(out))
