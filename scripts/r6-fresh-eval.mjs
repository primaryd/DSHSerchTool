#!/usr/bin/env node
/**
 * Round-6 FRESH live search-quality probe.
 *
 * Independent 31-query set (test/fixtures/quality-queries-r6.mjs) covering
 * different sentence patterns and domains from the R4 fixture. Uses the same
 * scoring primitives as scripts/quality-eval-r4.mjs so numbers are internally
 * comparable to R4 *within this style of labels*, but the query content is new.
 *
 * Usage:
 *   node scripts/r6-fresh-eval.mjs --out /tmp/r6-eval.json
 *   node scripts/r6-fresh-eval.mjs --module /abs/path/index.js --delay 5000
 *   node scripts/r6-fresh-eval.mjs --limit 3 --delay 3000
 */
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import process from 'node:process'

import { QUALITY_QUERIES_R6, CATEGORY_ORDER_R6 } from '../test/fixtures/quality-queries-r6.mjs'
import { loadPlugin, scoreQuery, summarize, formatReport } from './quality-eval-r4.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function parseArgs(argv) {
  const arg = (name, fallback) => {
    const i = argv.indexOf(name)
    return i === -1 ? fallback : argv[i + 1]
  }
  const cats = argv.flatMap((a, i) => (a === '--category' && argv[i + 1] ? argv[i + 1].split(',') : [])).map((s) => s.trim()).filter(Boolean)
  return {
    module: resolve(arg('--module', resolve(new URL('../index.js', import.meta.url).pathname))),
    out: resolve(arg('--out', '/tmp/r6-eval.json')),
    delay: Math.max(1000, Number(arg('--delay', 4000)) || 4000),
    limit: argv.includes('--limit') ? Math.max(1, Number(arg('--limit', 1)) || 1) : null,
    categories: cats,
    maxResults: Math.max(1, Number(arg('--maxResults', 8)) || 8),
  }
}

function gitCommit(dir) {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim() } catch { return null }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const selected = QUALITY_QUERIES_R6.filter((q) => !opts.categories.length || opts.categories.includes(q.category))
  if (!selected.length) { console.error('no queries matched'); process.exit(2) }
  const queries = opts.limit ? selected.slice(0, opts.limit) : selected
  const fixtureHash = createHash('sha256').update(JSON.stringify(selected)).digest('hex').slice(0, 12)
  const startedAt = new Date()
  console.log(`r6 fresh eval: ${queries.length} queries, module=${opts.module}, delay=${opts.delay}ms`)
  let plugin
  try { plugin = await loadPlugin(opts.module, { maxResults: opts.maxResults }) }
  catch (error) { console.error(`failed to load module: ${error.message}`); process.exit(2) }

  const records = []
  const retries = []
  const runOne = async (spec) => {
    const t0 = Date.now()
    try {
      const result = await plugin.handlers.search.search({ query: spec.query, maxResults: opts.maxResults })
      return { sources: result?.sources ?? [], content: result?.content ?? '', latencyMs: Date.now() - t0 }
    } catch (error) {
      return { sources: [], content: '', latencyMs: Date.now() - t0, error }
    }
  }
  for (const [index, spec] of queries.entries()) {
    let result = await runOne(spec)
    if (result.error && !process.env.R6_NO_RETRY) {
      const at = new Date().toISOString()
      console.log(`  ! ${spec.id} failed (${result.error.message?.slice(0, 120)}); retrying in 60s`)
      await sleep(60_000)
      result = await runOne(spec)
      retries.push({ id: spec.id, at, error: String(result.error?.message ?? '').slice(0, 200) || null, recovered: !result.error })
    }
    let record
    try { record = scoreQuery(spec, result, result.latencyMs) }
    catch (error) { console.error(`score failed for ${spec.id}: ${error.stack}`); process.exit(2) }
    records.push(record)
    console.log(
      `${String(index + 1).padStart(2)}/${queries.length} ${spec.id.padEnd(24)} ${record.engine.engine.padEnd(5)}`
      + ` ${record.engine.fallback ? 'fallback' : '        '} n=${record.count} on-topic@5=${(record.onTopicAt5 * 100).toFixed(0).padStart(3)}%`
      + ` gold@3=${record.goldHitAt3 ? 'Y' : 'n'} ${record.latencyMs}ms${record.error ? ` ERROR ${record.error}` : ''}`,
    )
    if (index < queries.length - 1) await sleep(opts.delay)
  }
  const finishedAt = new Date()
  const summary = summarize(records, CATEGORY_ORDER_R6)
  const report = {
    suite: 'r6-fresh', fixtureHash, module: opts.module, gitCommit: gitCommit(dirname(opts.module)),
    startedAt: startedAt.toISOString(), finishedAt: finishedAt.toISOString(),
    options: { delayMs: opts.delay, maxResults: opts.maxResults },
    retries, records, summary,
  }
  mkdirSync(dirname(opts.out), { recursive: true })
  writeFileSync(opts.out, JSON.stringify(report, null, 2) + '\n')
  console.log('')
  console.log(formatReport(summary))
  console.log('')
  console.log(`wrote ${opts.out}`)
  console.log(`overall: on-topic@5=${(summary.overall.onTopicAt5 * 100).toFixed(1)}% goldHit@3=${(summary.overall.goldHitAt3Rate * 100).toFixed(1)}% fallback=${(summary.overall.fallbackRate * 100).toFixed(1)}% errors=${summary.overall.errors} median=${summary.overall.latencyMedianMs}ms`)
}
main().catch((error) => { console.error(error?.stack ?? String(error)); process.exit(1) })
