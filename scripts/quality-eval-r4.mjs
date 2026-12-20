#!/usr/bin/env node
/**
 * Round-4 LIVE quality evaluation for DSHSerchTool.
 *
 * Drives the plugin's own provider search path (no mocks, no edited index.js) over the
 * labelled suite in test/fixtures/quality-queries-r4.mjs, and reports per-query and
 * per-category metrics that can be compared across module builds.
 *
 * Usage (from the plugin root):
 *   node scripts/quality-eval-r4.mjs --out docs/r4-eval-baseline.json
 *   node scripts/quality-eval-r4.mjs --module /abs/path/to/other/index.js --delay 5000
 *   node scripts/quality-eval-r4.mjs --category en-fragile --limit 3
 *   node scripts/quality-eval-r4.mjs --self-test        # pure scoring check, no network
 *
 * Options:
 *   --module PATH   module to evaluate (default: <repo>/index.js)
 *   --out PATH      JSON output path (default: docs/r4-eval-latest.json)
 *   --delay MS      pause between queries (default 4000; floor 1000)
 *   --limit N       only the first N queries (smoke runs; not for a baseline)
 *   --category C    only queries of category C (repeatable, or comma separated)
 *   --maxResults N  results per query (default 8, clamped by the plugin)
 *   --fixture PATH  alternative labelled query suite (default: the R4 fixture)
 *   --self-test     run the offline scoring checks and exit
 *
 * Each run uses a fresh temporary WEB_SEARCH_CACHE_DB, so every query is cold.
 * Engine identity is inferred from the plugin's own status line (「通过 Bing / 通过
 * 360 搜索」) and corroborated by result hosts. When 360 answers with an anti-bot
 * page the plugin switches to Bing on its own; this script records that switch and
 * does NOT retry: a rate-limited 360 window is an environment fact, not a test
 * failure. A failing query is retried once after 60 s (the documented cool-down)
 * and the retry is recorded in `retries`.
 *
 * Exit code: 0 on success, 1 when any query errored or no query returned results,
 * 2 on usage/import errors. JSON is written in all non-usage cases.
 */
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import process from 'node:process'

import { QUALITY_QUERIES_R4, CATEGORY_ORDER } from '../test/fixtures/quality-queries-r4.mjs'
import { fileURLToPath } from 'node:url'

export const DEFAULT_DELAY_MS = 4000
export const DEFAULT_FIXTURE_PATH = new URL('../test/fixtures/quality-queries-r4.mjs', import.meta.url)
export const MIN_DELAY_MS = 1000
export const RATE_LIMIT_RETRY_MS = 60_000
export const TOP_K = 5
export const GOLD_K = 3

// ---------------------------------------------------------------------------
// Low-value host concept — same list the plugin uses to demote (index.js
// LOW_VALUE_HOSTS). Kept as a literal copy so this script also scores older
// builds that do not export it, and so the number means the same thing over time.
// ---------------------------------------------------------------------------
export const LOW_VALUE_HOSTS = /(^|\.)(baike\.baidu\.com|zhidao\.baidu\.com|zdict\.net|hanyuguoxue\.com|dict\.cn|dict\.baidu\.com|wikipedia\.org)$/

/** True when `host` equals `suffix` or is a subdomain of it. */
export function hostMatches(host, suffix) {
  if (!host || !suffix) return false
  const h = String(host).toLowerCase().replace(/\.$/, '')
  const s = String(suffix).toLowerCase().replace(/^\.+|\.+$/g, '')
  return h === s || h.endsWith(`.${s}`)
}

/** Bare hostname of a URL, lower-case; '' when unparsable. */
export function hostOf(url) {
  try {
    return new URL(String(url)).hostname.toLowerCase().replace(/\.$/, '')
  } catch {
    return ''
  }
}

const TWO_LABEL_SUFFIXES = new Set([
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn',
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'co.jp', 'or.jp', 'ne.jp', 'co.kr',
  'com.tw', 'org.tw', 'com.hk', 'com.au', 'net.au', 'org.au', 'co.in', 'co.nz',
])

