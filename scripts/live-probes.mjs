/**
 * Live network probes (network required). Uses the exported HTTP-level functions so the
 * numbers reflect the cache/single-flight layer without the slow browser fallback.
 *
 * Usage: node scripts/live-probes.mjs
 */
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DB = join(tmpdir(), `live-probes-${process.pid}.db`)
for (const f of [DB, `${DB}-wal`, `${DB}-shm`]) { try { rmSync(f) } catch {} }
process.env.WEB_SEARCH_CACHE_DB = DB
const mod = await import('../index.js')
const { fetchEnginePage, fetchArticleConditional, clearPageCache } = mod

const now = () => Number(process.hrtime.bigint() / 1000n) / 1000
const ms = (t) => +(now() - t).toFixed(1)
const dl = () => Date.now() + 20000

const out = {}
const tag = process.pid

// 1. Two identical search queries: cold then warm.
{
  const q = `rust ownership tutorial ${tag}`
  clearPageCache()
  const t1 = now()
  const a = await fetchEnginePage('bing', q, 1, dl())
  out.searchColdMs = ms(t1)
  out.searchColdSources = a.sources.length
  const t2 = now()
  const b = await fetchEnginePage('bing', q, 1, dl())
  out.searchWarmMs = ms(t2)
  out.searchWarmSame = JSON.stringify(a.sources) === JSON.stringify(b.sources)
}

// 2. Three concurrent identical fetches: coalescing + wall time.
{
  const q = `golang channels explained ${tag}`
  clearPageCache()
  const t = now()
  const rs = await Promise.all(Array.from({ length: 3 }, () => fetchEnginePage('bing', q, 1, dl())))
  out.concurrent3Ms = ms(t)
  out.concurrent3AllSame = rs.every((r) => JSON.stringify(r.sources) === JSON.stringify(rs[0].sources))
  out.concurrent3Sources = rs[0].sources.length
}

// 3. Article cache hit: fetch once, then again (validator revalidation or memory hit).
{
  const url = 'https://example.com/'
  clearPageCache()
  const t1 = now()
  const a = await fetchArticleConditional(url, 20000)
  out.articleFirstMs = ms(t1)
  out.articleFirstKind = a.kind
  const t2 = now()
  const b = await fetchArticleConditional(url, 20000)
  out.articleSecondMs = ms(t2)
  out.articleSecondFromCache = b.fromCache === true
  out.articleSecondKind = b.kind
}

// 4. Cancellation: an aborted caller rejects promptly; timeout enforced.
{
  const q = `cancellation probe ${tag}`
  clearPageCache()
  const c = new AbortController()
  const p = fetchEnginePage('bing', q, 1, dl(), c.signal)
  c.abort(new Error('probe-cancel'))
  const t = now()
  try {
    await p
    out.cancellation = 'UNEXPECTED_SUCCESS'
  } catch (e) {
    out.cancellationMs = ms(t)
    out.cancellationCode = e.code ?? e.message
  }
  // Timeout: deadline in the past rejects immediately with the stable timeout code.
  const t2 = now()
  try {
    await fetchEnginePage('bing', `timeout probe ${tag}`, 1, Date.now() - 1)
    out.timeout = 'UNEXPECTED_SUCCESS'
  } catch (e) {
    out.timeoutMs = ms(t2)
    out.timeoutCode = e.code ?? e.message
  }
}

console.log(JSON.stringify(out, null, 2))
for (const f of [DB, `${DB}-wal`, `${DB}-shm`]) { try { rmSync(f) } catch {} }
