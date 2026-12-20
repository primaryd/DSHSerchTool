/**
 * R4 quality probe: 360 health window, pacing, paging, encoding, and plugin fallback.
 *
 * Three phases, all bounded and polite to 360's per-client limiter:
 *   1. raw window   — spaced requests to m.so.com; records status, redirect, bytes and
 *                     card counts until the limiter answers (302 -> qcaptcha or a
 *                     small challenge body). One follow-up `pn=2` is read only while
 *                     the window is still open.
 *   2. encoding     — `%20` vs `+` for the same mixed query, only while the window is
 *                     still open.
 *   3. plugin       — four representative queries through the registered search
 *                     provider with a fresh cache DB, spaced by the same gap, recording
 *                     count / top-3 hosts / latency / whether 360 answered or Bing did.
 *
 * Run:
 *   node scripts/r4-quality-probe.mjs --out /tmp/r4-quality-probe.json [--gap 1500] [--module ./index.js]
 *
 * The probe never retries a blocked host: the first non-200 / challenge answer stops
 * the raw phases. A blocked 360 is an expected environment state, not a probe failure:
 * phase 3 then documents the 360->Bing fallback path.
 */
import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
function arg(name, fallback) {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback
}
const OUT = arg('out', '/tmp/r4-quality-probe.json')
const GAP = Math.max(1000, Number(arg('gap', 1500)) || 1500)
const MAX_REQUESTS = Math.max(2, Math.min(8, Number(arg('max-requests', 6)) || 6))
const MODULE = arg('module', resolve(here, '..', 'index.js'))

process.env.WEB_SEARCH_CACHE_DB = process.env.WEB_SEARCH_CACHE_DB || `/tmp/r4-quality-probe-${process.pid}.db`
const moduleUrl = pathToFileURL(MODULE.startsWith('/') ? MODULE : resolve(process.cwd(), MODULE)).href
const { apply } = await import(moduleUrl)

const UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Mobile Safari/537.36'
const SO_BASE = 'https://m.so.com/s?q='
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const cardCount = (html) => (String(html).match(/data-pcurl=/g) ?? []).length
const isBlockedBody = (html) => /(访问异常|安全验证|请输入验证码|您的IP是)/i.test(html) || /<title>[^<]*(?:验证|error)/i.test(html)
const isQcaptcha = (location) => /qcaptcha\.so\.com|so\.com\/captcha/i.test(String(location ?? ''))

function rawRow(phase, extra) {
  return { phase, at: new Date().toISOString(), ...extra }
}

const phase1 = []
const phase2 = []
const raw = { healthy: 0, blocked: null, window: [] }

const probeQueries = [
  '决策树 算法',
  '杭州 空气质量 标准',
  '如何用 Python 实现决策树',
  'python asyncio timeout',
]

// ---- phase 1: raw 360 health window -------------------------------------
for (let i = 0; i < MAX_REQUESTS; i++) {
  const q = probeQueries[i % probeQueries.length]
  const url = `${SO_BASE}${encodeURIComponent(q)}`
  const started = Date.now()
  if (i > 0) await sleep(GAP)
  let row
  try {
    const res = await fetch(url, {
      redirect: 'manual',
      headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6' },
      signal: AbortSignal.timeout(15000),
    })
    const location = res.headers.get('location') ?? ''
    const body = res.status === 200 ? await res.text() : ''
    row = rawRow('window', {
      index: i + 1, query: q, url, status: res.status, location: location || null,
      bytes: body.length, cards: res.status === 200 ? cardCount(body) : 0,
      blocked: res.status !== 200 || isQcaptcha(location) || isBlockedBody(body),
      ms: Date.now() - started,
    })
  } catch (e) {
    row = rawRow('window', { index: i + 1, query: q, url, error: String(e?.message ?? e), blocked: true, ms: Date.now() - started })
  }
  phase1.push(row)
  raw.window.push(row)
  if (row.blocked) { raw.blocked = { at: row.at, index: row.index, status: row.status ?? null, location: row.location ?? null }; break }
  raw.healthy += 1
}

// ---- phase 1b: pn=2 on the first query while still healthy --------------
let paging = null
if (raw.healthy > 0 && !raw.blocked) {
  await sleep(GAP)
  const q = probeQueries[0]
  const url = `${SO_BASE}${encodeURIComponent(q)}&pn=2`
  const started = Date.now()
  try {
    const res = await fetch(url, {
      redirect: 'manual',
      headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6' },
      signal: AbortSignal.timeout(15000),
    })
    const body = res.status === 200 ? await res.text() : ''
    const paths = [...body.matchAll(/data-pcurl="([^"]+)"/g)].map(m => m[1])
    paging = {
      query: q, url, status: res.status, location: res.headers.get('location') || null,
      bytes: body.length, cards: paths.length, blocked: res.status !== 200 || isBlockedBody(body),
      ms: Date.now() - started,
      firstPath: paths[0] ?? null,
    }
    if (paging.blocked) raw.blocked = { at: new Date().toISOString(), index: 'pn=2', status: res.status, location: paging.location }
  } catch (e) {
    paging = { query: q, url, error: String(e?.message ?? e), blocked: true, ms: Date.now() - started }
  }
  phase2.push(rawRow('paging', paging))
}