/** Registrable site (eTLD+1 approximation) of a URL. */
export function siteOf(url) {
  const host = hostOf(url)
  if (!host || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return host
  const parts = host.split('.')
  if (parts.length <= 2) return host
  const lastTwo = parts.slice(-2).join('.')
  return TWO_LABEL_SUFFIXES.has(lastTwo) ? parts.slice(-3).join('.') : lastTwo
}

/** True when the host is on the plugin's low-value (aggregator/dictionary) list. */
export function isLowValueHost(url) {
  return LOW_VALUE_HOSTS.test(hostOf(url))
}

const textOf = (source) => [
  source?.title ?? '', source?.snippet ?? '', source?.summary ?? '',
  // Decode the URL too: percent-encoded CJK paths hide the topic word otherwise.
  safeDecode(source?.url ?? ''),
].join(' ').toLowerCase()

// ---------------------------------------------------------------------------
// Filler-word handling for topic terms (R7 scoring contract)
// ---------------------------------------------------------------------------

/**
 * Generic fillers that cannot prove on-topic on their own. A query's
 * `topicTerms` is effective only through its SPECIFIC terms: a single filler
 * term in an otherwise-specific list is dropped when it would be the only
 * specific term. (The term "2026" stays specific for year-scoped queries —
 * it is the topic; a year is not a filler.)
 */
export const FILLER_TERM_SET = new Set([
  '教程', '新闻', '区别', '对比', '原理', '怎么', '如何', '方法', '原因', '最新',
  '中文', '入门', '学习', '介绍', '是什么', '推荐', '下载', '官网', '技巧', '注意', '示例',
  'example', 'tutorial', 'how', 'to', 'what', 'is', 'the', 'and', 'vs', 'news',
  'guide', 'documentation', 'best', 'review', 'reviews', 'top',
])

/**
 * Specific topic terms for a spec: every term that is not pure filler.
 * Used by `onTopicViaTerm` and `matchedTopicTerms`.
 */
export function effectiveTopicTerms(spec) {
  return (spec?.topicTerms ?? []).filter((t) => t && !FILLER_TERM_SET.has(String(t).toLowerCase()))
}

function safeDecode(value) {
  const text = String(value ?? '')
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/** Specific topic terms from the spec that appear in a source's text. */
export function matchedTopicTerms(source, spec) {
  const terms = effectiveTopicTerms(spec)
  if (!terms.length) return []
  const text = textOf(source)
  return terms.filter((term) => {
    const t = String(term).toLowerCase()
    return t.length > 0 && text.includes(t)
  })
}

/**
 * True when the source text mentions enough SPECIFIC topic terms.
 * A lone filler term (e.g. "教程" in a how-to) does not carry the match.
 * `spec.minTopicMatches` (default 1) lets comparison/multi-anchor queries
 * require both anchors: e.g. a Redis-only page is NOT on-topic for
 * "Redis 和 Memcached 区别" when minTopicMatches is 2.
 */
export function onTopicViaTerm(source, spec) {
  const terms = effectiveTopicTerms(spec)
  if (!terms.length) return false
  const need = Math.max(1, Number(spec?.minTopicMatches) || 1)
  return matchedTopicTerms(source, spec).length >= need
}

/**
 * On-topic test, R7 semantics: a source is on topic only when its text
 * mentions specific topic terms (at least `minTopicMatches`, default 1).
 * The bare gold-domain shortcut was the R4 blind spot (gold host + off-topic
 * page counted as on-topic); a gold page that does not say the topic word is
 * not on topic. Use `goldHostHitAt` / `goldHitAtTopic` for gold metrics.
 */
export function isOnTopic(source, spec) {
  return onTopicViaTerm(source, spec)
}

/** R4-compat alias: domain-only gold hit (kept so old imports keep working). */
export const goldHitAt = goldHostHitAt

/** True when any gold host is present among the top `k` results (domain-only). */
export function goldHostHitAt(sources, spec, k = GOLD_K) {
  return (sources ?? []).slice(0, k).some((s) => {
    const host = hostOf(s?.url)
    return (spec?.goldHosts ?? []).some((g) => hostMatches(host, g))
  })
}

/** True when a top-k result both sits on a gold domain and mentions a specific topic term. */
export function goldHitAtTopic(sources, spec, k = GOLD_K) {
  return (sources ?? []).slice(0, k).some((s) => {
    const host = hostOf(s?.url)
    return (spec?.goldHosts ?? []).some((g) => hostMatches(host, g)) && onTopicViaTerm(s, spec)
  })
}

/** How many of the top `k` results hit a forbid host. */
export function forbidHits(sources, spec, k = GOLD_K) {
  return (sources ?? []).slice(0, k).filter((s) => {
    const host = hostOf(s?.url)
    return (spec?.forbidHosts ?? []).some((f) => hostMatches(host, f))
  }).length
}

/** Fraction of the top `k` results that are on topic; 0 with no results. */
export function onTopicRatio(sources, spec, k = TOP_K) {
  const top = (sources ?? []).slice(0, k)
  if (!top.length) return 0
  return top.filter((s) => isOnTopic(s, spec)).length / top.length
}

/**
 * Duplicate rate of a result list: repeated canonical URL (scheme/www/trailing
 * slash/tracking params ignored) or repeated site+title, divided by list length.
 */
export function duplicateRate(sources, canonicalize = defaultCanonicalUrl) {
  const list = sources ?? []
  if (list.length < 2) return 0
  const seenUrl = new Set()
  const seenTitle = new Set()
  let dups = 0
  for (const s of list) {
    const key = canonicalize(s?.url ?? '')
    const site = siteOf(s?.url ?? '')
    const title = String(s?.title ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
    const titleKey = site && title ? `${site}::${title}` : ''
    if ((key && seenUrl.has(key)) || (titleKey && seenTitle.has(titleKey))) {
      dups += 1
    } else {
      if (key) seenUrl.add(key)
      if (titleKey) seenTitle.add(titleKey)
    }
  }
  return dups / list.length
}

const TRACKING_PARAMS = /^(utm_[a-z]+|spm|from|fr|ref|ref_src|share_source|share_medium|s|wd|rsv_spt|rsv_idx|ie|f)$/

/** Scheme-insensitive, www/trailing-slash/tracking-param-normalised URL key. */
export function defaultCanonicalUrl(url) {
  try {
    const u = new URL(String(url))
    const host = u.hostname.toLowerCase().replace(/^www\./, '')
    const params = [...u.searchParams.entries()]
      .filter(([k]) => !TRACKING_PARAMS.test(k))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${k}=${v}`)
      .join('&')
    const path = u.pathname.replace(/\/+$/, '')
    return `${host}${path}${params ? `?${params}` : ''}`
  } catch {
    return String(url ?? '')
  }
}

/** Count of duplicate URLs (by canonical key) beyond the first occurrence. */
export function duplicateCount(sources, canonicalize = defaultCanonicalUrl) {
  const list = sources ?? []
  const seen = new Set()
  let dups = 0
  for (const s of list) {
    const key = canonicalize(s?.url ?? '')
    if (!key) continue
    if (seen.has(key)) dups += 1
    else seen.add(key)
  }
  return dups
}

/** Share of results whose snippet adds information beyond the title (and is not empty). */
export function snippetCoverage(sources) {
  const list = sources ?? []
  if (!list.length) return 0
  const covered = list.filter((s) => {
    const snippet = String(s?.snippet ?? '').trim()
    const title = String(s?.title ?? '').trim()
    return snippet.length > 0 && snippet !== title
  }).length
  return covered / list.length
}

/** Share of the query's topic terms that appear in at least one of the top `k` results. */
export function topicCoverage(sources, spec, k = TOP_K) {
  const terms = spec?.topicTerms ?? []
  if (!terms.length) return 0
  const text = (sources ?? []).slice(0, k).map(textOf).join(' ')
  return terms.filter((t) => text.includes(String(t).toLowerCase())).length / terms.length
}

/**
 * Share of top-k results that carry a result date the parser can read AND that is
 * not older than `maxAgeDays`. Returns null when no topic-year constraint applies.
 */
export function freshnessRatio(sources, spec, k = TOP_K, nowMs = Date.now()) {
  if (!spec?.year) return null
  const top = (sources ?? []).slice(0, k)
  if (!top.length) return 0
  const limit = nowMs - 365 * 86_400_000
  const fresh = top.filter((s) => {
    const text = `${s?.snippet ?? ''} ${s?.url ?? ''}`
    const years = [...text.matchAll(/\b(20\d{2})\b/g)].map((m) => Number(m[1]))
    if (!years.length) return true // undated: not counted as stale
    return Math.max(...years) >= new Date(limit).getUTCFullYear()
  }).length
  return fresh / top.length
}

/**
 * Composite failure score in [0,1], higher = worse. Weights are documented in
 * docs/r4-eval-suite.md; it only ranks queries, it is not a headline metric.
 */
export function failureScore(record) {
  const count = record?.count ?? 0
  if (!count || record?.error) return 1
  const top3 = record.top3 ?? []
  const top3Len = top3.length || 1
  const offTop3 = top3.filter((t) => !t.onTopic).length / top3Len
  const lowTop3 = top3.filter((t) => t.lowValue).length / top3Len
  const value = 0.40 * (1 - (record.onTopicAt5 ?? 0))
    + 0.30 * offTop3
    + 0.20 * lowTop3
    + 0.10 * (record.duplicateRate ?? 0)
    + 0.10 * ((record.goldHitAt3 ?? record.goldHostHitAt3) ? 0 : 1)
  return Math.max(0, Math.min(1, Number(value.toFixed(4))))
}

// ---------------------------------------------------------------------------
// engine detection
// ---------------------------------------------------------------------------

export const ENGINE_STATUS_PATTERNS = [
  [/已切换到备选引擎/, 'fallback'],
  [/已用另一引擎补充/, 'supplemented'],
  [/已按词分别搜索并合并/, 'per-term-merge'],
  [/降级成单字/, 'degraded-rebuild'],
  [/引擎未真正命中/, 'no-exact-hit'],
  [/结果偏向该查询的通用词/, 'generic-drift'],
  [/未返回结果/, 'no-results'],
]

/**
 * Read the engine identity and degradation markers out of the provider's status
 * line, then corroborate with result hosts.
 *   engine: '360' | 'bing' | 'unknown'
 *   fallback: plugin reported switching to a backup engine
 */
export function detectEngine(content, sources) {
  const text = String(content ?? '')
  const hosts = (sources ?? []).map((s) => hostOf(s?.url))
  const hostEngine = hosts.some((h) => hostMatches(h, 'bing.com'))
    ? 'bing'
    : hosts.some((h) => hostMatches(h, 'so.com'))
      ? '360'
      : null
  let engine = 'unknown'
  if (/通过\s*360\s*搜索|360\s*搜索「/.test(text)) engine = '360'
  else if (/通过\s*Bing\s*搜索|Bing\s*搜索「/i.test(text)) engine = 'bing'
  else if (hostEngine) engine = hostEngine
  const markers = ENGINE_STATUS_PATTERNS.filter(([re]) => re.test(text)).map(([, name]) => name)
  const fallback = markers.includes('fallback') || (engine === 'bing' && /360/.test(text))
  return { engine, hostEngine, fallback, markers }
}

/** The provider status line, whitespace-collapsed to its first 300 chars. */
export function statusLine(content) {
  return String(content ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)
}

// ---------------------------------------------------------------------------
// low-confidence honest signalling
// ---------------------------------------------------------------------------

/**
 * Status-line phrases that indicate the plugin signalled low confidence in its
 * own answer. The set is an explicit, extensible list (r7-quality may add
 * more phrases; keep this in sync with the plugin's honest-signal text).
 * Case-insensitive; each phrase is a literal substring.
 */
export const LOW_CONFIDENCE_PATTERNS = [
  '准确性存疑',
  '低置信',
  '可能未命中',
  '结果仅供参考',
  '未命中查询关键词',
  /忽略了\s*site/i,
]

/**
 * True when the provider status line carries at least one honest
 * low-confidence phrase. Pure function of the content string so it can be
 * unit-tested without a plugin.
 */
export function lowConfidenceSignaled(content) {
  const text = String(content ?? '').toLowerCase()
  if (!text) return false
  return LOW_CONFIDENCE_PATTERNS.some((p) =>
    typeof p === 'string' ? text.includes(p.toLowerCase()) : p.test(text),
  )
}

/** List of matched phrases/markers, in the order defined in LOW_CONFIDENCE_PATTERNS. */
export function lowConfidenceMarkers(content) {
  const text = String(content ?? '').toLowerCase()
  if (!text) return []
  return LOW_CONFIDENCE_PATTERNS.filter((p) =>
    typeof p === 'string' ? text.includes(p.toLowerCase()) : p.test(text),
  ).map((p) => (typeof p === 'string' ? p : p.source))
}

// ---------------------------------------------------------------------------
// window canary
// ---------------------------------------------------------------------------

export const CANARY_PROBES = [
  // Known-good probes from the 2026-12-20 07:5x UTC window: when even these
  // fail, the engine window is degraded and absolute on-topic rates are not
  // comparable to a normal-window run. Deliberately does NOT include queries
  // that are known-hard even in a normal window (e.g. `how to center a div`):
  // those would make every run look degraded.
  { id: 'cn-good-order', query: '高铁为什么没有安全带', expectOnTopic: true },
  { id: 'cn-disney', query: '上海迪士尼门票', expectOnTopic: true },
  { id: 'en-quantum', query: 'quantum entanglement', expectOnTopic: true },
]

/**
 * Decide the search-engine window from canary records (each record comes from
 * `scoreQuery`). Pure function: no network, no clock.
 *
 * Returns `{ window: 'normal' | 'degraded' | 'unknown', notes: string[] }`.
 * A window is `degraded` when at least one probe with `expectOnTopic: true`
 * produced 0 on-topic results among its top 5, or when the canary run had
 * errors / empty answers. Otherwise `normal`. `unknown` when no records.
 */
export function judgeCanaryWindow(canaryRecords) {
  const rows = canaryRecords ?? []
  if (!rows.length) return { window: 'unknown', notes: ['no canary records'] }
  const notes = []
  let degraded = false
  for (const r of rows) {
    if (r.error) {
      degraded = true
      notes.push(`${r.id}: canary errored (${String(r.error).slice(0, 80)})`)
      continue
    }
    if ((r.count ?? 0) === 0) {
      degraded = true
      notes.push(`${r.id}: canary returned no results`)
      continue
    }
    const spec = r.__canary ?? r
    if (spec?.expectOnTopic && (r.onTopicAt5 ?? 0) === 0) {
      degraded = true
      notes.push(`${r.id}: expected on-topic but got onTopicAt5=0`)
    }
  }
  return { window: degraded ? 'degraded' : 'normal', notes }
}

/** Run the canary probes against a loaded plugin and return records + verdict. */
export async function runCanary(plugin, { delayMs = 3000, maxResults = 8 } = {}) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const records = []
  for (let i = 0; i < CANARY_PROBES.length; i++) {
    const probe = CANARY_PROBES[i]
    const t0 = Date.now()
    let result
    try {
      const r = await plugin.handlers.search.search({ query: probe.query, maxResults })
      result = { sources: r?.sources ?? [], content: r?.content ?? '', latencyMs: Date.now() - t0 }
    } catch (error) {
      result = { sources: [], content: '', latencyMs: Date.now() - t0, error }
    }
    const spec = {
      id: `canary-${probe.id}`,
      query: probe.query,
      category: 'canary',
      language: probe.language ?? 'zh',
      topicTerms: probe.topicTerms ?? defaultCanaryTopicTerms(probe),
      goldHosts: probe.goldHosts ?? [],
      forbidHosts: [],
      __canary: { id: probe.id, expectOnTopic: probe.expectOnTopic },
    }
    const record = scoreQuery(spec, result, result.latencyMs)
    records.push(record)
    if (i < CANARY_PROBES.length - 1) await sleep(delayMs)
  }
  const verdict = judgeCanaryWindow(records)
  return { records, verdict }
}

function defaultCanaryTopicTerms(probe) {
  if (probe.id === 'cn-good-order') return ['高铁', '安全带', '动车']
  if (probe.id === 'cn-disney') return ['上海迪士尼', '门票']
  if (probe.id === 'en-quantum') return ['quantum entanglement', 'entanglement']
  return []
}

// ---------------------------------------------------------------------------
// per-query scoring (pure)
// ---------------------------------------------------------------------------

/**
 * Score one query's result list against its label spec.
 * `spec` is the fixture entry; `result` is `{ sources, content }`.
 */
export function scoreQuery(spec, result, latencyMs = 0) {
  const sources = result?.sources ?? []
  const top5 = sources.slice(0, TOP_K)
  const flags = top5.map((s) => ({
    host: hostOf(s?.url),
    onTopic: isOnTopic(s, spec),
    lowValue: isLowValueHost(s?.url),
  }))
  const content = result?.content ?? ''
  const record = {
    id: spec.id,
    query: spec.query,
    category: spec.category,
    language: spec.language,
    latencyMs: Math.round(latencyMs),
    error: result?.error ? String(result.error.message ?? result.error).slice(0, 300) : null,
    count: sources.length,
    top5: flags.map((f, i) => ({ rank: i + 1, host: f.host, title: top5[i]?.title ?? '', url: top5[i]?.url ?? '', onTopic: f.onTopic, lowValue: f.lowValue })),
    top3: flags.slice(0, GOLD_K),
    onTopicAt5: round(onTopicRatio(sources, spec, TOP_K)),
    onTopicCount5: flags.filter((f) => f.onTopic).length,
    // R4 compat field: domain-only gold hit, now computed as the stronger
    // domain-only metric (kept under this name so old reports stay readable).
    goldHitAt3: goldHostHitAt(sources, spec, GOLD_K),
    goldHostHitAt3: goldHostHitAt(sources, spec, GOLD_K),
    goldHitAt3Topic: goldHitAtTopic(sources, spec, GOLD_K),
    noiseAt5: flags.filter((f) => f.lowValue).length,
    lowConfidenceSignaled: lowConfidenceSignaled(content),
    lowConfidenceMarkers: lowConfidenceMarkers(content),
    forbidHits: forbidHits(sources, spec, GOLD_K),
    lowValueAt3: flags.slice(0, GOLD_K).filter((f) => f.lowValue).length,
    lowValueAt5: flags.filter((f) => f.lowValue).length,
    uniqueHosts: new Set(sources.map((s) => hostOf(s?.url)).filter(Boolean)).size,
    uniqueSites: new Set(sources.map((s) => siteOf(s?.url)).filter(Boolean)).size,
    duplicateCount: duplicateCount(sources),
    duplicateRate: Number(duplicateRate(sources).toFixed(4)),
    snippetCoverage: Number(snippetCoverage(sources).toFixed(4)),
    topicCoverage: Number(topicCoverage(sources, spec, TOP_K).toFixed(4)),
    freshness: freshnessRatio(sources, spec, TOP_K),
    engine: detectEngine(content, sources),
    status: statusLine(content),
  }
  record.failureScore = failureScore(record)
  return record
}

// ---------------------------------------------------------------------------
// aggregation (pure)
// ---------------------------------------------------------------------------

/** Mean of `key` over rows, ignoring null/undefined; null for an empty set. */
export function mean(rows, key) {
  const values = rows.map((r) => r[key]).filter((v) => typeof v === 'number' && Number.isFinite(v))
  if (!values.length) return null
  return values.reduce((a, b) => a + b, 0) / values.length
}

/** Median of `key` over rows (null-safe). */
export function median(rows, key) {
  const values = rows.map((r) => r[key]).filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b)
  if (!values.length) return null
  const mid = Math.floor(values.length / 2)
  return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2
}

/** Fraction as a 0–1 number rounded to 4 dp; null stays null. */
export function ratio(numerator, denominator) {
  if (!denominator) return null
  return Number((numerator / denominator).toFixed(4))
}

const round = (v, dp = 4) => (typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(dp)) : v)

/**
 * Aggregate records into the headline metric block. Every rate is a share of
 * queries (or of results) in the group, not a micro-average across categories.
 */
export function aggregate(records) {
  const rows = records ?? []
  const n = rows.length
  if (!n) return { queries: 0 }
  const errored = rows.filter((r) => r.error).length
  const withResults = rows.filter((r) => !r.error && r.count > 0).length
  const fallbacks = rows.filter((r) => r.engine?.fallback).length
  const lowConf = rows.filter((r) => r.lowConfidenceSignaled).length
  const engineCounts = { '360': 0, bing: 0, unknown: 0 }
  for (const r of rows) engineCounts[r.engine?.engine ?? 'unknown'] = (engineCounts[r.engine?.engine ?? 'unknown'] ?? 0) + 1
  const freshnessRows = rows.filter((r) => typeof r.freshness === 'number')
  const latencies = rows.filter((r) => !r.error).map((r) => r.latencyMs)
  const noiseRows = rows.filter((r) => typeof r.noiseAt5 === 'number')
  return {
    queries: n,
    errors: errored,
    queriesWithResults: withResults,
    emptyRate: ratio(n - withResults, n),
    onTopicAt5: round(mean(rows, 'onTopicAt5')),
    onTopicResultsShare: round(
      rows.reduce((s, r) => s + (r.onTopicCount5 ?? 0), 0)
        / (rows.reduce((s, r) => s + Math.min(r.count ?? 0, TOP_K), 0) || 1),
    ),
    goldHitAt3Rate: ratio(rows.filter((r) => r.goldHitAt3).length, n),
    goldHostHitAt3Rate: ratio(rows.filter((r) => r.goldHostHitAt3).length, n),
    goldHitAt3TopicRate: ratio(rows.filter((r) => r.goldHitAt3Topic).length, n),
    forbidHits: rows.reduce((s, r) => s + (r.forbidHits ?? 0), 0),
    forbidQueryRate: ratio(rows.filter((r) => r.forbidHits > 0).length, n),
    noiseAt5Total: noiseRows.reduce((s, r) => s + (r.noiseAt5 ?? 0), 0),
    noiseAt5Rate: ratio(rows.filter((r) => (r.noiseAt5 ?? 0) > 0).length, n),
    lowConfidenceSignaled: lowConf,
    lowConfidenceRate: ratio(lowConf, n),
    lowValueAt3Total: rows.reduce((s, r) => s + (r.lowValueAt3 ?? 0), 0),
    lowValueQueryRate: ratio(rows.filter((r) => r.lowValueAt3 > 0).length, n),
    uniqueHostsMean: round(mean(rows, 'uniqueHosts'), 2),
    duplicateRateMean: round(mean(rows, 'duplicateRate')),
    duplicateTotal: rows.reduce((s, r) => s + (r.duplicateCount ?? 0), 0),
    snippetCoverageMean: round(mean(rows, 'snippetCoverage')),
    topicCoverageMean: round(mean(rows, 'topicCoverage')),
    freshnessRate: freshnessRows.length ? round(mean(freshnessRows, 'freshness')) : null,
    freshnessQueries: freshnessRows.length,
    latencyMeanMs: latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null,
    latencyMedianMs: latencies.length ? Math.round(median(rows.filter((r) => !r.error), 'latencyMs')) : null,
    engineCounts,
    fallbackRate: ratio(fallbacks, n),
  }
}

/** Aggregate every record into one summary, plus one block per category. */
export function summarize(records, categoryOrder = CATEGORY_ORDER) {
  const rows = records ?? []
  const byCategory = {}
  const present = [...new Set(rows.map((r) => r.category))]
  const order = [...categoryOrder.filter((c) => present.includes(c)), ...present.filter((c) => !categoryOrder.includes(c))]
  for (const category of order) byCategory[category] = aggregate(rows.filter((r) => r.category === category))
  return { overall: aggregate(rows), byCategory, worst: worstQueries(rows) }
}

/** The `n` worst queries by composite failure score (ties: higher latency first). */
export function worstQueries(records, n = 10) {
  return [...(records ?? [])]
    .sort((a, b) => (b.failureScore - a.failureScore) || ((b.latencyMs ?? 0) - (a.latencyMs ?? 0)))
    .slice(0, n)
    .map((r) => ({
      id: r.id,
      query: r.query,
      category: r.category,
      failureScore: r.failureScore,
      onTopicAt5: r.onTopicAt5,
      goldHitAt3: r.goldHitAt3,
      count: r.count,
      engine: r.engine?.engine ?? 'unknown',
      fallback: Boolean(r.engine?.fallback),
      error: r.error,
      top3: (r.top3 ?? []).map((t) => `${t.host}${t.onTopic ? '' : '✗'}`),
    }))
}

// ---------------------------------------------------------------------------
// console report
// ---------------------------------------------------------------------------

const pct = (v) => (v === null || v === undefined ? '  -  ' : `${(v * 100).toFixed(1)}%`)

/** Render the per-category table plus the worst queries as plain text. */
export function formatReport(summary) {
  const lines = []
  const header = ['category', 'n', 'on-topic@5', 'goldHit@3', 'forbid', 'low@3', 'uniqHost', 'dup%', 'snip%', 'topic%', 'median ms', 'errors', 'fallback']
  const rows = [header, header.map((h) => '-'.repeat(h.length))]
  const block = (name, agg) => rows.push([
    name,
    String(agg.queries),
    pct(agg.onTopicAt5),
    pct(agg.goldHitAt3Rate),
    String(agg.forbidHits),
    String(agg.lowValueAt3Total),
    agg.uniqueHostsMean?.toFixed(1) ?? '-',
    pct(agg.duplicateRateMean),
    pct(agg.snippetCoverageMean),
    pct(agg.topicCoverageMean),
    String(agg.latencyMedianMs ?? '-'),
    String(agg.errors),
    pct(agg.fallbackRate),
  ])
  for (const [category, agg] of Object.entries(summary.byCategory)) block(category, agg)
  block('TOTAL', summary.overall)
  const widths = header.map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)))
  for (const row of rows) lines.push(row.map((c, i) => String(c).padEnd(widths[i])).join('  ').trimEnd())
  if (summary.worst?.length) {
    lines.push('', 'worst queries (failureScore desc):')
    for (const w of summary.worst) {
      lines.push(`  ${w.failureScore.toFixed(3)}  ${w.id.padEnd(28)} on-topic@5=${pct(w.onTopicAt5)} gold@3=${w.goldHitAt3 ? 'Y' : 'n'} n=${w.count} ${w.engine}${w.fallback ? ' (fallback)' : ''}${w.error ? ` ERROR ${w.error}` : ''}`)
      lines.push(`        top3: ${w.top3.join(', ')}`)
    }
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// live runner
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Import a plugin module with a fresh cache DB and register its providers. */
export async function loadPlugin(modulePath, { timeoutMs = 15_000, maxResults = 8 } = {}) {
  const db = join(mkdtempSync(join(tmpdir(), 'r4-eval-')), 'pages.db')
  process.env.WEB_SEARCH_CACHE_DB = db
  const url = pathToFileURL(modulePath).href + `?r4eval=${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const mod = await import(url)
  if (typeof mod.apply !== 'function') throw new Error(`module did not export apply: ${modulePath}`)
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
  mod.apply(ctx, { timeoutMs, maxResults, lightpandaAutoStart: false, browserEngine: 'lightpanda' })
  if (!handlers.search) throw new Error('module did not register a search provider')
  return { mod, handlers, cacheDb: db }
}

function parseArgs(argv) {
  const arg = (name, fallback) => {
    const i = argv.indexOf(name)
    return i === -1 ? fallback : argv[i + 1]
  }
  const all = (name) => argv.flatMap((a, i) => (a === name && argv[i + 1] ? [argv[i + 1]] : []))
  const categories = all('--category').flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean)
  return {
    module: resolve(arg('--module', resolve(new URL('../index.js', import.meta.url).pathname))),
    out: resolve(arg('--out', resolve(new URL('../docs/r4-eval-latest.json', import.meta.url).pathname))),
    delay: Math.max(MIN_DELAY_MS, Number(arg('--delay', DEFAULT_DELAY_MS)) || DEFAULT_DELAY_MS),
    limit: argv.includes('--limit') ? Math.max(1, Number(arg('--limit', 1)) || 1) : null,
    categories,
    maxResults: Math.max(1, Number(arg('--maxResults', 8)) || 8),
    selfTest: argv.includes('--self-test'),
    fixturePath: arg('--fixture', undefined),
  }
}

export async function loadFixture(fixturePath) {
  if (!fixturePath) return { queries: QUALITY_QUERIES_R4, categoryOrder: CATEGORY_ORDER, path: DEFAULT_FIXTURE_PATH.href }
  const url = pathToFileURL(fixturePath).href
  const mod = await import(url)
  const queries = mod.QUALITY_QUERIES ?? mod.QUALITY_QUERIES_R4 ?? mod.QUALITY_QUERIES_R6
  if (!queries) throw new Error(`fixture ${fixturePath} did not export QUALITY_QUERIES[_R4|_R6]`)
  // Fixtures may add filler terms (e.g. FILLER_TERMS_R7); register them so
  // effectiveTopicTerms()/isOnTopic() apply the same rules as the fixture.
  const fillerTerms = mod.FILLER_TERMS ?? mod.FILLER_TERMS_R7 ?? []
  for (const term of fillerTerms) {
    const value = String(term ?? '').trim().toLowerCase()
    if (value) FILLER_TERM_SET.add(value)
  }
  return {
    queries,
    categoryOrder: mod.CATEGORY_ORDER ?? mod.CATEGORY_ORDER_R7 ?? mod.CATEGORY_ORDER_R6 ?? CATEGORY_ORDER,
    labels: mod.CATEGORY_LABELS ?? {},
    fillerTerms,
    path: fixturePath,
  }
}

function gitCommit(dir) {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
  } catch {
    return null
  }
}

function selfTest() {
  const spec = { goldHosts: ['zhihu.com'], forbidHosts: ['tianqi.com'], topicTerms: ['决策树'] }
  const checks = [
    ['on-topic keyword', isOnTopic({ url: 'https://a.com/x', title: '一文看懂决策树' }, spec)],
    ['gold host alone is NOT on-topic', !isOnTopic({ url: 'https://zhuanlan.zhihu.com/p/1', title: 'x' }, spec)],
    ['gold host + topic term is on-topic', isOnTopic({ url: 'https://zhuanlan.zhihu.com/p/1', title: '决策树 入门' }, spec)],
    ['off-topic', !isOnTopic({ url: 'https://news.com/a', title: '天气预报' }, spec)],
    ['filler-only terms do not carry the match', !isOnTopic({ url: 'https://a.com/x', title: '教程 推荐' }, { topicTerms: ['教程', '推荐'] })],
    ['minTopicMatches 2 rejects one-anchor page', !isOnTopic({ url: 'https://a.com/x', title: 'Redis 缓存详解' }, { topicTerms: ['Redis', 'Memcached'], minTopicMatches: 2 })],
    ['minTopicMatches 2 accepts both-anchor page', isOnTopic({ url: 'https://a.com/x', title: 'Redis 和 Memcached 的区别' }, { topicTerms: ['Redis', 'Memcached'], minTopicMatches: 2 })],
    ['minTopicMatches default remains 1', isOnTopic({ url: 'https://a.com/x', title: 'Redis 缓存详解' }, { topicTerms: ['Redis', 'Memcached'] })],
    ['gold domain hit', goldHostHitAt([{ url: 'https://zhuanlan.zhihu.com/p/1' }], spec)],
    ['gold + topic hit', goldHitAtTopic([{ url: 'https://zhuanlan.zhihu.com/p/1', title: '决策树' }], spec)],
    ['gold+topic miss when term absent', !goldHitAtTopic([{ url: 'https://zhuanlan.zhihu.com/p/1', title: 'x' }], spec)],
    ['forbid', forbidHits([{ url: 'https://tianqi.com/bj' }], spec) === 1],
    ['dup rate', duplicateRate([{ url: 'https://a.com/1', title: 'A' }, { url: 'https://www.a.com/1/', title: 'A' }, { url: 'https://b.com/2', title: 'B' }]) === 1 / 3],
    ['snippet coverage', snippetCoverage([{ title: 'T', snippet: 's' }, { title: 'T', snippet: 'T' }]) === 0.5],
    ['failure ranks bad above good', failureScore({ count: 8, onTopicAt5: 0, duplicateRate: 0, top3: [{ onTopic: false, lowValue: true }] }) > failureScore({ count: 8, onTopicAt5: 1, duplicateRate: 0, top3: [{ onTopic: true, lowValue: false }] })],
    ['low confidence phrases', lowConfidenceSignaled('引擎未真正命中该查询的具体词，结果偏向该查询的通用词，准确性存疑。')],
    ['low confidence empty', !lowConfidenceSignaled('本地搜索（HTTP）通过 Bing 搜索「决策树」')],
    ['canary judge empty', judgeCanaryWindow([]).window === 'unknown'],
    ['canary judge degraded', judgeCanaryWindow([{ id: 'canary-x', onTopicAt5: 0, count: 3, __canary: { expectOnTopic: true } }]).window === 'degraded'],
    ['fixture >= 40', QUALITY_QUERIES_R4.length >= 40],
  ]
  for (const [name, ok] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
  return checks.every(([, ok]) => ok)
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.selfTest) process.exit(selfTest() ? 0 : 1)

  const fixture = await loadFixture(opts.fixturePath)
  const selected = fixture.queries.filter((q) => !opts.categories.length || opts.categories.includes(q.category))
  if (!selected.length) {
    console.error(`no queries matched categories: ${opts.categories.join(',')}`)
    process.exit(2)
  }
  const queries = opts.limit ? selected.slice(0, opts.limit) : selected
  const fixtureHash = createHash('sha256').update(JSON.stringify(selected)).digest('hex').slice(0, 12)

  const startedAt = new Date()
  console.log(`r4 quality eval: ${queries.length} queries, module=${opts.module}, delay=${opts.delay}ms`)
  let plugin
  try {
    plugin = await loadPlugin(opts.module, { maxResults: opts.maxResults })
  } catch (error) {
    console.error(`failed to load module: ${error.message}`)
    process.exit(2)
  }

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
    if (result.error && !process.env.R4_EVAL_NO_RETRY) {
      // One documented cool-down retry; the retry itself is recorded, not hidden.
      const at = new Date().toISOString()
      console.log(`  ! ${spec.id} failed (${result.error.message?.slice(0, 120)}); retrying in ${RATE_LIMIT_RETRY_MS / 1000}s`)
      await sleep(RATE_LIMIT_RETRY_MS)
      result = await runOne(spec)
      retries.push({ id: spec.id, at, error: String(result.error?.message ?? '').slice(0, 200) || null, recovered: !result.error })
    }
    const record = scoreQuery(spec, result, result.latencyMs)
    records.push(record)
    console.log(
      `${String(index + 1).padStart(2)}/${queries.length} ${spec.id.padEnd(28)} ${record.engine.engine.padEnd(5)}`
      + ` ${record.engine.fallback ? 'fallback' : '        '} n=${record.count} on-topic@5=${(record.onTopicAt5 * 100).toFixed(0).padStart(3)}%`
      + ` gold@3=${record.goldHitAt3 ? 'Y' : 'n'} ${record.latencyMs}ms${record.error ? ` ERROR ${record.error}` : ''}`,
    )
    if (index < queries.length - 1) await sleep(opts.delay)
  }

  const finishedAt = new Date()
  const summary = summarize(records, fixture.categoryOrder)
  const report = {
    tool: 'quality-eval-r4',
    schemaVersion: 2,
    timestamp: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationSec: Math.round((finishedAt - startedAt) / 1000),
    module: opts.module,
    gitCommit: gitCommit(dirname(new URL(import.meta.url).pathname)),
    node: process.version,
    options: { delayMs: opts.delay, limit: opts.limit, categories: opts.categories, maxResults: opts.maxResults, fixturePath: fixture.path },
    fixture: { path: fixture.path, queries: selected.length, hash: fixtureHash },
    environment: {
      cacheDb: plugin.cacheDb,
      notes: [
        'Cold cache: fresh WEB_SEARCH_CACHE_DB per run.',
        'Engine identity is read from the provider status line and corroborated by result hosts.',
        'A rate-limited 360 window makes the plugin answer through Bing; that is recorded as fallback.',
        'schemaVersion 2: R7 scoring semantics — on-topic requires topic-term evidence (gold domain alone no longer counts); goldHitAt3 kept as domain-only metric, goldHitAt3Topic is the domain+topic metric.',
      ],
    },
    summary: { overall: summary.overall, byCategory: summary.byCategory },
    worst: summary.worst,
    retries,
    queries: records,
  }

  mkdirSync(dirname(opts.out), { recursive: true })
  writeFileSync(opts.out, `${JSON.stringify(report, null, 2)}\n`)
  console.log('')
  console.log(formatReport(summary))
  console.log('')
  console.log(`overall: on-topic@5=${pct(summary.overall.onTopicAt5)} goldHit@3=${pct(summary.overall.goldHitAt3Rate)} `
    + `fallback=${pct(summary.overall.fallbackRate)} errors=${summary.overall.errors} median=${summary.overall.latencyMedianMs}ms`)
  console.log(`wrote ${opts.out}`)
  if (retries.length) console.log(`retries: ${retries.length} (${retries.map((r) => r.id).join(', ')})`)

  const anyError = summary.overall.errors > 0
  const noResults = summary.overall.queriesWithResults === 0
  process.exit(anyError || noResults ? 1 : 0)
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error?.stack ?? String(error))
    process.exit(2)
  })
}
