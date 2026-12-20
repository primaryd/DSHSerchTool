#!/usr/bin/env node
/**
 * Round-7 rewrite probe: measures, per query, how many of the top rows are on topic
 * for the ORIGINAL query versus each REWRITE CANDIDATE.
 *
 * Two modes:
 *
 *   --raw   (default) Sends each query text straight to the engine through the plugin's
 *           `attemptSearchAny`, bypassing every rewrite in `runSearch`. This is how the
 *           rewrite templates were chosen: it shows whether a candidate text answers
 *           the question at all, independent of the code that will produce it.
 *   --full  Runs each query through `runSearch` (the real product path) and reports what
 *           the plugin actually did: which rewrite fired, the final list and its
 *           on-topic count.
 *
 * On-topic is counted with the plugin's own `onTopicCount` over the *original* query's
 * topic terms, so "before" and "after" are scored by the same ruler.
 *
 * Usage:
 *   node scripts/r7-probe.mjs --raw --out /tmp/r7-probe-before.json
 *   node scripts/r7-probe.mjs --full --out /tmp/r7-probe-after.json --delay 4000
 *   node scripts/r7-probe.mjs --raw --only q1,q2        # subset by id
 *   node scripts/r7-probe.mjs --raw --limit 6
 *   node scripts/r7-probe.mjs --raw --engine bing   # reproduce the verified Bing window
 *
 * Every request is spaced by --delay (default 4000 ms, floor 3500 ms) because Bing
 * throttles a burst. One run is deliberately small; the whole set is ~16 queries.
 */
process.env.WEB_SEARCH_CACHE_DB = process.env.WEB_SEARCH_CACHE_DB || `/tmp/r7-probe-${process.pid}.db`

import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import process from 'node:process'
import { execFileSync } from 'node:child_process'

const here = dirname(fileURLToPath(import.meta.url))

function parseArgs(argv) {
  const arg = (name, fallback) => {
    const i = argv.indexOf(name)
    return i === -1 ? fallback : argv[i + 1]
  }
  return {
    module: resolve(arg('--module', resolve(here, '..', 'index.js'))),
    out: resolve(arg('--out', resolve('/tmp/r7-probe.json'))),
    delay: Math.max(3500, Number(arg('--delay', 4000)) || 4000),
    mode: argv.includes('--full') ? 'full' : 'raw',
    only: (arg('--only', '') || '').split(',').map(s => s.trim()).filter(Boolean),
    limit: argv.includes('--limit') ? Math.max(1, Number(arg('--limit', 20)) || 20) : null,
    maxResults: Math.max(1, Number(arg('--maxResults', 8)) || 8),
    // Raw mode engine. Defaults to the engine `runSearch` starts with (360 for Chinese,
    // Bing for English), but the verified R7 rewrite table was measured on Bing — and
    // 360 rate-limits a probe burst long before Bing does — so `bing` is available to
    // reproduce the table exactly.
    engine: (arg('--engine', 'auto') || 'auto').toLowerCase(),
  }
}

/**
 * Probe rows. `expect` is what the R7 design decided for the query:
 *   adopt   — the candidate is expected to be adopted (on-topic strictly improves)
 *   honest  — no candidate works; the product must say it is unsure, not silently pretend
 *   keep    — a good query; no rewrite may fire (guards against over-triggering)
 */
const PROBES = [
  // --- Chinese / mixed rewrites verified live 2026-12-20 (Bing window) ---------
  { id: 'rail-seatbelt', query: '为什么高铁没有安全带', candidates: ['高铁为什么没有安全带'], expect: 'adopt' },
  { id: 'disney-ticket', query: '上海迪士尼门票怎么买', candidates: ['上海迪士尼门票'], expect: 'adopt' },
  { id: 'linux-docker', query: '如何在Linux上安装Docker', candidates: ['Linux Docker 安装'], expect: 'adopt' },
  { id: 'fastapi-ws', query: '如何用 FastAPI 写一个 WebSocket 服务', candidates: ['FastAPI WebSocket 服务'], expect: 'adopt' },
  { id: 'douban-spider', query: '用Python写一个爬虫抓取豆瓣电影', candidates: ['豆瓣电影 爬虫 Python'], expect: 'adopt' },
  { id: 'ml-start', query: '如何学习机器学习', candidates: ['机器学习 入门'], expect: 'adopt' },
  { id: 'site-ml-start', query: 'site:zhihu.com 如何学习机器学习', candidates: ['site:zhihu.com 机器学习 入门'], expect: 'adopt' },
  { id: 'passport', query: '办理护照需要什么材料', candidates: ['护照 办理 材料'], expect: 'adopt' },
  { id: 'ronaldo', query: 'C罗现在效力哪个俱乐部', candidates: ['罗纳尔多 现在效力哪个俱乐部'], expect: 'adopt' },
  // --- English rewrites ---------------------------------------------------------
  { id: 'entanglement', query: 'what is quantum entanglement', candidates: ['quantum entanglement'], expect: 'adopt' },
  { id: 'mrna', query: 'how does mRNA vaccine work', candidates: ['mRNA vaccine'], expect: 'adopt' },
  { id: 'keyboard', query: 'best budget mechanical keyboard 2026', candidates: ['mechanical keyboard'], expect: 'adopt' },
  // --- No solution found: must degrade honestly ---------------------------------
  { id: 'worldcup', query: '2026年世界杯举办城市', candidates: ['世界杯 举办城市'], expect: 'honest' },
  { id: 'dec-news', query: '2026年12月重要新闻', candidates: ['12月 重要新闻'], expect: 'honest' },
  { id: 'center-div', query: 'how to center a div in css', candidates: ['center div css'], expect: 'honest' },
  { id: 'redis-mem', query: 'Redis 和 Memcached 区别', candidates: ['Redis Memcached 区别'], expect: 'honest' },
  // --- Control: a healthy query must not be rewritten ---------------------------
  { id: 'control-chengdu', query: '成都 天气', candidates: [], expect: 'keep' },
  { id: 'control-dt', query: '决策树 算法 原理', candidates: [], expect: 'keep' },
]

