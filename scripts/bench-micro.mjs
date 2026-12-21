/**
 * Pure-function microbenchmark comparing this working tree with the r11 baseline.
 *
 * Usage:
 *   node scripts/bench-micro.mjs
 *   node scripts/bench-micro.mjs --baseline /path/to/baseline/index.js
 *
 * The script imports the baseline and current modules in the same process, checks
 * that the deterministic functions produce identical output, warms both up, and
 * reports the median of several timed samples per function.
 */
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { deepStrictEqual } from 'node:assert'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const args = process.argv.slice(2)
const baselineArg = args.includes('--baseline') ? args[args.indexOf('--baseline') + 1] : '/tmp/DSHSerchTool-baseline-r11/index.js'
const baselineIndex = baselineArg
const currentIndex = join(root, 'index.js')
const baselineAliases = join(dirname(baselineIndex), 'aliases.js')
const currentAliases = join(root, 'aliases.js')

process.env.WEB_SEARCH_CACHE_DB = join(tmpdir(), `dsh-bench-cache-${process.pid}.db`)
process.env.WEB_SEARCH_ALIAS_DB = join(tmpdir(), `dsh-bench-alias-base-${process.pid}.db`)
const base = await import(pathToFileURL(baselineIndex).href)
const baseAliases = await import(pathToFileURL(baselineAliases).href)
process.env.WEB_SEARCH_ALIAS_DB = join(tmpdir(), `dsh-bench-alias-cur-${process.pid}.db`)
const cur = await import(pathToFileURL(currentIndex).href)
const curAliases = await import(pathToFileURL(currentAliases).href)

const fixture = (name) => readFileSync(join(root, 'test', 'fixtures', name), 'utf8')
const bing = fixture('bing-cn.html')
const bingEn = fixture('bing-en.html')
const mso = fixture('mso-ai.html')
const baidu = fixture('baidu-cn.html')
const article = fixture('mso-ai.html')

const query = '决策树 算法 原理 2026'
const samples = [...cur.parseBingHtml(bing), ...cur.parseBingHtml(bingEn)].slice(0, 12)
const entries = samples.map((source, i) => ({ source, key: source.url, score: 1 / (60 + i + 1), lists: 1, normalised: 1 / (60 + i + 1) }))
const entityText = '<b>决策树 &amp; 随机森林</b> &mdash; A&#x2F;B &#20013;&#25991; &quot;Node.js&quot; &nbsp; &lt;tag&gt; &amp;lt;nested&amp;gt;  '

const cases = [
  { name: 'parseBingHtml (111 KB fixture)', fn: m => () => m.parseBingHtml(bing) },
  { name: 'parseSoHtml (403 KB fixture)', fn: m => () => m.parseSoHtml(mso) },
  { name: 'parseBaiduHtml (1.3 KB fixture)', fn: m => () => m.parseBaiduHtml(baidu) },
  { name: 'extractArticleHttp (403 KB fixture)', fn: m => () => m.extractArticleHttp(article, '') },
  { name: 'decodeEntities', fn: m => () => m.decodeEntities(entityText) },
  { name: 'queryTokens', fn: m => () => m.queryTokens(query) },
  { name: 'rerank (12 sources)', fn: m => () => m.rerank(entries, query) },
  { name: 'dedupeNearDuplicates (12 sources)', fn: m => () => m.dedupeNearDuplicates(samples) },
  { name: 'assessResultQuality (12 sources)', fn: m => () => m.assessResultQuality(query, samples) },
  { name: 'nearDuplicateTitle', fn: m => () => m.nearDuplicateTitle('决策树算法原理（1） - CSDN博客', '决策树算法原理') },
  { name: 'applyQueryAliases', aliases: true, fn: m => () => m.applyQueryAliases('Node.js 和 GPT-4o 的对比', null) },
]

const verifyCases = [
  ['parseBingHtml', m => m.parseBingHtml(bing)],
  ['parseSoHtml', m => m.parseSoHtml(mso)],
  ['parseBaiduHtml', m => m.parseBaiduHtml(baidu)],
  ['extractArticleHttp', m => m.extractArticleHttp(article, '')],
  ['decodeEntities', m => m.decodeEntities(entityText)],
  ['queryTokens', m => m.queryTokens(query)],
  ['dedupeNearDuplicates', m => m.dedupeNearDuplicates(samples)],
  ['assessResultQuality', m => m.assessResultQuality(query, samples)],
  ['nearDuplicateTitle', m => m.nearDuplicateTitle('决策树算法原理（1） - CSDN博客', '决策树算法原理')],
]
for (const [name, run] of verifyCases) deepStrictEqual(run(cur), run(base), `${name} output differs from baseline`)
deepStrictEqual(curAliases.applyQueryAliases('Node.js 和 GPT-4o 的对比', null), baseAliases.applyQueryAliases('Node.js 和 GPT-4o 的对比', null), 'applyQueryAliases output differs from baseline')
console.log('Equivalence check: all deterministic case outputs match the baseline.')

const now = () => process.hrtime.bigint()
function timeBatch(fn, iterations) {
  const start = now()
  for (let i = 0; i < iterations; i++) fn()
  return Number(now() - start)
}
function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}
function benchPair(fnBefore, fnAfter) {
  // Warm up the JIT and any lazily built caches for both versions.
  for (let i = 0; i < 20; i++) { fnBefore(); fnAfter() }
  let iterations = 1
  // Pick a batch size that takes at least ~30 ms per sample for the slower side.
  while (Math.max(timeBatch(fnBefore, iterations), timeBatch(fnAfter, iterations)) < 30e6 && iterations < 1e6) iterations *= 2
  const before = []
  const after = []
  for (let s = 0; s < 21; s++) {
    // Interleave the two versions so a pause on one side does not systematically
    // bias the comparison; the median of 21 samples filters occasional GC pauses.
    if (s % 2 === 0) {
      before.push(timeBatch(fnBefore, iterations) / iterations)
      after.push(timeBatch(fnAfter, iterations) / iterations)
    } else {
      after.push(timeBatch(fnAfter, iterations) / iterations)
      before.push(timeBatch(fnBefore, iterations) / iterations)
    }
  }
  return [median(before), median(after)]
}

console.log('')
console.log('| case | baseline ns/op | optimized ns/op | speedup |')
console.log('| --- | ---: | ---: | ---: |')
for (const item of cases) {
  const baseModule = item.aliases ? baseAliases : base
  const curModule = item.aliases ? curAliases : cur
  const [before, after] = benchPair(item.fn(baseModule), item.fn(curModule))
  const speedup = before / after
  console.log(`| ${item.name} | ${before.toFixed(0)} | ${after.toFixed(0)} | ${speedup.toFixed(2)}x |`)
}