// ---- phase 2: %20 vs + encoding while the window is still open ----------
let encoding = null
if (raw.healthy > 0 && !raw.blocked) {
  const q = '如何用 Python 实现决策树'
  const variants = [
    ['%20', `${SO_BASE}${encodeURIComponent(q)}`],
    ['+', `${SO_BASE}${q.trim().split(/\s+/).map(encodeURIComponent).join('+')}`],
  ]
  encoding = []
  for (const [label, url] of variants) {
    await sleep(GAP)
    const started = Date.now()
    let row
    try {
      const res = await fetch(url, {
        redirect: 'manual',
        headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6' },
        signal: AbortSignal.timeout(15000),
      })
      const body = res.status === 200 ? await res.text() : ''
      const titles = [...body.matchAll(/class="res-title"[^>]*>([\s\S]*?)<\/h3>/g)].map(m => m[1].replace(/<[^>]+>/g, '').trim())
      row = rawRow('encoding', {
        variant: label, url, status: res.status, location: res.headers.get('location') || null,
        bytes: body.length, cards: cardCount(body), titles: titles.slice(0, 4),
        relevant: titles.filter(t => /决策树|python|实现/i.test(t)).length,
        blocked: res.status !== 200 || isBlockedBody(body), ms: Date.now() - started,
      })
    } catch (e) {
      row = rawRow('encoding', { variant: label, url, error: String(e?.message ?? e), blocked: true, ms: Date.now() - started })
    }
    encoding.push(row)
    if (row.blocked) { raw.blocked = { at: row.at, index: `encoding:${label}`, status: row.status ?? null, location: row.location ?? null }; break }
  }
}

// ---- phase 3: plugin end-to-end (fresh cache, spaced) --------------------
const CONFIG = {
  timeoutMs: 20000,
  fetchTimeoutMs: 15000,
  maxConcurrency: 2,
  idleMs: 50,
  browserEngine: 'lightpanda',
  lightpandaCdpUrl: 'http://127.0.0.1:9222',
  lightpandaAutoStart: false,
  lightpandaBin: '/usr/local/bin/lightpanda',
  lightpandaFailThreshold: 3,
  lightpandaCooldownMs: 60000,
}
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
  return {
    providers,
    async dispose() { for (const c of disposers.splice(0)) { try { await c() } catch {} } },
  }
}
function hostOf(url) { try { return new URL(url).hostname } catch { return '' } }
const pluginQueries = [
  { id: 'zh-tree', query: '决策树 算法', cat: 'zh-general' },
  { id: 'mixed-howto', query: '如何用 Python 实现决策树', cat: 'mixed-howto' },
  { id: 'weather-false', query: '空气质量 标准', cat: 'weather-false' },
  { id: 'en-fragile', query: 'python asyncio timeout', cat: 'en-fragile' },
]
const plugin = []
const harness = createHarness(CONFIG)
try {
  for (let i = 0; i < pluginQueries.length; i++) {
    if (i > 0) await sleep(GAP)
    const { id, query, cat } = pluginQueries[i]
    const started = Date.now()
    const row = { id, query, cat, at: new Date().toISOString() }
    try {
      const result = await harness.providers.search.search({ query, maxResults: 8 })
      const results = Array.isArray(result?.sources) ? result.sources : []
      row.ok = true
      row.ms = Date.now() - started
      row.count = results.length
      row.top3 = results.slice(0, 3).map(r => ({ title: String(r.title ?? '').slice(0, 60), host: hostOf(r.url ?? ''), url: r.url ?? '' }))
      row.hosts = [...new Set(results.map(r => hostOf(r.url ?? '')))]
      row.engine = result?.engine ?? null
    } catch (e) {
      row.ok = false
      row.ms = Date.now() - started
      row.code = e?.code ?? null
      row.message = String(e?.message ?? e).slice(0, 250)
    }
    plugin.push(row)
    console.log(JSON.stringify({ phase: 'plugin', id: row.id, ok: row.ok, ms: row.ms, count: row.count ?? 0, error: row.code ?? null }))
  }
} finally {
  await harness.dispose()
}

const report = {
  createdAt: new Date().toISOString(),
  module: MODULE,
  config: { gapMs: GAP, maxRawRequests: MAX_REQUESTS },
  raw360: { healthyRequests: raw.healthy, blocked: raw.blocked, window: raw.window },
  paging,
  encoding,
  plugin,
  summary: {
    rawWindowHealthy: raw.healthy,
    rawBlocked: Boolean(raw.blocked),
    pluginOk: plugin.filter(r => r.ok).length,
    pluginTotal: plugin.length,
  },
}
writeFileSync(OUT, JSON.stringify(report, null, 2))
console.log(JSON.stringify({ summary: report.summary, out: OUT }))
