/**
 * R7 eval entry-point.
 *
 * Reuses the R4 runner (quality-eval-r4.mjs) which has been extended to
 * schemaVersion 2 semantics:
 *   - on-topic requires a SPECIFIC topic-term (filler words do not count)
 *   - goldHitAt3 kept as domain-only; goldHitAt3Topic is domain + topic
 *   - lowConfidenceSignaled / lowConfidenceMarkers per record
 *   - noiseAt5 (= lowValueAt5) per record and aggregate
 *   - canary probes: runCanary() + judgeCanaryWindow()
 *
 * New flags relative to r4:
 *   --fixture PATH   fixture module (default: R7 fixture when --category is
 *                    given for R7 categories; otherwise R4 fixture)
 *   --no-canary      skip canary probes
 *   --runs N         run N times and write a median-aggregate file
 *
 * Output JSON (schemaVersion 3) adds:
 *   canary: { records, verdict }
 *   runs: [{...sub-report}, ...]   (only when --runs > 1)
 *   median: {onTopicAt5, goldHostHitAt3Rate, ...} (only when --runs > 1)
 */

import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'

import {
  loadPlugin,
  loadFixture,
  scoreQuery,
  summarize,
  formatReport,
  runCanary,
  judgeCanaryWindow,
  aggregate,
  effectiveTopicTerms,
  MIN_DELAY_MS,
  RATE_LIMIT_RETRY_MS,
  CANARY_PROBES,
} from './quality-eval-r4.mjs'
import { CATEGORY_ORDER_R7, FILLER_TERMS_R7 } from '../test/fixtures/quality-queries-r7.mjs'

const R4_FIXTURE = new URL('../test/fixtures/quality-queries-r4.mjs', import.meta.url)
const R7_FIXTURE = new URL('../test/fixtures/quality-queries-r7.mjs', import.meta.url)

function parseR7Args(argv) {
  const arg = (name, fallback) => {
    const i = argv.indexOf(name)
    return i === -1 ? fallback : argv[i + 1]
  }
  const all = (name) => argv.flatMap((a, i) => (a === name && argv[i + 1] ? [argv[i + 1]] : []))
  const categories = all('--category').flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean)
  // Default fixture: R7 if any R7 category is requested, otherwise R4
  const defaultFixture = argv.includes('--self-test') || categories.some((c) => CATEGORY_ORDER_R7.includes(c))
    ? resolve(new URL(R7_FIXTURE).pathname)
    : resolve(new URL(R4_FIXTURE).pathname)
  return {
    module: resolve(arg('--module', resolve(new URL('../index.js', import.meta.url).pathname))),
    out: resolve(arg('--out', resolve(new URL('../docs/r7-eval.json', import.meta.url).pathname))),
    delay: Math.max(MIN_DELAY_MS, Number(arg('--delay', 4500)) || 4500),
    limit: argv.includes('--limit') ? Math.max(1, Number(arg('--limit', 1)) || 1) : null,
    categories,
    maxResults: Math.max(1, Number(arg('--maxResults', 8)) || 8),
    fixture: resolve(arg('--fixture', defaultFixture)),
    noCanary: argv.includes('--no-canary'),
    runs: Math.max(1, Number(arg('--runs', 1)) || 1),
    selfTest: argv.includes('--self-test'),
  }
}

function median(values) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function gitCommit(dir) {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
  } catch {
    return null
  }
}

