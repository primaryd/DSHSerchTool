/**
 * Offline ranking evaluation for the r2 rank-fusion work.
 *
 * Loads a plugin module (baseline or branch) and the deterministic fixture, runs the
 * module's mergeRanked on each query's candidate lists, and reports aggregate metrics:
 *   NDCG@5 (graded labels 0–3), top-3 precision (label >= 2),
 *   duplicate count (logical groups appearing more than once in the returned top 5),
 *   unique hosts (bare hostnames in the returned top 5),
 *   low-value count (LOW_VALUE_HOSTS matches in the top 3),
 *   snippet coverage (top 5 with a non-empty snippet distinct from the title).
 *
 * Usage: node scripts/eval-ranking-r2.mjs <path-to-index.js>
 */
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { fixture } from '../test/fixtures/ranking-r2/candidates.mjs'

const modulePath = process.argv[2]
if (!modulePath) {
  console.error('usage: node scripts/eval-ranking-r2.mjs <path-to-index.js>')
  process.exit(2)
}
const require = createRequire(import.meta.url)
const mod = await import(pathToFileURL(modulePath).href + `?t=${Date.now()}`)
if (mod.apply === undefined) {
  // The module needs its DSH host globals to be importable; provide a minimal stub.
  // The baseline copy is the same file and only needs `apply` to define functions.
  console.error('module did not export apply')
  process.exit(2)
}

const LOW_VALUE_HOSTS = /(^|\.)(baike\.baidu\.com|zhidao\.baidu\.com|zdict\.net|hanyuguoxue\.com|dict\.cn|dict\.baidu\.com|wikipedia\.org)$/
const hostOf = (url) => { try { return new URL(url).hostname } catch { return '' } }

function dcg(gains) {
  return gains.reduce((sum, g, i) => sum + g / Math.log2(i + 2), 0)
}

function evaluateOne(query, candidates) {
  // Group candidates by engine in their given rank order, replicating an engine list.
  const engines = [...new Set(candidates.map(c => c.engine))]
  const lists = engines.map(e => candidates.filter(c => c.engine === e).sort((a, b) => a.rank - b.rank))
  const primary = lists[0]
  const extra = lists[1] ?? []
  const stripped = (s) => ({ url: s.url, title: s.title, snippet: s.snippet })
  const merged = mod.mergeRanked(primary.map(stripped), extra.map(stripped), query, 5)
  const byUrl = new Map(candidates.map(c => [c.url, c]))
  const top5 = merged.slice(0, 5)
  const gains = top5.map(s => byUrl.get(s.url)?.label ?? 0)
  const ideal = candidates.map(c => c.label).sort((a, b) => b - a).slice(0, 5)
  const ndcg = ideal.length && dcg(ideal) > 0 ? dcg(gains) / dcg(ideal) : 0
  const top3 = top5.slice(0, 3)
  const precision3 = top3.filter(s => (byUrl.get(s.url)?.label ?? 0) >= 2).length / 3
  const groups = top5.map(s => byUrl.get(s.url)?.group).filter(Boolean)
  const duplicates = groups.length - new Set(groups).size
  const hosts = new Set(top5.map(s => hostOf(s.url)))
  const lowValue = top3.filter(s => LOW_VALUE_HOSTS.test(hostOf(s.url))).length
  const snippetCoverage = top5.filter(s => s.snippet && s.snippet.trim() && s.snippet.trim() !== s.title?.trim()).length / 5
  return {
    id: query === fixture[0].query ? '' : '',
    ndcg, precision3, duplicates, uniqueHosts: hosts.size, lowValue, snippetCoverage,
    top3: top3.map(s => ({ url: s.url, title: s.title, label: byUrl.get(s.url)?.label ?? 0, group: byUrl.get(s.url)?.group })),
    all: top5.map(s => byUrl.get(s.url)?.group ?? '?'),
  }
}

const results = fixture.map(f => evaluateOne(f.query, f.candidates))
const avg = (key) => results.reduce((s, r) => s + r[key], 0) / results.length
const totalDup = results.reduce((s, r) => s + r.duplicates, 0)
const totalLow = results.reduce((s, r) => s + r.lowValue, 0)
const summary = {
  modulePath,
  queries: results.length,
  ndcg5: Number(avg('ndcg').toFixed(4)),
  precision3: Number(avg('precision3').toFixed(4)),
  duplicateCount: totalDup,
  uniqueHosts: Number(avg('uniqueHosts').toFixed(2)),
  lowValueTop3: totalLow,
  snippetCoverage: Number(avg('snippetCoverage').toFixed(4)),
}
console.log(JSON.stringify({ summary, perQuery: results.map((r, i) => ({ id: fixture[i].id, ...r })) }, null, 2))
