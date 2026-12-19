#!/usr/bin/env node
/**
 * Local reproduction of `.github/workflows/ci.yml`.
 *
 * Runs exactly the commands the CI workflow runs, in the same order, so "green locally"
 * means "green in CI". Prints per-step pass/fail and elapsed time plus a final summary;
 * exits non-zero when any step fails.
 *
 * Usage:
 *   node scripts/ci-local.mjs               # unit tests + offline benchmark smoke
 *   node scripts/ci-local.mjs --offline-check   # additionally prove the suite needs no network
 *
 * The suite is hermetic (fetch/DNS/browser are stubbed through seams in index.js), so no
 * Lightpanda binary, no Playwright and no outbound network are required.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = new URL('..', import.meta.url).pathname
const args = process.argv.slice(2)
const OFFLINE_CHECK = args.includes('--offline-check')

const results = []
const started = Date.now()

/** Run a command, stream nothing, and record pass/fail + duration. */
function step(name, command, argv, extra = {}) {
  const t = Date.now()
  const run = spawnSync(command, argv, {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...(extra.env ?? {}) },
    maxBuffer: 64 * 1024 * 1024,
  })
  const ms = Date.now() - t
  const ok = run.status === 0
  results.push({ name, ok, ms, stdout: run.stdout ?? '', stderr: run.stderr ?? '' })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  (${(ms / 1000).toFixed(1)} s)`)
  if (!ok) {
    // Keep the tail: node --test prints the summary last, TAP prints failures inline.
    const out = `${run.stdout ?? ''}${run.stderr ?? ''}`.trim().split('\n').slice(-30).join('\n')
    console.log(out)
  }
  return run
}

/** Extract `tests/pass/fail/skipped/todo` from node --test output (spec or TAP reporter). */
function parseCounts(stdout) {
  const get = (label) => {
    const m = stdout.match(new RegExp(`^[#ℹ]\\s+${label}\\s+(\\d+)`, 'm'))
    return m ? Number(m[1]) : null
  }
  return {
    tests: get('tests'),
    pass: get('pass'),
    fail: get('fail'),
    skipped: get('skipped'),
    todo: get('todo'),
  }
}

// Per-job throwaway cache DB, mirroring the workflow's `WEB_SEARCH_CACHE_DB`.
const tmp = mkdtempSync(join(tmpdir(), 'dsh-ci-local-'))
const db = join(tmp, `dsh-web-search-ci-${process.pid}.db`)
const env = {
  WEB_SEARCH_CACHE_DB: db,
  LIGHTPANDA_BIN: '/nonexistent/lightpanda',
}

console.log(`ci-local: node ${process.version}, root ${ROOT}`)
console.log(`ci-local: WEB_SEARCH_CACHE_DB=${db}\n`)

// 1) Unit + contract tests (identical command to the workflow).
const testRun = step('unit + contract tests', process.execPath, [
  '--import', './test/setup-cache.mjs', '--test', 'test/*.test.mjs',
], { env })
const counts = parseCounts(testRun.stdout ?? '')
if (counts.tests != null) {
  console.log(`      tests ${counts.tests} / pass ${counts.pass} / fail ${counts.fail}`
    + ` / skipped ${counts.skipped ?? 0} / todo ${counts.todo ?? 0}`)
}
// node:sqlite exists from Node 22.5; older runtimes legitimately skip 3 persistence tests.
if (counts.skipped && !/node:sqlite/.test(`${testRun.stdout}${testRun.stderr}`)) {
  console.log('      note: skipped tests present — confirm they are the documented node:sqlite skips')
}

// 2) Offline benchmark smoke, asserting the JSON contract (same checks as the workflow).
const benchRun = step('deterministic benchmark smoke', process.execPath, ['scripts/bench-deterministic.mjs'], { env })
const benchJson = (() => {
  try { return JSON.parse(benchRun.stdout ?? '') } catch { return null }
})()
const coalesce = benchJson?.comparison
if (coalesce) {
  const problems = []
  if (coalesce.pageCoalesce4Fetches?.branch !== 1) problems.push('page coalescing != 1')
  if (coalesce.articleCoalesce4Fetches?.branch !== 1) problems.push('article coalescing != 1')
  results.push({ name: 'bench json contract', ok: problems.length === 0, ms: 0, stdout: problems.join('; ') })
  console.log(`${problems.length === 0 ? 'PASS' : 'FAIL'}  bench json contract`
    + (problems.length ? `  (${problems.join('; ')})` : ''))
} else {
  results.push({ name: 'bench json contract', ok: false, ms: 0, stdout: 'no parseable JSON' })
  console.log('FAIL  bench json contract  (no parseable JSON)')
}
// 3) Optional: prove the suite needs no network, by running it inside a namespace with
//    no route. Only available on Linux with unprivileged user namespaces.
if (OFFLINE_CHECK) {
  const probe = spawnSync('unshare', ['-n', '--', 'true'], { encoding: 'utf8' })
  if (probe.status !== 0) {
    console.log('SKIP  offline check  (unshare -n unavailable on this host)')
  } else {
    step('unit tests without network (unshare -n)', 'unshare', [
      '-n', '--', process.execPath, '--import', './test/setup-cache.mjs', '--test', 'test/*.test.mjs',
    ], { env })
  }
}

rmSync(tmp, { recursive: true, force: true })

const failed = results.filter(r => !r.ok)
const totalMs = Date.now() - started
console.log(`\n${failed.length === 0 ? 'ALL PASS' : `${failed.length} FAILED`}`
  + `  (${results.length} steps, ${(totalMs / 1000).toFixed(1)} s)`)
for (const r of failed) console.log(`  - ${r.name}`)
process.exit(failed.length === 0 ? 0 : 1)