export async function runOneEval(opts, { runIndex = 0 } = {}) {
  const fixture = await loadFixture(opts.fixture)
  const selected = fixture.queries.filter((q) => !opts.categories.length || opts.categories.includes(q.category))
  if (!selected.length) {
    throw new Error(`no queries matched categories: ${opts.categories.join(',')} in fixture ${opts.fixture}`)
  }
  const queries = opts.limit ? selected.slice(0, opts.limit) : selected
  const fixtureHash = createHash('sha256').update(JSON.stringify(selected)).digest('hex').slice(0, 12)

  const plugin = await loadPlugin(opts.module, { maxResults: opts.maxResults })
  const startedAt = new Date()
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const records = []
  const retries = []

  // Canary runs FIRST so the window verdict describes the conditions the
  // query loop is about to observe (the window can drift mid-run).
  let canary = null
  if (!opts.noCanary) {
    const { records: canaryRecords, verdict } = await runCanary(plugin, {
      delayMs: Math.min(opts.delay, 3000),
      maxResults: opts.maxResults,
    })
    canary = {
      probes: canaryRecords.map((r) => ({
        id: r.__canary?.id ?? r.id,
        query: r.query,
        onTopicAt5: r.onTopicAt5,
        count: r.count,
        engine: r.engine?.engine ?? null,
        fallback: r.engine?.fallback ?? false,
        error: r.error ?? null,
      })),
      verdict,
    }
    console.log(`  canary: window=${verdict.window} (${verdict.notes.join('; ') || 'all known-good probes on-topic'})`)
  }

  for (const [index, spec] of queries.entries()) {
    const t0 = Date.now()
    let result
    try {
      result = await plugin.handlers.search.search({ query: spec.query, maxResults: opts.maxResults })
    } catch (error) {
      result = { sources: [], content: '', latencyMs: Date.now() - t0, error }
    }
    // The provider's result has no timing field; measure around the call (including a
    // rate-limit retry when one is needed, so the number is end-to-end wall time).
    const elapsedMs = Date.now() - t0
    if (result.error && !process.env.R7_EVAL_NO_RETRY) {
      const at = new Date().toISOString()
      console.log(`  ! ${spec.id} failed (${String(result.error?.message ?? '').slice(0, 120)}); retrying in ${RATE_LIMIT_RETRY_MS / 1000}s`)
      await sleep(RATE_LIMIT_RETRY_MS)
      try {
        const retry = await plugin.handlers.search.search({ query: spec.query, maxResults: opts.maxResults })
        result = { sources: retry?.sources ?? [], content: retry?.content ?? '', latencyMs: Date.now() - t0 }
      } catch (error2) {
        result = { sources: [], content: '', latencyMs: Date.now() - t0, error: error2 }
      }
      retries.push({ id: spec.id, at, error: String(result.error?.message ?? '').slice(0, 200) || null, recovered: !result.error })
    }
    const record = scoreQuery(spec, result, result.latencyMs ?? elapsedMs)
    records.push(record)
    console.log(
      `  ${String(index + 1).padStart(2)}/${queries.length} ${spec.id.padEnd(28)} ${record.engine.engine.padEnd(5)}`
      + ` ${record.engine.fallback ? 'fallback' : '        '} n=${record.count} on-topic@5=${(record.onTopicAt5 * 100).toFixed(0).padStart(3)}%`
      + ` gold@3=${record.goldHitAt3 ? 'Y' : 'n'} topic@3=${record.goldHitAt3Topic ? 'Y' : 'n'} low=${record.lowConfidenceSignaled ? 'Y' : 'n'} ${record.latencyMs}ms${record.error ? ` ERR` : ''}`,
    )
    if (index < queries.length - 1) await sleep(opts.delay)
  }

  const finishedAt = new Date()
  const summary = summarize(records, fixture.categoryOrder)
  const subReport = {
    tool: 'quality-eval-r7',
    schemaVersion: 3,
    runIndex,
    timestamp: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationSec: Math.round((finishedAt - startedAt) / 1000),
    module: opts.module,
    gitCommit: gitCommit(dirname(new URL(import.meta.url).pathname)),
    node: process.version,
    options: {
      delayMs: opts.delay, limit: opts.limit, categories: opts.categories,
      maxResults: opts.maxResults, fixture: opts.fixture, noCanary: opts.noCanary,
    },
    fixture: { path: fixture.path, queries: selected.length, hash: fixtureHash },
    environment: {
      cacheDb: plugin.cacheDb,
      notes: [
        'Cold cache: fresh WEB_SEARCH_CACHE_DB per run.',
        'Engine identity is read from the provider status line and corroborated by result hosts.',
        'A rate-limited 360 window makes the plugin answer through Bing; that is recorded as fallback.',
        'schemaVersion 3: R7 scoring semantics + canary + low-confidence + noise metrics.',
      ],
    },
    canary,
    summary: { overall: summary.overall, byCategory: summary.byCategory },
    worst: summary.worst,
    retries,
    queries: records,
  }
  return subReport
}