function gitCommit(dir) {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim() } catch { return null }
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms))

async function loadPlugin(modulePath) {
  const db = join(mkdtempSync(join(tmpdir(), 'r7-probe-')), 'pages.db')
  process.env.WEB_SEARCH_CACHE_DB = db
  const url = pathToFileURL(modulePath).href + `?r7probe=${Date.now()}`
  const mod = await import(url)
  const handlers = { search: null }
  mod.apply({
    web: {
      registerSearchProvider: (p) => { handlers.search = p; return () => {} },
      registerFetchProvider: (p) => { handlers.fetch = p; return () => {} },
    },
    get: () => null,
    effect: () => {},
  }, { timeoutMs: 25000, maxResults: 8, lightpandaAutoStart: false, browserEngine: 'lightpanda' })
  if (!handlers.search) throw new Error('module did not register a search provider')
  return { mod, handlers }
}

function titles(sources, n = 5) {
  return sources.slice(0, n).map(s => `${s.title ?? ''}`.slice(0, 48))
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const rows = opts.limit ? PROBES.slice(0, opts.limit) : PROBES
  const selected = opts.only.length ? rows.filter(p => opts.only.includes(p.id)) : rows
  if (!selected.length) { console.error('no probes matched'); process.exit(2) }
  console.log(`r7 probe: mode=${opts.mode}, ${selected.length} queries, module=${opts.module}, delay=${opts.delay}ms`)

  const { mod, handlers } = await loadPlugin(opts.module)
  const { onTopicCount, queryTokens, isChineseQuery, topicTokens } = mod

  const records = []
  let first = true
  for (const spec of selected) {
    if (!first) await sleep(opts.delay)
    first = false
    const t0 = Date.now()
    // Score every text by the ORIGINAL query's topic terms, so candidate and original
    // are compared on the same ruler.
    const topic = topicTokens(queryTokens(spec.query)).filter(t => t.length >= 2)
    const chinese = isChineseQuery(spec.query)
    const texts = [spec.query, ...spec.candidates]
    const attempts = []
    for (const [index, text] of texts.entries()) {
      const at = Date.now()
      try {
        let sources
        let content = ''
        let engine
        if (opts.mode === 'full' && index === 0) {
          const result = await handlers.search.search({ query: text, maxResults: opts.maxResults })
          sources = result.sources ?? []
          content = result.content ?? ''
        } else {
          const eng = opts.engine === 'auto' ? (chinese ? 'so' : 'bing') : opts.engine
          const result = await mod.attemptSearchAny(undefined, eng, chinese, text, opts.maxResults, Date.now() + 20000, undefined)
          sources = result.sources ?? []
          engine = eng
        }
        attempts.push({
          text,
          role: index === 0 ? 'original' : 'candidate',
          engine,
          count: sources.length,
          onTopic: onTopicCount(sources, topic),
          titles: titles(sources),
          content,
          error: null,
          ms: Date.now() - at,
        })
      } catch (error) {
        attempts.push({ text, role: index === 0 ? 'original' : 'candidate', count: 0, onTopic: 0, titles: [], content: '', error: String(error?.message ?? error).slice(0, 160), ms: Date.now() - at })
      }
      // Space every request, including candidate probes.
      if (index < texts.length - 1) await sleep(opts.delay)
    }
    const original = attempts[0]
    const best = attempts.slice(1).reduce((a, b) => (b.onTopic > (a?.onTopic ?? -1) ? b : a), undefined)
    records.push({
      id: spec.id,
      query: spec.query,
      expect: spec.expect,
      topicTerms: topic,
      original: { count: original.count, onTopic: original.onTopic, titles: original.titles, error: original.error },
      candidates: attempts.slice(1),
      bestCandidate: best ? { text: best.text, onTopic: best.onTopic, count: best.count, adopted: best.onTopic > original.onTopic } : null,
      content: original.content,
      ms: Date.now() - t0,
    })
    const b = records.at(-1)
    console.log(`${spec.id.padEnd(16)} orig ${original.count}/${original.onTopic} ontopic`
      + (b.bestCandidate ? `  |  best cand 「${b.bestCandidate.text}」 ${b.bestCandidate.count}/${b.bestCandidate.onTopic}${b.bestCandidate.adopted ? ' ADOPT' : ''}` : '')
      + (original.error ? `  ERR ${original.error}` : ''))
  }

  const payload = {
    mode: opts.mode,
    module: opts.module,
    commit: gitCommit(here),
    generatedAt: new Date().toISOString(),
    delayMs: opts.delay,
    records,
  }
  writeFileSync(opts.out, JSON.stringify(payload, null, 2))
  console.log(`wrote ${opts.out}`)
  process.exit(0)
}

main().catch((error) => { console.error(error); process.exit(1) })