async function main() {
  const opts = parseR7Args(process.argv.slice(2))
  if (opts.selfTest) {
    // Offline self-test: fixture shape + minTopicMatches sanity + canary verdict logic
    const fixture = await loadFixture(opts.fixture)
    const ok = fixture.queries.length >= 20
    const ids = new Set(fixture.queries.map((q) => q.id))
    const uniqueOk = ids.size === fixture.queries.length
    const minTopicOk = fixture.queries.every((q) => {
      const eff = effectiveTopicTerms(q).length
      const min = q.minTopicMatches ?? 1
      return eff > 0 && min <= eff
    })
    const canaryVerdict = judgeCanaryWindow([])
    console.log(`${ok ? 'PASS' : 'FAIL'} fixture >= 20 (${fixture.queries.length})`)
    console.log(`${uniqueOk ? 'PASS' : 'FAIL'} fixture ids unique (${ids.size})`)
    console.log(`${minTopicOk ? 'PASS' : 'FAIL'} minTopicMatches <= effectiveTopicTerms for every query`)
    console.log(`${canaryVerdict.window === 'unknown' ? 'PASS' : 'FAIL'} canary empty -> unknown`)
    process.exit(ok && uniqueOk && minTopicOk && canaryVerdict.window === 'unknown' ? 0 : 1)
  }

  console.log(`r7 quality eval: fixture=${opts.fixture}, module=${opts.module}, delay=${opts.delay}ms, runs=${opts.runs}, canary=${!opts.noCanary}`)

  const subReports = []
  for (let run = 0; run < opts.runs; run++) {
    console.log(`\n=== run ${run + 1}/${opts.runs} ===`)
    const sub = await runOneEval(opts, { runIndex: run })
    subReports.push(sub)
    if (run < opts.runs - 1) await new Promise((r) => setTimeout(r, 5000))
  }

  let report
  if (subReports.length > 1) {
    const allRecords = subReports.flatMap((s) => s.queries)
    const medianAgg = {
      onTopicAt5: median(subReports.map((s) => s.summary.overall.onTopicAt5 ?? 0)),
      goldHostHitAt3Rate: median(subReports.map((s) => s.summary.overall.goldHostHitAt3Rate ?? 0)),
      goldHitAt3TopicRate: median(subReports.map((s) => s.summary.overall.goldHitAt3TopicRate ?? 0)),
      lowConfidenceRate: median(subReports.map((s) => s.summary.overall.lowConfidenceRate ?? 0)),
      noiseAt5Rate: median(subReports.map((s) => s.summary.overall.noiseAt5Rate ?? 0)),
      latencyMedianMs: median(subReports.map((s) => s.summary.overall.latencyMedianMs ?? 0)),
      fallbackRate: median(subReports.map((s) => s.summary.overall.fallbackRate ?? 0)),
      emptyRate: median(subReports.map((s) => s.summary.overall.emptyRate ?? 0)),
    }
    report = {
      tool: 'quality-eval-r7',
      schemaVersion: 3,
      runs: subReports,
      median: medianAgg,
      ...subReports[0],
    }
  } else {
    report = subReports[0]
  }

  mkdirSync(dirname(opts.out), { recursive: true })
  writeFileSync(opts.out, `${JSON.stringify(report, null, 2)}\n`)
  const s = report.summary.overall
  console.log('\n' + formatReport({ overall: s, byCategory: report.summary.byCategory, worst: report.worst }))
  console.log(`\nwrote ${opts.out}`)
  process.exit(s.errors > 0 ? 1 : 0)
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error?.stack ?? String(error))
    process.exit(2)
  })
}

export { median }
