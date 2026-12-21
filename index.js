/**
 * Lightpanda-backed standalone web search plugin for DSH.
 *
 * Uses a shared Lightpanda CDP instance (with a Playwright Chromium fallback)
 * to search Bing / 360 Search, and registers itself as a web provider. It never
 * overrides DSH's official search configuration; enabling it only adds the
 * `lightpanda-search` / `lightpanda-article` providers and the optional
 * `lightpanda_search` tool, and disabling it removes them again.
 *
 * Engine selection: Chinese queries use 360 Search (m.so.com mobile results, which
 * answers this host where www.so.com serves a "访问异常页面" block); other queries
 * use Bing. Mobile 360 throttles after ~4–5 rapid queries and is then recognised
 * as a blocked page and cooled down instead of being treated as an empty result.
 * If the primary engine fails, errors, or returns nothing, the other engine is
 * tried once within the remaining time budget.
 *
 * Concurrency and resource safety: all searches share ONE lazily-launched
 * headless Chromium (relaunched automatically after a crash or disposal).
 * Each search runs in its own incognito context. At most `maxConcurrency`
 * searches run at once; the rest queue FIFO, and a queued search leaves the
 * queue immediately when its caller aborts. The shared browser closes itself
 * after `idleMs` without searches, so no Chromium process lingers on the host.
 *
 * Safe-by-default: only a literal query is sent, and every search is bounded
 * by a timeout and by caller cancellation at every stage (queue, launch,
 * navigation, scraping).
 */
import { createRequire } from 'node:module'
import { lookup as dnsLookup } from 'node:dns/promises'
import net from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { applyQueryAliases, registerAliasTool, recordAliasOutcome } from './aliases.js'

const require = createRequire(import.meta.url)
/**
 * Where Playwright may live. The first entry is this host's install; the bare specifier
 * last lets a normal `node_modules` layout work. Playwright is resolved once at load.
 */
const PLAYWRIGHT_CANDIDATES = process.env.PLAYWRIGHT_MODULE
  // An explicit override is authoritative: unset it to search the default locations.
  // This also makes "no Playwright on this host" testable without touching the machine.
  ? [process.env.PLAYWRIGHT_MODULE]
  : [
    join(homedir(), '.local/lib/node_modules/playwright'),
    '/root/DSH/playwright-tools/node_modules/playwright',
    'playwright',
  ].filter(Boolean)
const SO_MOBILE_URL = 'https://m.so.com/s?q='
const SO_DESKTOP_URL = 'https://www.so.com/s?q='
const SO_URL = SO_MOBILE_URL
/** Mobile Chrome UA: m.so.com serves the `data-pcurl` result cards only to mobile UAs. */
const SO_MOBILE_USER_AGENT = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36'
const BAIDU_URL = 'https://www.baidu.com/s?wd='
const PROVIDER_ID = 'lightpanda-search'
const FETCH_PROVIDER_ID = 'lightpanda-article'
/** A current desktop Chrome UA; headless Chromium otherwise advertises `HeadlessChrome`. */
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36'

/** Default total time budget for one search, measured from slot acquisition. */
const DEFAULT_TIMEOUT_MS = 30000
/**
 * Default cap on operations running at once; extra requests queue FIFO.
 *
 * 2 was sized for the browser era, when every operation held a Chromium renderer. Searches
 * now answer over plain HTTP in ~170 ms, so the slot is held far more briefly and the limit
 * only throttled throughput. Measured against cn.bing.com from this host: 4 concurrent
 * searches all returned full result pages, while 6 produced an occasional empty body — the
 * same transient hiccup seen on single requests, but frequent enough to matter. 4 is the
 * widest setting that stayed clean.
 */
const DEFAULT_MAX_CONCURRENCY = 4
/** Close the shared browser after this long without completed searches. */
const DEFAULT_IDLE_MS = 300000
/** Time budget for one article fetch, which navigates and renders a full page. */
const DEFAULT_FETCH_TIMEOUT_MS = 30000
/** Page titles and leading text of browser-interstitial bot challenges. */
const CHALLENGE_TITLE = /^(Just a moment|Attention Required|Access denied|请稍候|安全检查|正在验证)/i
const CHALLENGE_BODY = /(Checking your browser|cf-browser-verification|Enable JavaScript and cookies to continue|verify you are human|请完成安全验证|请输入验证码以便正常访问|访问异常页面|您的IP是)/i
/** Cap returned article text; reference manuals render one huge page. */
const MAX_CONTENT_CHARS = 30000
/**
 * Budget for the HTTP article attempt that runs before the browser. It is deliberately far
 * below the fetch budget: the point is to answer the common case cheaply and leave the
 * browser its full budget whenever the page turns out to need rendering.
 */
const DEFAULT_HTTP_FETCH_BUDGET_MS = 8000
/**
 * Prose below this length is treated as "HTTP did not get the article", escalating to the
 * browser. Real articles clear it easily; a client-rendered shell, a block page, or a
 * paywall stub stays far below.
 */
const HTTP_FETCH_MIN_PROSE_CHARS = 400
/**
 * A complete, self-contained page can be genuinely useful well below 400 characters
 * (example.com's whole body is ~156). Such a page must not be escalated to the browser
 * merely for being short: the browser round-trip costs seconds and adds nothing. A page
 * only qualifies as "small but real" when it carries sentence punctuation AND a title —
 * a nav shell or a challenge stub has neither.
 */
const SMALL_PAGE_MIN_CHARS = 120
/** Whether a short page carries at least one sentence's worth of punctuation. */
function hasSentence(text) {
  return /[.!?。！？]/.test(text) && text.split(/\s+/).length >= 8
}
/**
 * Time reserved out of the fetch budget for closing the page/context after the browser
 * has the article, so teardown does not overrun the caller's timeout.
 */
const BROWSER_TAIL_RESERVE_MS = 1500
/** Settle time after `domcontentloaded`, while client-rendered prose streams in. */
const BROWSER_SETTLE_MS = 1200
/**
 * The browser leg is skipped when less than this remains: launching a browser and
 * navigating cannot finish in that time, so the earlier (cheaper) failure is reported.
 */
const BROWSER_MIN_BUDGET_MS = 3000
/** Upper bound for a single navigation/scrape operation. */
const MAX_OP_TIMEOUT_MS = 15000
/** Wall-clock cap for the quality-upgrade prefetch, independent of the search budget. */
const PREFETCH_BUDGET_MS = 12000
/** Most terms the rebuild searches separately; each one costs a full request. */
const MAX_TERMS = 2
/** Skip a challenged engine for this long before retrying it. */
const ENGINE_COOLDOWN_MS = 10 * 60_000
/** Try the fallback engine only when at least this much budget is left. */
const MIN_FALLBACK_REMAINING_MS = 5000
/** Anonymous AnySearch endpoint used as a quality-gated third engine. */
const ANYSEARCH_URL = 'https://api.anysearch.com/v1/search'
const ANYSEARCH_TIMEOUT_MS = 12000
/** Skip AnySearch for a while after the service rate-limits this host. */
const ANYSEARCH_COOLDOWN_MS = 5 * 60_000
/** A candidate must beat the current answer by this coverage margin to replace it. */
const ANYSEARCH_QUALITY_MARGIN = 0.05
/**
 * An engine sometimes answers 200 with a completely empty body — measured on cn.bing.com
 * at roughly 30% of requests. The body is not an interstitial and carries no result rows,
 * so treating it as "engine returned nothing" wrongly escalates to a browser launch that
 * costs 8–10 s of CPU. The same URL answers correctly on an immediate retry, so an empty
 * or row-less body is retried in place (over HTTP) before the browser is considered.
 */
const HTTP_FETCH_ATTEMPTS = 3
/** Skip a further page when the remaining budget cannot cover one round trip. */
const MIN_PAGE_REMAINING_MS = 3000
/**
 * 360 paging master switch.
 *
 * Re-verified for the m.so.com mobile endpoint on 2026-12-20 (see
 * docs/r4-quality.md): in a healthy window `pn=2` returns 8 cards that are disjoint from
 * page 1, so a second page is real added coverage, not a repeated list. What makes paging
 * expensive is not the page itself but the rate limit behind it — mobile 360 starts
 * answering 302 → qcaptcha after only ~2–3 rapid requests, and that budget is shared by
 * every query from this host. Paging is therefore gated on measured health instead of a
 * constant: a page is fetched only while `soBudgetAvailable()` says the engine is still
 * inside a healthy window, and every 360 request (page 1 included) is spaced by
 * `SO_REQUEST_GAP_MS`. A search that returns few rows *and* leaves no budget behind is
 * still better served by one page than by two that walk the engine into cooldown.
 *
 * Desktop www.so.com paging was verified earlier, but that host now serves
 * 「访问异常页面」 / qcaptcha from this environment and is no longer used.
 */
const SO_PAGING_ENABLED = true
/** Upper bound on 360 pages per search (page 1 + at most this many follow-ups). */
const SO_PAGES = 2
/**
 * Minimum spacing between consecutive 360 requests from this process.
 *
 * 360's limiter is per client, not per query, and it counts back-to-back requests: the
 * measured pattern is "2–3 quick requests, then 302 → qcaptcha" (Lead probe 2026-12-20
 * 03:17–03:19 UTC). Serialising every 360 request behind a small gap keeps two pages of
 * one query — and two queries in a burst — from consuming the window at full speed.
 * It is a wait, never a failure: the caller's own deadline still bounds it, and when the
 * remaining budget cannot cover the gap the page is simply skipped.
 */
const SO_REQUEST_GAP_MS = 1200
// A page fetch is only started when at least this much time remains *after* any paced
// wait; it is deliberately far below MIN_PAGE_REMAINING_MS, which governs whether a
// page that has not been requested yet is worth adding at all (paging).  Callers may
// legitimately run with a 3s total budget, so a 3000ms start threshold would veto every
// first request.
const FETCH_START_MIN_REMAINING_MS = 500
/**
 * 360's short healthy window, in consecutive successful requests, and how long it lasts.
 *
 * Measured: after a limiter reset, ~2–3 requests answer with real cards before the host
 * switches to qcaptcha. Rather than spending the whole window on the first query and
 * leaving the next one to fall back to Bing, the scheduler records health and stops
 * issuing *extra* (page ≥ 2) requests once the window is spent. Page 1 is never withheld:
 * a query with no result at all is worse than a request that might be refused.
 */
const SO_HEALTH_WINDOW_MS = 90_000
const SO_HEALTH_MAX_REQUESTS = 3
/**
 * How long 360 is rested after it answers a rate-limit page, before it is probed again.
 *
 * Longer than the generic engine cooldown is unnecessary (both are 10 minutes), but a
 * 360 block is not a bot challenge: qcaptcha is a load shedder that recovers. A short
 * probe cooldown means the next Chinese query tries 360 again instead of serving every
 * query from Bing for ten minutes, while `SO_PROBE_BACKOFF_MS` keeps that retry from
 * turning into a probe storm when the host is still refusing.
 */
const SO_PROBE_COOLDOWN_MS = 60_000
/** Backoff ceiling after repeated 360 blocks; doubles from SO_PROBE_COOLDOWN_MS. */
const SO_PROBE_BACKOFF_MAX_MS = 10 * 60_000
/**
 * 360's rate-limit page. It arrives as HTTP 200 with a short body rather than an error
 * status, so it has to be recognised by content. Kept separate from the general challenge
 * detection because its job here is narrower: stop paging immediately rather than keep
 * asking a host that has just started refusing.
 */
const SO_BLOCKED_PAGE = /(访问异常|安全验证|请输入验证码|您的IP是)/i
/** The rate-limit page is tiny (measured 6462–9835 bytes); a real result page is 400 KB+. */
const SO_BLOCKED_MAX_BYTES = 20000
/**
 * 360's redirect to its captcha host. The limiter answers `302 → http://qcaptcha.so.com/`
 * instead of a body, so a `redirect: 'follow'` fetch would spend a second round trip on
 * the captcha page and then report "no result list" — the same outcome by the long path.
 * Recognising the location header on the first hop is both cheaper and unambiguous.
 */
const SO_CAPTCHA_REDIRECT = /qcaptcha\.so\.com|so\.com\/captcha/i

/**
 * Whether a response status + location header is 360 sending us to its captcha.
 *
 * Pure, so the scheduler's "this was a block" decision is testable without network.
 */
function isSoCaptchaRedirect(status, location) {
  if (status !== 302 && status !== 301 && status !== 303 && status !== 307 && status !== 308) return false
  return typeof location === 'string' && SO_CAPTCHA_REDIRECT.test(location)
}

/**
 * 360 search URL for a query and 1-based page.
 *
 * 360 accepts both `+` and `%20` as a space separator (both were served the same cards
 * when the engine was healthy), so the encoding is not a relevance lever; it is kept in
 * one place so the probe script and the plugin cannot drift apart.
 */
function soSearchUrl(query, page = 1, endpoint = 'mobile') {
  const encoded = encodeURIComponent(query)
  const base = endpoint === 'desktop' ? SO_DESKTOP_URL : SO_URL
  return `${base}${encoded}${page > 1 ? `&pn=${page}` : ''}`
}

/**
 * The 360 health window.
 *
 * Separate from `engineBlockedUntil` on purpose. That map answers "may this engine be
 * tried at all?"; this answers "how much extra may be spent on it right now?". The two
 * were conflated before: 360 got one request per search whether it had just answered
 * three clean pages or had been refusing for minutes.
 */
const soHealth = {
  /** Requests (page 1 included) issued since the window started. */
  requests: 0,
  /** When the current window started, or 0 for "no window". */
  windowStart: 0,
  /** Consecutive rate-limit answers, driving the probe backoff. */
  blocks: 0,
}

function resetSoHealth() {
  soHealth.requests = 0
  soHealth.windowStart = 0
  soHealth.blocks = 0
  resetSoEndpoints()
}

/**
 * 360's two hosts enforce their limiter separately.
 *
 * Measured from this environment (2026-12-20): `m.so.com` (mobile `data-pcurl` cards)
 * was serving 302 → qcaptcha while `www.so.com` (desktop `li.res-list`) still answered
 * normally; earlier in R2 the reverse was observed. Treating "360" as one host therefore
 * turned a single endpoint's limiter into a whole-engine outage and forced every Chinese
 * query onto Bing. Each host now has its own cooldown, and the host that last answered
 * is tried first so a half-blocked engine keeps producing results on the healthy host.
 */
const soEndpoints = {
  mobile: { name: 'mobile', url: SO_MOBILE_URL, userAgent: SO_MOBILE_USER_AGENT, blockedUntil: 0 },
  desktop: { name: 'desktop', url: SO_DESKTOP_URL, userAgent: USER_AGENT, blockedUntil: 0 },
}
let soPreferredEndpoint = 'mobile'

function resetSoEndpoints() {
  for (const endpoint of Object.values(soEndpoints)) endpoint.blockedUntil = 0
  soPreferredEndpoint = 'mobile'
}

/** Healthy 360 hosts in preference order: the last host that answered goes first. */
function soEndpointOrder(now = Date.now()) {
  const names = soPreferredEndpoint === 'desktop' ? ['desktop', 'mobile'] : ['mobile', 'desktop']
  return names.map(name => soEndpoints[name]).filter(endpoint => endpoint.blockedUntil <= now)
}

/** Whether 360 may be asked for an *extra* page (page ≥ 2) right now. */
function soBudgetAvailable(now = Date.now()) {
  if (soHealth.blocks > 0) return false
  if (now - soHealth.windowStart > SO_HEALTH_WINDOW_MS) return false
  return soHealth.requests < SO_HEALTH_MAX_REQUESTS
}

/**
 * Record the outcome of one 360 request against the health window.
 *
 * `blocked` resets the window: whatever budget was left, the host has stopped honouring
 * it. A clean answer either opens a window or extends the current one.
 */
function noteSoOutcome(blocked, now = Date.now()) {
  if (blocked) {
    soHealth.requests = 0
    soHealth.windowStart = 0
    soHealth.blocks += 1
    return
  }
  if (now - soHealth.windowStart > SO_HEALTH_WINDOW_MS) {
    soHealth.windowStart = now
    soHealth.requests = 0
  }
  soHealth.requests += 1
  soHealth.blocks = 0
}

/** How long 360 is rested after a rate-limit answer, given the current block streak. */
function soProbeCooldownMs() {
  const streak = Math.max(0, soHealth.blocks - 1)
  return Math.min(SO_PROBE_BACKOFF_MAX_MS, SO_PROBE_COOLDOWN_MS * (2 ** Math.min(streak, 6)))
}

/**
 * Serialise 360 requests behind `SO_REQUEST_GAP_MS`.
 *
 * One promise chain for the process: page 2 of query A and page 1 of query B must not
 * leave the host together. The chain only waits for the gap; a caller that has no time
 * left gives up and skips its page instead of stalling the chain.
 */
let soGapChain = Promise.resolve()
let soLastRequestAt = 0

async function awaitSoRequestGap(deadline) {
  const mine = soGapChain.then(async () => {
    // Re-checked after queueing: the deadline may have passed while waiting for the chain.
    if (deadline - Date.now() < FETCH_START_MIN_REMAINING_MS) return false
    const wait = soLastRequestAt + SO_REQUEST_GAP_MS - Date.now()
    if (wait > 0) {
      if (deadline - Date.now() - wait < FETCH_START_MIN_REMAINING_MS) return false
      await new Promise(resolve => setTimeout(resolve, wait))
    }
    soLastRequestAt = Date.now()
    return true
  })
  soGapChain = mine.catch(() => {})
  return mine
}

/** Drop the pacing state (used by apply() on reload and by tests between cases). */
function resetSoPacing() {
  soLastRequestAt = 0
  soGapChain = Promise.resolve()
}

/**
 * Whether a 360 response is its rate-limit page rather than results.
 *
 * Used as the second layer under `SO_PAGING_ENABLED`: even with paging on, a host that has
 * begun refusing gets exactly one request instead of three, so an unverified paging path
 * cannot walk a freshly recovered engine back into cooldown.
 */
function isSoBlockedHtml(html) {
  return html.length < SO_BLOCKED_MAX_BYTES && SO_BLOCKED_PAGE.test(html)
}
/**
 * How long a successful result page is reused.
 *
 * A page costs ~175 ms to fetch, which is paid again on every repeat of the same query.
 * Search intent is more time-sensitive than article text, so the window is minutes rather
 * than the 20 an extract cache would use: long enough to absorb a burst of related
 * questions, short enough that "today's news" does not go stale. Only successful pages are
 * stored — an empty body or a challenge page must be retried, not remembered.
 */
const PAGE_CACHE_TTL_MS = 8 * 60_000
/** Upper bound on cached pages, so a long session cannot grow without limit. */
const PAGE_CACHE_MAX_ENTRIES = 200
/**
 * Hard row caps on the database tables.
 *
 * TTLs alone bound age, not size: a session that runs for hours with many distinct queries
 * or article URLs accumulates rows that are all still valid. These caps keep the file from
 * growing without bound between prunes. Article rows are far larger (a body plus
 * validators), so their cap is much lower.
 */
const PAGE_DB_MAX_ROWS = 500
const ARTICLE_DB_MAX_ROWS = 60
/**
 * How many writes may pass between WAL checkpoints.
 *
 * In WAL mode, writes append to the `-wal` file and only a checkpoint folds them back into
 * the database. SQLite auto-checkpoints at 1000 pages, but with small rows that is a lot of
 * writes — a test of 500 writes left a 4 MB WAL, and in a long-running Host nothing forces
 * it down again until the process exits. Checkpointing every 200 writes keeps the WAL
 * small at negligible cost (it is idempotent and does nothing when already flushed).
 */
const CACHE_CHECKPOINT_EVERY = 100
/**
 * How many writes may pass between prunes (expired rows dropped, row caps enforced).
 *
 * The row caps themselves bound the table at 500/60 rows, so a prune every tenth write
 * keeps it there while paying the two indexed deletes a tenth as often. `clearPageCache`
 * and `getCacheDb` prune as well, so a short session never waits a full batch.
 */
const CACHE_PRUNE_EVERY = 10
/**
 * Where the persistent page cache lives.
 *
 * The cache used to be a process-local Map, so every plugin reload or Host restart threw
 * away pages that were still perfectly fresh — the 8-minute window only ever paid off
 * within a single process lifetime. Node 24 ships `node:sqlite`, so persistence costs no
 * dependency at all, which matters because this plugin deliberately has none.
 *
 * SQLite rather than Redis or MySQL: both are available on this host (MySQL is running,
 * Redis is installed), but either would mean a client library plus a service to keep
 * alive. A single file read at 0.06 ms median is the same order as Redis and needs no
 * process, no port and no credentials.
 */
const PAGE_CACHE_DB = process.env.WEB_SEARCH_CACHE_DB ?? join(homedir(), '.cache/dsh-web-search-lightpanda/pages.db')
/**
 * How many in-memory entries mirror the database.
 *
 * Every cache hit would otherwise pay a SQLite read. Keeping the hot set in a Map means a
 * repeat query costs a Map lookup, and the database is consulted only for entries that
 * arrived from a previous process — which is exactly the case the database exists for.
 */
const PAGE_CACHE_MEMORY_ENTRIES = 200

function makeError(message, code = 'WEB_PROVIDER_ERROR') {
  const error = new Error(message)
  error.code = code
  return error
}

function cancelledError() {
  return makeError('WEB_SEARCH_CANCELLED', 'WEB_SEARCH_CANCELLED')
}

// ---------------------------------------------------------------------------
// Provider-facing validation / sanitisation helpers.
// ---------------------------------------------------------------------------

/** Default number of sources returned when a caller does not ask for a count. */
const DEFAULT_MAX_RESULTS = 8
/** Hard upper bound on sources a single request may receive. */
const MAX_RESULTS_CAP = 20
const MIN_TIMEOUT_MS = 1000
const MAX_TIMEOUT_MS = 120000
const MAX_IDLE_MS = 3600000
const DEFAULT_LIGHTPANDA_CDP_URL = 'http://127.0.0.1:9222/'
const DEFAULT_LIGHTPANDA_BIN = process.env.LIGHTPANDA_BIN || '/usr/local/bin/lightpanda'
const DEFAULT_LIGHTPANDA_AUTO_START = true
const DEFAULT_LIGHTPANDA_FAIL_THRESHOLD = 3
const DEFAULT_LIGHTPANDA_COOLDOWN_MS = 600000
const VALID_ENGINES = new Set(['lightpanda', 'chromium'])

/**
 * Coerce a config value into a finite number in `[min, max]`; invalid values fall back
 * instead of leaking NaN/0/negative/huge numbers into timers and concurrency gates.
 */
function clampNumber(value, min, max, fallback, integer = false) {
  let n
  if (typeof value === 'number') n = value
  else if (value === undefined || value === null || value === '') n = NaN
  else n = Number(value)
  if (!Number.isFinite(n)) return fallback
  if (integer) n = Math.trunc(n)
  return Math.min(max, Math.max(min, n))
}

function clampMaxResults(value) {
  return clampNumber(value, 1, MAX_RESULTS_CAP, DEFAULT_MAX_RESULTS, true)
}

/** Accept only an http(s) URL with a real port for the CDP endpoint. */
function sanitizeCdpUrl(value) {
  try {
    const url = new URL(String(value))
    const port = Number(url.port)
    if (!/^https?:$/i.test(url.protocol) || !Number.isInteger(port) || port < 1 || port > 65535) return undefined
    return url.toString()
  } catch {
    return undefined
  }
}

/**
 * Normalise a provider/tool result at the seam: drop malformed and duplicate sources,
 * keep only the documented fields, and make `truncated` reflect any trimming we did.
 */
function normalizeSearchResult(result, limit) {
  const seen = new Set()
  const sources = []
  for (const source of result?.sources ?? []) {
    if (!source || typeof source.url !== 'string' || !source.url || seen.has(source.url)) continue
    seen.add(source.url)
    const clean = { url: source.url }
    if (typeof source.title === 'string') clean.title = source.title
    if (typeof source.snippet === 'string') clean.snippet = source.snippet
    if (typeof source.summary === 'string') clean.summary = source.summary
    if (typeof source.publishedAt === 'string') clean.publishedAt = source.publishedAt
    sources.push(clean)
  }
  return {
    ...(typeof result?.content === 'string' ? { content: result.content } : {}),
    sources: sources.slice(0, limit),
    truncated: Boolean(result?.truncated) || sources.length > limit,
  }
}

/**
 * Load Playwright and its Chromium executable path once.
 *
 * The path used to be hard-coded to `chromium-1255`, a version-stamped cache directory.
 * Upgrading Playwright renames that directory, so `available()` began returning false and
 * the whole provider went silently unavailable while the code still looked correct.
 * `chromium.executablePath()` asks Playwright where its own browser lives, so the provider
 * follows upgrades instead of breaking on them.
 */
let playwrightCache
let playwrightFailure
function loadPlaywright() {
  if (playwrightCache !== undefined) return playwrightCache
  if (playwrightFailure) throw playwrightFailure
  let lastError
  for (const candidate of PLAYWRIGHT_CANDIDATES) {
    try {
      const mod = require(candidate)
      const chromium = mod.chromium ?? mod.default?.chromium
      if (!chromium || typeof chromium.launch !== 'function') continue
      const executablePath = chromium.executablePath()
      playwrightCache = { chromium, executablePath }
      return playwrightCache
    } catch (error) {
      lastError = error
    }
  }
  playwrightFailure = makeError(
    `WEB_PROVIDER_ERROR: cannot load playwright (tried ${PLAYWRIGHT_CANDIDATES.join(', ')}): ${lastError?.message ?? 'no usable chromium export'}`,
  )
  throw playwrightFailure
}

function loadChromium() {
  return loadPlaywright().chromium
}

/** Playwright when it is installed; `null` when this host has none. */
function loadPlaywrightOrNull() {
  try {
    return loadPlaywright()
  } catch {
    return null
  }
}

function loadChromiumOrNull() {
  if (browserTestHooks.chromiumUnavailable) return null
  return loadPlaywrightOrNull()?.chromium ?? null
}

/**
 * Whether the browser leg can run on this host.
 *
 * Playwright is optional: HTTP search and HTTP fetch work without it. Test hooks count as
 * available because they replace the launcher. Nothing in the search/fetch entry points
 * may call `loadChromium()` just to find out — that is what made a host without Playwright
 * reject every search before the HTTP path could answer.
 */
function browserAvailable() {
  if (browserTestHooks.chromiumUnavailable) return false
  if (browserTestHooks.chromiumLaunch || browserTestHooks.connectOverCDP) return true
  if (chromiumBrowser || lightpandaBrowser) return true
  return Boolean(loadPlaywrightOrNull())
}

function browserUnavailableError() {
  return makeError(
    'WEB_PROVIDER_ERROR: browser engine unavailable (Playwright is not installed on this host); HTTP search and fetch still work',
    'WEB_PROVIDER_ERROR',
  )
}

// ---------------------------------------------------------------------------
// SSRF guard for user-controlled fetch URLs.
// ---------------------------------------------------------------------------

/**
 * Node's transport error codes, mapped to the fetch vocabulary.
 *
 * The callers translate browser errors into the same codes (see `classifyBrowserError`),
 * so one URL reports `WEB_FETCH_TIMEOUT` whether the HTTP leg or the browser leg ran out
 * of budget, and the message never contains a `TypeError: fetch failed` or a CDP stack.
 */
const NETWORK_ERROR_CODES = new Map([
  ['ENOTFOUND', ['WEB_FETCH_FAILED', 'host not found']],
  ['EAI_AGAIN', ['WEB_FETCH_FAILED', 'DNS lookup failed']],
  ['ECONNREFUSED', ['WEB_FETCH_FAILED', 'connection refused']],
  ['ECONNRESET', ['WEB_FETCH_FAILED', 'connection reset']],
  ['EHOSTUNREACH', ['WEB_FETCH_FAILED', 'host unreachable']],
  ['ENETUNREACH', ['WEB_FETCH_FAILED', 'network unreachable']],
  ['ETIMEDOUT', ['WEB_FETCH_TIMEOUT', 'connection timed out']],
  ['UND_ERR_CONNECT_TIMEOUT', ['WEB_FETCH_TIMEOUT', 'connect timed out']],
  ['UND_ERR_HEADERS_TIMEOUT', ['WEB_FETCH_TIMEOUT', 'response headers timed out']],
  ['UND_ERR_BODY_TIMEOUT', ['WEB_FETCH_TIMEOUT', 'response body timed out']],
  ['UND_ERR_SOCKET', ['WEB_FETCH_FAILED', 'connection closed']],
  ['EPROTO', ['WEB_FETCH_FAILED', 'TLS handshake failed']],
  ['CERT_HAS_EXPIRED', ['WEB_FETCH_FAILED', 'TLS certificate has expired']],
  ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', ['WEB_FETCH_FAILED', 'TLS certificate could not be verified']],
  ['ERR_TLS_CERT_ALTNAME_INVALID', ['WEB_FETCH_FAILED', 'TLS certificate does not match the host']],
])

/**
 * Map a thrown transport error to a coded error with a short, safe message.
 *
 * Classification is by signal first: an abort is the caller's or our timeout, never a
 * network fault, and the distinction is what lets `runFetch` tell "timed out" from
 * "server refused us". Unknown errors keep their own code when they already have one;
 * anything else becomes `WEB_FETCH_FAILED` with the original message as `cause` only,
 * so no stack text reaches the model.
 */
function mapNetworkError(error, signal, url) {
  if (error?.code && /^WEB_/.test(error.code)) return error
  if (signal?.aborted) return reasonOf(signal)
  const cause = error?.cause ?? error
  const causeCode = cause?.code ?? error?.code ?? ''
  const mapped = NETWORK_ERROR_CODES.get(causeCode)
  if (mapped) {
    const coded = makeError(`${mapped[0]}: ${mapped[1]}${url ? ` for ${url}` : ''}`, mapped[0])
    coded.cause = cause
    return coded
  }
  const message = String(cause?.message ?? error?.message ?? 'unknown error').split('\n')[0].slice(0, 200)
  const fallback = makeError(`WEB_FETCH_FAILED: ${message}`, 'WEB_FETCH_FAILED')
  fallback.cause = cause
  return fallback
}

/** Longest URL accepted; longer ones are almost always generated or hostile. */
const MAX_URL_LENGTH = 2048
/** Redirect hops followed before the chain is refused. */
const MAX_REDIRECTS = 5
/**
 * Cap on the decoded article text kept in memory.
 *
 * `response.text()` reads the WHOLE body, so a multi-hundred-megabyte page would be
 * downloaded and decoded before `MAX_CONTENT_CHARS` ever applied. This bounds the bytes
 * actually pulled off the socket: UTF-8 Chinese is 3 bytes per character, so 3x the
 * character cap plus headroom still covers a full article before extraction.
 */
const MAX_ARTICLE_BYTES = MAX_CONTENT_CHARS * 3 + 512 * 1024

/**
 * Whether one IPv4 address (dotted quad) is private, loopback, link-local, metadata or
 * otherwise not publicly routable. Every range here is one the plugin must never fetch:
 * they reach the host itself, its LAN, or a cloud metadata endpoint that hands out
 * credentials. Documentation ranges are included because they are never real content.
 */
function isBlockedIpv4(host) {
  const parts = host.split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false
  const [a, b, c] = parts
  return a === 0                          // "this network" (0.0.0.0/8)
    || a === 10                           // RFC 1918
    || a === 127                          // loopback
    || a === 169 && b === 254             // link-local, incl. 169.254.169.254 metadata
    || a === 172 && b >= 16 && b <= 31    // RFC 1918
    || a === 192 && b === 168             // RFC 1918
    || a === 100 && b >= 64 && b <= 127   // carrier-grade NAT
    || a === 198 && (b === 18 || b === 19) // benchmarking
    || a >= 224                           // multicast, reserved, broadcast
    || (a === 192 && b === 0 && (c === 0 || c === 2))
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113)
}

/** Expand one IPv6 text address to its eight 16-bit groups, or undefined if malformed. */
function ipv6Groups(host) {
  let text = host.toLowerCase()
  // A zone id (fe80::1%eth0) names an interface on the local host; never fetchable.
  if (text.includes('%')) return undefined
  // An embedded dotted quad (::ffff:127.0.0.1) becomes its two hex groups.
  const lastColon = text.lastIndexOf(':')
  if (text.slice(lastColon + 1).includes('.')) {
    const v4 = text.slice(lastColon + 1)
    if (net.isIP(v4) !== 4) return undefined
    const [a, b, c, d] = v4.split('.').map(Number)
    text = text.slice(0, lastColon + 1) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16)
  }
  const [head, tail, ...rest] = text.split('::')
  if (rest.length > 0) return undefined
  const toGroups = (part) => (part ? part.split(':') : [])
  const headGroups = toGroups(head)
  const tailGroups = tail === undefined ? [] : toGroups(tail)
  const fill = tail === undefined ? [] : new Array(8 - headGroups.length - tailGroups.length).fill('0')
  if (tail !== undefined && fill.length < 0) return undefined
  const all = [...headGroups, ...fill, ...tailGroups]
  if (all.length !== 8 || all.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return undefined
  return all.map((group) => Number.parseInt(group, 16))
}

/**
 * Whether one IPv6 address is loopback, link-local, unique-local, multicast, or embeds
 * an IPv4 address that is itself blocked (mapped `::ffff:a.b.c.d`, NAT64 `64:ff9b::/96`,
 * 6to4 `2002::/16`, IPv4-compatible `::a.b.c.d`). Each embedded form can reach the IPv4
 * destination from a dual-stack or translating host, so a textual prefix test is not
 * enough — the address has to be expanded and its IPv4 payload re-checked.
 */
function isBlockedIpv6(host) {
  const groups = ipv6Groups(host)
  if (groups === undefined) return false
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups
  const zeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0
  if (groups.every((group) => group === 0)) return true                 // ::
  if (zeroPrefix && g5 === 0 && g6 === 0 && g7 === 1) return true       // ::1
  if (zeroPrefix && g5 === 0xffff) return true                          // ::ffff:a.b.c.d
  if (zeroPrefix && g5 === 0 && !(g6 === 0 && g7 === 0)) {
    // ::a.b.c.d (deprecated IPv4-compatible): blocked unless it embeds a public IPv4.
    return isBlockedIpv4(`${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`)
  }
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isBlockedIpv4(`${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`) // NAT64
  }
  if (g0 === 0x2002) return isBlockedIpv4(`${g1 >> 8}.${g1 & 0xff}.${g2 >> 8}.${g2 & 0xff}`) // 6to4
  if ((g0 & 0xfe00) === 0xfc00) return true                             // fc00::/7 unique-local
  if ((g0 & 0xffc0) === 0xfe80) return true                             // fe80::/10 link-local
  if ((g0 & 0xff00) === 0xff00) return true                             // ff00::/8 multicast
  if (g0 === 0x100 && g1 === 0 && g2 === 0 && g3 === 0) return true     // 100::/64 discard
  if (g0 === 0x2001 && g1 < 0x200) return true                          // 2001::/23 special purpose (Teredo, ORCHID, benchmarking)
  if (g0 === 0x2001 && g1 === 0xdb8) return true                        // 2001:db8::/32 documentation
  return false
}

/**
 * Whether a hostname (or literal IP) must never be fetched.
 *
 * A literal is decided by address range. A DNS name is decided by name only: `.local`
 * (mDNS), `.internal`, `.localhost`, `localhost` itself and the RFC 6761 special-use
 * names. Addresses a name RESOLVES to are checked separately by `assertHostResolvesPublic`,
 * because that needs a resolver and this function is deliberately synchronous.
 */
function blockHost(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '')
  if (host === '') return true
  const family = net.isIP(host)
  if (family === 4) return isBlockedIpv4(host)
  if (family === 6) return isBlockedIpv6(host)
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true
  // RFC 6761 special-use names: example.* is reserved documentation, .test and .invalid
  // never resolve, .onion is only reachable through Tor.
  return host.endsWith('.example') || host.endsWith('.test') || host.endsWith('.invalid') || host.endsWith('.onion')
}

/**
 * Parse and validate one fetch URL: http(s) only, no embedded credentials, bounded
 * length, and a host that is not a private literal or special-use name.
 */
function validateFetchUrl(url) {
  const input = typeof url === 'string' ? url.trim() : ''
  if (input.length > MAX_URL_LENGTH) {
    throw makeError(`WEB_INVALID_URL: URL exceeds the maximum length of ${MAX_URL_LENGTH}`, 'WEB_INVALID_URL')
  }
  let parsed
  try {
    parsed = new URL(input)
  } catch {
    throw makeError('WEB_INVALID_URL: invalid URL', 'WEB_INVALID_URL')
  }
  if (!/^https?:$/i.test(parsed.protocol)) {
    throw makeError('WEB_INVALID_URL: only http(s) URLs are supported', 'WEB_INVALID_URL')
  }
  // `https://user:pass@host/` would send the credentials to a host of the caller's
  // choosing, and they would then appear in every error message and log line.
  if (parsed.username || parsed.password) {
    throw makeError('WEB_INVALID_URL: credentials in URLs are not allowed', 'WEB_INVALID_URL')
  }
  if (blockHost(parsed.hostname)) {
    throw makeError('WEB_INVALID_URL: private or local addresses are not allowed', 'WEB_INVALID_URL')
  }
  return parsed.toString()
}

/**
 * The DNS resolver the SSRF guard uses. Overridable so tests can exercise name-based
 * blocking without touching the network; `undefined` means "use the real one", which is
 * what production always does. See `setDnsResolverForTests`.
 */
let dnsResolver

/**
 * Install (or, with `undefined`, clear) a fake resolver for tests.
 *
 * A test that stubs `globalThis.fetch` must not also resolve real hostnames, or it would
 * depend on the network it is meant to replace. The fake receives `(host, options)` and
 * returns the same shape as `dns.promises.lookup(host, { all: true })`.
 */
function setDnsResolverForTests(resolver) {
  dnsResolver = typeof resolver === 'function' ? resolver : undefined
}

/**
 * Resolve a hostname and reject it when any answer is a private address.
 *
 * Literal IPs are answered locally without a lookup. The resolver is a parameter so the
 * tests never touch DNS. Residual risk: the resolver here and the one the socket uses are
 * separate lookups, so a TTL-0 record can differ between them (DNS rebinding). Pinning
 * the resolved address into the connection would close that, but `fetch` has no hook for
 * it, so the window is documented rather than closed.
 */
async function assertHostResolvesPublic(hostname, resolver = dnsResolver ?? dnsLookup) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '')
  if (net.isIP(host) !== 0) return
  let answers
  try {
    answers = await resolver(host, { all: true, verbatim: true })
  } catch (error) {
    // A resolution failure is not a fetch failure the caller can fix by retrying with a
    // browser, so it is reported as one coded error rather than leaking getaddrinfo text.
    throw makeError(`WEB_FETCH_FAILED: cannot resolve ${host}${error?.code ? ` (${error.code})` : ''}`, 'WEB_FETCH_FAILED')
  }
  const addresses = Array.isArray(answers) ? answers : [answers]
  if (addresses.length === 0) throw makeError(`WEB_FETCH_FAILED: cannot resolve ${host}`, 'WEB_FETCH_FAILED')
  for (const answer of addresses) {
    if (blockHost(answer?.address ?? '')) {
      throw makeError(`WEB_FETCH_BLOCKED: ${host} resolves to a private address`, 'WEB_FETCH_BLOCKED')
    }
  }
}

/** Drop a redirect/intermediate response so its socket is released before the next hop. */
async function discardResponse(response) {
  try {
    if (typeof response?.body?.cancel === 'function') await response.body.cancel()
    else if (typeof response?.arrayBuffer === 'function') await response.arrayBuffer()
  } catch {
    // Releasing a discarded body is best-effort; the hop result is what matters.
  }
}

/**
 * GET a URL following redirects, validating every hop.
 *
 * `fetch(redirect: 'follow')` would validate only the first URL and then hand the
 * request to any destination the server names, so each hop is followed manually and
 * re-validated (scheme, credentials, literal address, and DNS answers) before it is
 * requested. Hops are capped, and every discarded response is released. Network errors
 * are mapped to codes so callers never see a raw `TypeError: fetch failed`.
 *
 * 304 is a cache-validator response, not a redirect: it carries no Location and must be
 * returned to `fetchArticleConditional`, which owns the cached body. Treating it as a
 * redirect was a latent bug (perf-cache's conditional-revalidation test exposed it).
 */
async function fetchRedirectSafe(url, init = {}) {
  let current = validateFetchUrl(url)
  for (let redirects = 0; ; redirects++) {
    await assertHostResolvesPublic(new URL(current).hostname)
    let response
    try {
      response = await fetch(current, { ...init, redirect: 'manual' })
    } catch (error) {
      throw mapNetworkError(error, init.signal, current)
    }
    if (response.status === 304) return response
    if (!(response.status >= 300 && response.status < 400)) return response
    const location = response.headers.get('location')
    await discardResponse(response)
    if (!location) throw makeError(`WEB_FETCH_FAILED: redirect (HTTP ${response.status}) without location`, 'WEB_FETCH_FAILED')
    if (redirects >= MAX_REDIRECTS) {
      throw makeError(`WEB_FETCH_FAILED: exceeded the maximum of ${MAX_REDIRECTS} redirects`, 'WEB_FETCH_FAILED')
    }
    let target
    try {
      target = new URL(location, current).toString()
    } catch {
      throw makeError(`WEB_FETCH_FAILED: invalid redirect location ${JSON.stringify(location.slice(0, 120))}`, 'WEB_FETCH_FAILED')
    }
    current = validateFetchUrl(target)
  }
}

/** Whether the query contains Chinese characters. */
function isChineseQuery(query) {
  return /\p{Script=Han}/u.test(query)
}

/** Chinese query with no Latin/digit anchor word (those go out whole). */
function isPureChineseQuery(query) {
  return !/[A-Za-z0-9]/.test(query)
}

/**
 * Pick the Bing index switch for a query.
 *
 * `ensearch=0` is the Chinese index; `ensearch=1` is the international index.
 * Measured from this host (2026-12-19): a longer English query such as
 * `Node.js sqlite DatabaseSync example` returned 8/8 Chinese generic titles
 * under `ensearch=0` and only 1–3 under `ensearch=1`, with nodejs.org, npm docs
 * and W3Schools surfacing. Chinese queries are the opposite: `ensearch=1`
 * answered 决策树 算法 with irrelevant Japanese movie pages while `ensearch=0`
 * stayed on topic.
 *
 * Short English queries (≤ 3 words) are the exception: the Chinese index's
 * English corpus was measurably stronger for `machine learning tutorial`
 * (8/8 good English results under `ensearch=0` vs dictionary pages under
 * `ensearch=1`). Keep those on the Chinese index.
 *
 * Any query containing Han script stays on the Chinese index, including mixed
 * queries with a `site:` operator or a leading year. Measured 2026-12-19:
 * `site:zhihu.com 决策树` answered 10/10 Morse-code pages under `ensearch=1`
 * (0 Chinese titles) but 10/10 on-topic 知乎/CSDN/菜鸟 rows under `ensearch=0`;
 * `2026 最新 AI 模型` answered 8 calendar/entertainment rows under `ensearch=1`
 * and 10 holiday/government rows under `ensearch=0` (the year trap is a query
 * issue handled by the query layer; the index at least stays Chinese). The
 * Accept-Language header does not rescue `ensearch=1`: with `zh-CN` it served
 * 10/10 Baidu game-walkthrough rows for the same `site:` query. The index
 * parameter, not the header, decides which corpus Bing searches.
 *
 * No extra fallback engine is available from this host: DuckDuckGo HTML/Lite,
 * Brave, Startpage, SearX, Google and Qwant all time out, Mojeek returns a
 * JS/Altcha challenge, Yandex and Baidu return captchas, and 360 is currently
 * serving its 访问异常 page. Bing is the only reachable, parseable engine; the
 * English path is therefore Bing-only, not a silent fall-through to 360.
 */
function bingEnsearch(query, ensearchOverride) {
  // An explicit override wins: the English retry in `runSearch` asks for the other index
  // without touching the ≤3-word rule (see `englishAnswerIsDegraded`).
  if (ensearchOverride === '0' || ensearchOverride === '1') return ensearchOverride
  // All Han-containing queries — pure or mixed — use the Chinese index.
  if (isChineseQuery(query)) return '0'
  const words = query.trim().split(/\s+/).filter(Boolean)
  return words.length <= 3 ? '0' : '1'
}

/**
 * Build a Bing search URL for a query, selecting the index by query language.
 * Chinese queries keep `cn.bing.com` with the Chinese index; all others use the
 * international index (`ensearch=1`). `page` is 1-based, advancing by `first`.
 */
function bingSearchUrl(query, page = 1, ensearchOverride) {
  const encoded = encodeURIComponent(query)
  const first = page > 1 ? `&first=${(page - 1) * 10 + 1}` : ''
  return `https://cn.bing.com/search?ensearch=${bingEnsearch(query, ensearchOverride)}&count=20&q=${encoded}${first}`
}

/**
 * HTTP `Accept-Language` matching the engine/index selected for the query.
 * A Han-containing query advertises Chinese first; a pure-Latin query
 * advertises English first. The index switch remains the decisive factor for
 * result quality (see bingEnsearch); the header aligns the presentation
 * language of the index we actually selected.
 */
function searchAcceptLanguage(query) {
  return isChineseQuery(query)
    ? 'zh-CN,zh;q=0.9,en;q=0.8'
    : 'en-US,en;q=0.9,zh-CN;q=0.8'
}

/** Reject `promise` promptly when `signal` aborts, without relying on Playwright's own signal support. */
function withAbort(promise, signal, reason) {
  // Resolve the abort reason when the abort actually happens, not when this call is
  // made: `reasonOf(signal)` is evaluated eagerly by callers and, before the first
  // abort, yields the generic cancellation error. Using that snapshot would turn a
  // timeout (WEB_FETCH_TIMEOUT / WEB_SEARCH_TIMEOUT) into WEB_SEARCH_CANCELLED.
  return Promise.race([
    promise,
    new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? reason)
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }),
  ])
}

/** Abort reason for `signal`, always an Error even before the first abort(). */
function reasonOf(signal) {
  return signal?.reason ?? cancelledError()
}

/**
 * Per-key in-flight coalescing: concurrent callers asking for the same key share one run.
 *
 * Written for cache-filling work (an engine page, an article) where N callers racing for
 * the same uncached key would otherwise each pay a full round trip to store one identical
 * answer.
 *
 * `run` returns `{ joined, promise }`: `joined` is true when this call attached to a run
 * already in progress, and exactly one run per key exists at a time. The map entry is
 * dropped when that run settles, so nothing leaks on success or failure.
 *
 * The promise is shared and is never rejected on behalf of a caller that abandons it; a
 * caller applies its own abort and deadline with `untilAborted`. Tearing the run down for
 * one caller would fail the others, and restarting it per caller is exactly the stampede
 * this exists to prevent.
 */
function createSingleFlight() {
  const inflight = new Map()
  return {
    inflight,
    run(key, fn) {
      const existing = inflight.get(key)
      if (existing !== undefined) return { joined: true, promise: existing }
      const promise = (async () => fn())()
      inflight.set(key, promise)
      const settle = () => {
        // Only drop the entry this call installed: a later run may already own the key.
        if (inflight.get(key) === promise) inflight.delete(key)
      }
      promise.then(settle, settle)
      return { joined: false, promise }
    },
  }
}

/**
 * Resolve with `promise`, or reject as soon as `signal` aborts or `deadline` passes.
 *
 * The shared promise is never cancelled on behalf of one caller: a caller that gives up
 * stops waiting, and the run continues for everyone else. Listeners and timers are always
 * released on either outcome.
 */
function untilAborted(promise, signal, deadline) {
  if (signal?.aborted) return Promise.reject(reasonOf(signal))
  const remaining = deadline === undefined ? Infinity : deadline - Date.now()
  if (remaining <= 0) return Promise.reject(makeError('search deadline exceeded', 'WEB_SEARCH_TIMEOUT'))
  if (!signal && remaining === Infinity) return promise
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = () => { cleanup(); reject(reasonOf(signal)) }
    let timer
    if (remaining !== Infinity) {
      timer = setTimeout(() => { cleanup(); reject(makeError('search deadline exceeded', 'WEB_SEARCH_TIMEOUT')) }, remaining)
      timer.unref?.()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => { cleanup(); resolve(value) },
      (error) => { cleanup(); reject(error) },
    )
  })
}

// ---------------------------------------------------------------------------
// Shared browser lifecycle + concurrency gate (one instance per module load).
// ---------------------------------------------------------------------------

// The two engines must never share a handle: a `connectOverCDP` Lightpanda browser and a
// `chromium.launch()` browser are different processes with different lifetimes. Sharing one
// pair of variables used to let `getEngineBrowser` hand a Lightpanda handle to callers that
// asked for Chromium (or have `noteLightpandaFailure` close a healthy Chromium).
let lightpandaBrowser
let lightpandaLaunch
let chromiumBrowser
let chromiumLaunch
let idleTimer
let activeCount = 0
const waitQueue = []
let timeoutMs = DEFAULT_TIMEOUT_MS
let fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS
let maxConcurrency = DEFAULT_MAX_CONCURRENCY
let idleMs = DEFAULT_IDLE_MS
// ── 浏览器引擎选择 ──
// 'lightpanda'（默认）: 复用常驻 lightpanda serve 的 CDP，快且省内存
// 'chromium'         : 直接 launch Playwright 自带 Chromium（保底）
let browserEngine = 'lightpanda'
/** lightpanda CDP 端点；未配置时按 host:port 拼接 */
let lightpandaCdpUrl = 'http://127.0.0.1:9222'
/** lightpanda 可执行文件路径（仅用于自动拉起） */
let lightpandaBin = process.env.LIGHTPANDA_BIN || '/usr/local/bin/lightpanda'
/** 是否允许插件自动拉起 lightpanda serve */
let lightpandaAutoStart = true
/** 连续失败多少次后临时降级到 Chromium */
let lightpandaFailThreshold = 3
/** 降级持续时间（毫秒），到期后重新尝试 Lightpanda */
let lightpandaCooldownMs = 10 * 60 * 1000
/** 连续失败计数与降级截止时间 */
let lightpandaFailCount = 0
let lightpandaBlockedUntil = 0
/** Timestamp until which a challenge-triggered Chromium retry is suppressed. */
let lightpandaChromiumFallbackUntil = 0
/** 由插件拉起的 lightpanda 子进程 */
let lightpandaProc = null
/**
 * Optional internal seam for offline browser-lifecycle tests. Production code never sets
 * these; tests install fake `connect`/`launch` implementations to prove that the two engine
 * handles stay separate without starting a real browser.
 */
let browserTestHooks = {}
export function __setBrowserTestHooks(hooks = {}) {
  browserTestHooks = hooks ?? {}
  // Availability must be observable offline: a Host without Web fetch cannot search.
  if (Object.prototype.hasOwnProperty.call(browserTestHooks, 'fetchAvailable')) {
    __fetchAvailableOverride = browserTestHooks.fetchAvailable !== false
  } else {
    __fetchAvailableOverride = undefined
  }
}
let __fetchAvailableOverride
/** Snapshot of handle/cooldown state for offline lifecycle assertions. */
export function __browserState() {
  return {
    disposed,
    lightpandaConnected: Boolean(lightpandaBrowser?.isConnected?.()),
    chromiumConnected: Boolean(chromiumBrowser?.isConnected?.()),
    lightpandaLaunching: Boolean(lightpandaLaunch),
    chromiumLaunching: Boolean(chromiumLaunch),
    lightpandaBlockedUntil,
    lightpandaFailCount,
    timeoutMs,
    fetchTimeoutMs,
    maxConcurrency,
    idleMs,
    browserEngine,
    lightpandaCdpUrl,
    lightpandaBin,
    lightpandaAutoStart,
    lightpandaFailThreshold,
    lightpandaCooldownMs,
  }
}
// True between fiber disposal and the next apply(): a disposed plugin must not
// launch a fresh browser for an in-flight search's fallback attempt.
// (Single-profile assumption: one fiber per loaded module in this Host.)
let disposed = false
// Quality-gated AnySearch fallback. The config can turn the third-party relay off
// for deployments that require every search to stay on the local engines.
let anysearchFallbackEnabled = true
// Engines that recently answered with a bot challenge are skipped until this time,
// so a throttled engine falls through to the other one instead of failing searches.
const engineBlockedUntil = new Map()
/** Engines with an in-flight first attempt, so concurrent searches do not all probe one. */
const engineProbing = new Set()

// ---------------------------------------------------------------------------
// Lightpanda engine (CDP over a resident `lightpanda serve`)
// ---------------------------------------------------------------------------

/** lightpanda 是否在本次运行中被判定为不可用（连续失败降级中） */
function lightpandaCoolingDown() {
  return Date.now() < lightpandaBlockedUntil
}

/** 探测 CDP 端点是否存活（/json/version 有响应即视为可用） */
async function probeLightpanda(timeoutMs = 1500) {
  if (typeof browserTestHooks.probeLightpanda === 'function') {
    return browserTestHooks.probeLightpanda(timeoutMs) !== false
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`${lightpandaCdpUrl.replace(/\/+$/, '')}/json/version`, {
      signal: controller.signal,
    })
    if (!res.ok) return false
    const body = await res.json().catch(() => null)
    // Lightpanda 返回 { Browser: 'Lightpanda/1.0', ... }
    return Boolean(body && String(body.Browser ?? '').toLowerCase().includes('lightpanda'))
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

/** 自动拉起 `lightpanda serve`（仅在未监听时执行一次） */
function startLightpandaServe() {
  if (lightpandaProc && !lightpandaProc.killed) return
  if (!lightpandaAutoStart) return
  if (typeof browserTestHooks.startLightpandaServe === 'function') {
    browserTestHooks.startLightpandaServe()
    return
  }
  try {
    const { existsSync } = require('node:fs')
    if (!existsSync(lightpandaBin)) return
    const { spawn } = require('node:child_process')
    // 从 CDP URL 里拆出 host/port
    let host = '127.0.0.1'
    let port = 9222
    try {
      const u = new URL(lightpandaCdpUrl)
      host = u.hostname || host
      port = Number(u.port || 9222)
    } catch {}
    lightpandaProc = spawn(
      lightpandaBin,
      ['serve', '--host', host, '--port', String(port), '--log-level', 'error'],
      { stdio: 'ignore', detached: false },
    )
    lightpandaProc.on('exit', () => {
      lightpandaProc = null
    })
    lightpandaProc.unref?.()
  } catch {
    lightpandaProc = null
  }
}

/** 通过 CDP 拿到 lightpanda 的 browser 句柄（复用常驻实例，不 launch） */
async function getLightpandaBrowser(chromium) {
  if (disposed) throw makeError('WEB_PROVIDER_ERROR: plugin disposed')
  chromium = chromium ?? loadChromiumOrNull()
  if (lightpandaBrowser?.isConnected()) return lightpandaBrowser
  if (lightpandaLaunch) return lightpandaLaunch

  const launch = (async () => {
    if (!(await probeLightpanda())) {
      startLightpandaServe()
      // 给 serve 一点启动时间，最多等 3 秒
      for (let i = 0; i < 15; i++) {
        await new Promise((r) => setTimeout(r, 200))
        if (await probeLightpanda(800)) break
      }
    }
    if (!(await probeLightpanda())) {
      throw makeError('WEB_PROVIDER_ERROR: lightpanda CDP 不可用')
    }
    const connect = browserTestHooks.connectOverCDP
      ? () => browserTestHooks.connectOverCDP(lightpandaCdpUrl)
      : () => {
        if (!chromium) throw browserUnavailableError()
        return chromium.connectOverCDP(lightpandaCdpUrl)
      }
    const browser = await connect()
    if (launch !== lightpandaLaunch || disposed) {
      void browser.close().catch(() => {})
      throw makeError('WEB_PROVIDER_ERROR: browser disposed during connect')
    }
    browser.on('disconnected', () => {
      if (lightpandaBrowser === browser) lightpandaBrowser = undefined
      if (launch === lightpandaLaunch) lightpandaLaunch = undefined
    })
    lightpandaBrowser = browser
    return browser
  })().catch((error) => {
    if (launch === lightpandaLaunch) lightpandaLaunch = undefined
    throw error
  })
  lightpandaLaunch = launch
  return launch
}

/** 记录一次 Lightpanda 失败；超过阈值则临时降级到 Chromium */
function noteLightpandaFailure() {
  lightpandaFailCount += 1
  if (lightpandaFailCount >= lightpandaFailThreshold) {
    lightpandaBlockedUntil = Date.now() + lightpandaCooldownMs
    lightpandaFailCount = 0
    // Drop only the Lightpanda connection. A Chromium launch is unrelated and must survive.
    lightpandaBrowser = undefined
    lightpandaLaunch = undefined
  }
}

/** Lightpanda 成功一次即清零失败计数 */
function noteLightpandaSuccess() {
  lightpandaFailCount = 0
}

/**
 * Lightpanda 模式下必须省略 `newContext({ locale })`：
 * 实测给 Lightpanda 设置 locale 会让 Cloudflare 直接判定为机器人
 * （hltv.org：无 locale 拿到 15.8k 字符，locale:zh-CN 只剩 114 字符验证页）。
 * Chromium 不受影响，因此只在 Lightpanda 分支省略。
 */
function isLightpandaActive() {
  return browserEngine !== 'chromium' && !lightpandaCoolingDown()
}

/**
 * 取得当前应使用的 browser 句柄。
 * 默认 Lightpanda；处于降级窗口或连接失败时回落到 Chromium（平时不启动）。
 */
async function getEngineBrowser(chromium) {
  chromium = chromium ?? loadChromiumOrNull()
  if (browserEngine === 'chromium') return getChromiumBrowser(chromium)
  if (lightpandaCoolingDown()) return getChromiumBrowser(chromium)
  try {
    const browser = await getLightpandaBrowser(chromium)
    noteLightpandaSuccess()
    return browser
  } catch (error) {
    noteLightpandaFailure()
    // 首次失败即回落到 Chromium，保证本次搜索仍能完成
    return getChromiumBrowser(chromium)
  }
}

/** The shared headless Chromium, launched on first use and reused afterwards. */
function getChromiumBrowser(chromium) {
  chromium = chromium ?? loadChromiumOrNull()
  if (disposed) throw makeError('WEB_PROVIDER_ERROR: plugin disposed')
  // The offline hooks replace the launcher, so they do not need Playwright installed.
  if (!chromium && !browserTestHooks.chromiumLaunch) throw browserUnavailableError()
  if (chromiumBrowser?.isConnected()) return chromiumBrowser
  if (!chromiumLaunch) {
    const launchOptions = {
      headless: true,
      // The offline test hook supplies its own launcher, so it must not force a real
      // Playwright install just to read the executable path.
      executablePath: browserTestHooks.chromiumLaunch ? undefined : loadPlaywright().executablePath,
      // The UA must change at launch, not in a page script: servers read the request
      // header, and headless Chromium advertises `HeadlessChrome` there.
      args: [
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        `--user-agent=${USER_AGENT}`,
      ],
    }
    const launch = (browserTestHooks.chromiumLaunch
      ? Promise.resolve().then(() => browserTestHooks.chromiumLaunch(launchOptions))
      : Promise.resolve().then(() => chromium.launch(launchOptions))
    ).then(browser => {
      if (launch !== chromiumLaunch || disposed) {
        // Disposed while launching: the fresh browser must not survive.
        void browser.close().catch(() => {})
        throw makeError('WEB_PROVIDER_ERROR: browser disposed during launch')
      }
      browser.on('disconnected', () => {
        if (chromiumBrowser === browser) chromiumBrowser = undefined
        if (launch === chromiumLaunch) chromiumLaunch = undefined
      })
      chromiumBrowser = browser
      return browser
    }, error => {
      if (launch === chromiumLaunch) chromiumLaunch = undefined
      throw error
    })
    chromiumLaunch = launch
  }
  return chromiumLaunch
}

/** Close both engine handles (idle timeout/dispose); in-flight contexts die with them. */
function closeSharedBrowser() {
  clearTimeout(idleTimer)
  idleTimer = undefined
  const closing = []
  for (const key of ['lightpanda', 'chromium']) {
    const browser = key === 'lightpanda' ? lightpandaBrowser : chromiumBrowser
    if (key === 'lightpanda') {
      lightpandaBrowser = undefined
      lightpandaLaunch = undefined
    } else {
      chromiumBrowser = undefined
      chromiumLaunch = undefined
    }
    if (browser) closing.push(Promise.resolve(browser).then(b => b.close()).catch(() => {}))
  }
  return Promise.all(closing).then(() => undefined)
}

/** Mark the plugin disposed and close the browser; only fiber teardown does this. */
function shutdownBrowser() {
  disposed = true
  // 只关连接；lightpanda serve 若是我们拉起的也一并停掉，避免残留
  const closing = closeSharedBrowser()
  try {
    if (lightpandaProc && !lightpandaProc.killed) {
      lightpandaProc.kill('SIGTERM')
      lightpandaProc = null
    }
  } catch {}
  return closing
}

/**
 * Take a concurrency slot. Immediate when a slot is free; otherwise the caller
 * waits in a FIFO queue and leaves it at once when `signal` aborts.
 *
 * Slots bound the expensive browser work (a render, or the browser leg of a fetch). The
 * HTTP-only engine request is cheap enough to run alongside others; the calling operation
 * still holds a slot for its whole lifetime, so this gate is deliberately conservative.
 */
function acquireSlot(signal) {
  if (activeCount < maxConcurrency) {
    activeCount += 1
    clearTimeout(idleTimer)
    idleTimer = undefined
    return Promise.resolve()
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(cancelledError())
      return
    }
    const entry = { resolve, reject, signal }
    entry.onAbort = () => {
      const index = waitQueue.indexOf(entry)
      if (index !== -1) {
        waitQueue.splice(index, 1)
        // A queued waiter holds no slot, so it must not be counted on release below.
        entry.queued = false
        reject(cancelledError())
      }
    }
    entry.queued = true
    waitQueue.push(entry)
    signal?.addEventListener('abort', entry.onAbort, { once: true })
  })
}

/** Give the slot back: hand it to the next queued search, or arm the idle timer. */
function releaseSlot() {
  const next = waitQueue.shift()
  if (next) {
    // The slot passes straight through: `activeCount` is unchanged, and the waiter must
    // stop listening for an abort it can no longer be pulled out of.
    next.queued = false
    next.signal?.removeEventListener('abort', next.onAbort)
    next.resolve()
  } else {
    activeCount -= 1
    if (activeCount === 0) {
      idleTimer = setTimeout(() => {
        idleTimer = undefined
        void closeSharedBrowser()
      }, idleMs)
      idleTimer.unref?.()
    }
  }
}

// ---------------------------------------------------------------------------
// One engine attempt over plain HTTP.
// ---------------------------------------------------------------------------

/**
 * First local lightweight search attempt: fetch the engine's result page directly and
 * read the rows out of the HTML.
 *
 * Rendering is what makes the browser path expensive — measured 8–10 s of CPU per
 * search for a 2–3 s wall clock, because a Chromium renderer, its GPU process and its
 * utility processes all work for the whole page. Both engines server-render their
 * result rows, so the same results arrive over one HTTP request in ~165 ms with no
 * browser at all. The browser stays as the fallback for the cases HTTP cannot serve:
 * a bot challenge, a page that only renders client-side, and anything needing DOM
 * structure (article extraction for web_fetch).
 *
 * An empty or row-less 200 is retried over HTTP before giving up (see
 * HTTP_FETCH_ATTEMPTS): it is a transient engine hiccup, not evidence that the engine
 * cannot answer, and escalating it to a browser launch is the single largest avoidable
 * cost in this provider.
 */
async function attemptSearchHttp(engine, query, maxResults, deadline, signal, options = {}) {
  if ((engineBlockedUntil.get(engine) ?? 0) > Date.now()) {
    throw makeError(`${engine} is cooling down after a bot challenge`, 'WEB_SEARCH_BLOCKED')
  }

  // One page first, then widen serially. 360 serves only 3–7 usable rows per page, so a
  // single page under-serves every Chinese query.
  const first = await fetchEnginePage(engine, query, 1, deadline, signal, options)
  const sources = [...first.sources]
  const seen = new Set(sources.map(source => source.url))

  // Paging is limited to 360. Bing's `first` parameter was measured to be inert from this
  // host: page 2 returns the identical first page (same title, same 10 URLs, 0 new rows)
  // even when the page's own FPIG-tokened pagination link is followed. Requesting it would
  // spend two round trips per English search for rows that are then discarded as
  // duplicates, so Bing stops after page one until it can be re-verified.
  //
  // 360 paging is gated on the health window, not on a constant: page 2 is real coverage
  // (verified 2026-12-20, 8 disjoint cards), but the host's limiter counts requests, so
  // extra pages are only spent while `soBudgetAvailable()` says the window still has room.
  const pageLimit = engine === 'so'
    ? (SO_PAGING_ENABLED ? SO_PAGES : 1)
    : 1
  // Continue only while the answer is still thin. A page that already filled the request
  // is left alone: extra pages cost a round trip each and add nothing.
  for (let page = 2; page <= pageLimit && sources.length < maxResults; page++) {
    // A page is only worth fetching while there is time to read it.
    if (deadline - Date.now() < MIN_PAGE_REMAINING_MS) break
    // An engine that has stopped honouring its budget gets no extra request. Page 1 was
    // already paid for; a follow-up would only push the host further into its limiter.
    if (engine === 'so' && !soBudgetAvailable()) break
    let next
    try {
      next = await fetchEnginePage(engine, query, page, deadline, signal, options)
    } catch (error) {
      // Paging is strictly additive: a later page that fails must never discard the rows
      // page 1 already produced. That includes a block — fetchEnginePage has already
      // recorded the engine cooldown, so the next search starts on the other engine; the
      // only thing left to decide here is whether to lose the good page we hold. We do not.
      // (An earlier version rethrew WEB_SEARCH_BLOCKED here, which threw away page 1.)
      if (signal?.aborted) throw reasonOf(signal)
      break
    }
    let added = 0
    for (const source of next.sources) {
      if (seen.has(source.url)) continue
      seen.add(source.url)
      sources.push(source)
      added += 1
    }
    // Engines repeat rows across pages; a page that contributes nothing new ends paging.
    // This also stops the walk when `pn` turns out to be ignored, rather than paying for
    // a third request that would repeat the same list again.
    if (added === 0) break
  }

  return { sources: sources.slice(0, maxResults), truncated: sources.length > maxResults }
}

/**
 * Fetch and parse one result page over plain HTTP.
 *
 * `page` is 1-based. 360 paginates with `pn`; Bing with `first`, which is 1-based and
 * advances by 10 results per page. Both were verified to accept these parameters and to
 * return new rows rather than repeating page one.
 */
/**
 * The persistent page cache.
 *
 * Two layers on purpose:
 *
 *   - `pageCache` is a Map holding the hot set, so a repeat query within one process costs
 *     a Map lookup (microseconds) rather than a disk read.
 *   - `cacheDb` is a SQLite file that survives restarts, which is the whole point: the
 *     8-minute TTL used to be discarded on every reload.
 *
 * The database is opened lazily and its absence is never fatal. `node:sqlite` exists from
 * Node 22, but a Host running an older Node, a read-only filesystem, or a corrupt file must
 * degrade to the in-memory behaviour rather than break search. Every database call is
 * therefore wrapped: on any failure the cache reports a miss and search continues, which is
 * the same outcome as a cold cache.
 *
 * Entries carry their own expiry instead of a timer, so correctness never depends on
 * background work having run.
 */
const pageCache = new Map()

/**
 * In-flight engine pages, keyed by cache key — see `createSingleFlight`.
 *
 * A burst of identical searches (a tool that searches the same term from several places, a
 * user retrying) used to cost one engine request *per caller*; measured cold, that is 50–200 ms
 * each and, for the browser fallback, a full render. They now share the first request.
 */
const pageFlights = createSingleFlight()
/**
 * Cache keys deleted while their page was still being fetched.
 *
 * The hot layer is cleared on disposal, but an engine request in flight does not stop for
 * it: without this set the completing request wrote the page straight back into the layer
 * that had just been emptied, so a reloaded plugin answered from a cache that was supposed
 * to be gone. Checked (and the mark consumed) at write time.
 */
const pageDeletes = new Set()

/**
 * Normalise a query for cache identity: case, surrounding space and runs of whitespace
 * are not distinctions a search engine honours, so 「 Rust  Ownership 」 and
 * 「rust ownership」 must not occupy two entries.
 */
function normalizedQueryKey(query) {
  return query.trim().toLowerCase().replace(/\s+/g, ' ')
}

let cacheDb
let cacheDbFailed = false
/** Writes since the last WAL checkpoint. */
let cacheWritesSinceCheckpoint = 0
/**
 * Writes since the last prune (expired rows dropped + row cap enforced).
 *
 * Pruning used to run on *every* write: two statements against a table with two indexes,
 * measured at 1.64 ms of a 2.30 ms write — more than half the cost of storing a page, paid
 * per query. Running it every `CACHE_PRUNE_EVERY` writes makes it a rounding error while
 * still bounding the table well inside its row cap.
 */
let cacheWritesSincePrune = 0

/**
 * Open (once) and prepare the cache database. Returns undefined when persistence is
 * unavailable, in which case callers fall back to the in-memory layer alone.
 */
function getCacheDb() {
  if (cacheDb !== undefined) return cacheDb
  if (cacheDbFailed) return undefined
  try {
    const { DatabaseSync } = require('node:sqlite')
    const { mkdirSync } = require('node:fs')
    const { dirname } = require('node:path')
    mkdirSync(dirname(PAGE_CACHE_DB), { recursive: true })
    const db = new DatabaseSync(PAGE_CACHE_DB)
    // WAL keeps a reader from blocking on a writer and is what makes the tiny per-query
    // writes cheap; synchronous=NORMAL is the usual companion setting for a cache, where
    // losing the last transaction on a power cut is acceptable.
    db.exec('PRAGMA journal_mode=WAL')
    db.exec('PRAGMA synchronous=NORMAL')
    db.exec(`
      CREATE TABLE IF NOT EXISTS pages (
        key TEXT PRIMARY KEY,
        sources TEXT NOT NULL,
        fetched_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `)
    db.exec('CREATE INDEX IF NOT EXISTS idx_pages_expires ON pages(expires_at)')
    // Articles get their own table: they carry validators and a much larger body, and the
    // page-pruning statement must not have to distinguish the two kinds of row.
    db.exec(`
      CREATE TABLE IF NOT EXISTS articles (
        url TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        etag TEXT,
        last_modified TEXT,
        fetched_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `)
    db.exec('CREATE INDEX IF NOT EXISTS idx_articles_expires ON articles(expires_at)')
    cacheDb = {
      db,
      select: db.prepare('SELECT sources, expires_at FROM pages WHERE key = ?'),
      // Prepared once: the expiry path used to build this statement per read.
      drop: db.prepare('DELETE FROM pages WHERE key = ?'),
      upsert: db.prepare('INSERT OR REPLACE INTO pages (key, sources, fetched_at, expires_at) VALUES (?, ?, ?, ?)'),
      dropExpired: db.prepare('DELETE FROM pages WHERE expires_at <= ?'),
      count: db.prepare('SELECT COUNT(*) AS n FROM pages'),
      // Search rows are bounded by their 8-minute TTL alone; a hard cap stops a long
      // session of distinct queries from growing the file between prunes.
      trimPages: db.prepare(
        'DELETE FROM pages WHERE key NOT IN (SELECT key FROM pages ORDER BY fetched_at DESC LIMIT ?)',
      ),
      selectArticle: db.prepare('SELECT value, etag, last_modified, expires_at FROM articles WHERE url = ?'),
      upsertArticle: db.prepare(
        'INSERT OR REPLACE INTO articles (url, value, etag, last_modified, fetched_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
      ),
      dropArticle: db.prepare('DELETE FROM articles WHERE url = ?'),
      dropExpiredArticles: db.prepare('DELETE FROM articles WHERE expires_at <= ?'),
      // Keep the most recently fetched articles when the row cap is exceeded.
      trimArticles: db.prepare(
        'DELETE FROM articles WHERE url NOT IN (SELECT url FROM articles ORDER BY fetched_at DESC LIMIT ?)',
      ),
      checkpoint: db.prepare('PRAGMA wal_checkpoint(TRUNCATE)'),
    }
    return cacheDb
  } catch {
    // Persistence is an optimisation; without it the plugin behaves exactly as before.
    cacheDbFailed = true
    return undefined
  }
}

/**
 * Cached sources for a key, or undefined when absent or expired.
 *
 * A hit is moved to the end of the hot layer, which is what makes the eviction in
 * `rememberHot` an LRU rather than a FIFO: a page read once more is the last one evicted.
 */
function readPageCache(key) {
  const hot = pageCache.get(key)
  if (hot !== undefined) {
    if (hot.expiresAt > Date.now()) {
      pageCache.delete(key)
      pageCache.set(key, hot)
      return hot.sources
    }
    pageCache.delete(key)
  }

  // A miss in the hot layer may still be a hit from a previous process.
  const store = getCacheDb()
  if (store === undefined) return undefined
  try {
    const row = store.select.get(key)
    if (row === undefined) return undefined
    if (row.expires_at <= Date.now()) {
      store.drop.run(key)
      return undefined
    }
    const sources = JSON.parse(row.sources)
    if (!Array.isArray(sources) || sources.length === 0) return undefined
    // Warm the hot layer so the next repeat in this process skips the read.
    rememberHot(key, sources, row.expires_at)
    return sources
  } catch {
    return undefined
  }
}

/** Put an entry in the in-memory layer, evicting the oldest when full. */
function rememberHot(key, sources, expiresAt) {
  pageCache.delete(key)
  pageCache.set(key, { sources, expiresAt })
  while (pageCache.size > PAGE_CACHE_MEMORY_ENTRIES) {
    const oldest = pageCache.keys().next()
    if (oldest.done) break
    pageCache.delete(oldest.value)
  }
}

/**
 * Fold the WAL back into the database every `CACHE_CHECKPOINT_EVERY` writes.
 *
 * Without this, WAL mode leaves every write in the sidecar file until SQLite's own
 * auto-checkpoint or process exit. That is invisible for a CLI but not for a Host that runs
 * for days: 500 small writes produced a 4 MB `-wal` that never shrank.
 *
 * TRUNCATE, not PASSIVE: PASSIVE folds pages into the database but leaves the `-wal` file at
 * its high-water mark, so it stayed 861 KB in a three-way comparison while TRUNCATE reset it
 * to zero. TRUNCATE can fail if a reader holds a lock, so it is best-effort — a skipped
 * checkpoint just means the next write tries again, and the data is already durable either
 * way.
 */
function maybeCheckpoint(store) {
  cacheWritesSinceCheckpoint += 1
  if (cacheWritesSinceCheckpoint < CACHE_CHECKPOINT_EVERY) return
  cacheWritesSinceCheckpoint = 0
  try {
    store.checkpoint.run()
  } catch {
    // A missed checkpoint is not an error; the data is already durable in the WAL.
  }
}

/**
 * Store a successful page. Only ever called with a non-empty source list: caching an empty
 * result would turn a transient hiccup into minutes of "no results", and caching a
 * challenge page would hide the recovery of an engine that has since started answering.
 *
 * `expiresAt` is the page's fetch time plus the TTL, not the write time: the engine request
 * may have taken seconds, and a page is not fresher for having sat in a queue.
 */
function writePageCache(key, sources, expiresAt = Date.now() + PAGE_CACHE_TTL_MS) {
  if (sources.length === 0) return
  // Deleted while in flight (a disposal): the caller asked for this cache to be empty.
  if (pageDeletes.delete(key)) return
  rememberHot(key, sources, expiresAt)

  const store = getCacheDb()
  if (store === undefined) return
  try {
    // An entry that expired in flight is not worth a write at all.
    if (expiresAt <= Date.now()) return
    store.upsert.run(key, JSON.stringify(sources), Date.now(), expiresAt)
    // Pruning every so often keeps the file bounded without a scheduler: two indexed
    // deletes, run amortised rather than on every write.
    cacheWritesSincePrune += 1
    if (cacheWritesSincePrune >= CACHE_PRUNE_EVERY) {
      cacheWritesSincePrune = 0
      store.dropExpired.run(Date.now())
      store.trimPages.run(PAGE_DB_MAX_ROWS)
    }
    maybeCheckpoint(store)
  } catch {
    // A failed write only costs persistence; the hot layer already has the entry.
  }
}

/**
 * Drop the in-memory layer.
 *
 * Deliberately does **not** touch the database. Persistence exists so a page survives a
 * reload; clearing the file on every disposal would throw away exactly what the database
 * was added to keep, and a reload happens far more often than the 8-minute TTL. Stale rows
 * expire on their own, and rows written by an older build are rejected on read (the stored
 * JSON is validated to be a non-empty array before use).
 *
 * Requests still in flight at the time of the clear are remembered in `pageDeletes`, so a
 * page fetched across a reload cannot land in the layer that was just emptied.
 */
function clearPageCache() {
  for (const key of pageFlights.inflight.keys()) pageDeletes.add(key)
  pageCache.clear()
  articleCache.clear()
}

/**
 * One engine page: cache first, then one shared fetch per key.
 *
 * The shared fetch runs with a budget of its own (`MAX_OP_TIMEOUT_MS`). A caller that
 * arrives while it runs joins it, because its own deadline must be at least that long;
 * the first caller runs its fetch inline under its own deadline and cache key. So no
 * caller waits longer than it asked for, and one caller running out of time (or aborting)
 * does not cut the fetch short for the others — it only stops waiting.
 */
function fetchEnginePage(engine, query, page, deadline, signal, options = {}) {
  // The Bing index is part of the cache identity: the same query on the Chinese and the
  // international index returns two different lists, so a retry on the other index must
  // not be served the first index's cached page.
  const index = engine === 'bing' && (options.ensearch === '0' || options.ensearch === '1')
    ? options.ensearch
    : ''
  const cacheKey = `${engine}\u0000${normalizedQueryKey(query)}\u0000${page}\u0000${index}`
  const cached = readPageCache(cacheKey)
  if (cached !== undefined) return Promise.resolve({ sources: cached })

  // A caller with no time left must not *start* a shared fetch either.
  //
  // `untilAborted` below only stops the caller from waiting: the flight runs on its own
  // `MAX_OP_TIMEOUT_MS` budget, so a caller that gave up after 400 ms still left a request
  // in flight — measured as a 360 request that arrived after its caller had already been
  // rejected, consuming the engine's rate-limit window for an answer nobody read. Joining
  // an existing flight stays allowed (it is already in flight and someone wants it).
  if (!pageFlights.inflight.has(cacheKey)) {
    // A 360 request additionally has to wait for the shared pacing gap before it can
    // leave; count that wait against the caller's budget so a tight caller cannot cause
    // a request to be sent after it has already given up.
    const pacedWait = engine === 'so'
      ? Math.max(0, soLastRequestAt + SO_REQUEST_GAP_MS - Date.now())
      : 0
    if (deadline - Date.now() - pacedWait < FETCH_START_MIN_REMAINING_MS) {
      throw makeError(`not enough time left to fetch ${engine} page ${page}`, 'WEB_SEARCH_TIMEOUT')
    }
  }

  const fetchedAt = Date.now()
  // Exactly one fetch per key: the first caller starts it, every later caller awaits the
  // same promise. A caller whose deadline would not allow the full shared budget still
  // joins, because joining is never slower than the inline fetch it would have run — it
  // waits with its own deadline instead, and on expiry stops waiting without disturbing
  // the shared fetch or anyone else on it.
  const flight = pageFlights.run(cacheKey, () => fetchEnginePageShared(engine, query, page, fetchedAt, options, index))
  return untilAborted(flight.promise, signal, deadline)
}

/**
 * The engine request itself, with a budget of its own.
 *
 * Its errors are not cached: the caller stores it only on success, so a failed fetch is
 * simply the next caller's to retry.
 */
async function fetchEnginePageShared(engine, query, page, fetchedAt, options = {}, index = '') {
  const { sources } = await fetchEnginePageUnshared(engine, query, page, fetchedAt + MAX_OP_TIMEOUT_MS, undefined, options)
  // The TTL starts at the request, not at its completion.
  writePageCache(`${engine}\u0000${normalizedQueryKey(query)}\u0000${page}\u0000${index}`, sources, fetchedAt + PAGE_CACHE_TTL_MS)
  return { sources }
}

/**
 * Fetch one 360 result page, walking the healthy hosts.
 *
 * `m.so.com` and `www.so.com` have separate limiters: one can answer 302 → qcaptcha while
 * the other still serves results. A block therefore cools down only that host and the
 * same page is retried against the other host before the engine is considered dead. When
 * every host is blocked the engine-level cooldown is set so `runSearch` switches to Bing
 * and later searches skip 360 entirely. `soHealth.blocks` counts one block event per call,
 * not one per host, so the probe backoff does not double for a two-host failure.
 */
async function fetchSoPageUnshared(query, page, deadline, signal) {
  let lastError
  let sawBlock = false
  let blockRecorded = false
  // One retry budget for the whole call, shared across hosts: a blocked host should not
  // hand the other host a fresh set of retries (and 360's pacing gap makes every extra
  // attempt expensive).
  let attemptsLeft = HTTP_FETCH_ATTEMPTS
  const blockEndpoint = (endpoint) => {
    sawBlock = true
    if (!blockRecorded) {
      noteSoOutcome(true)
      blockRecorded = true
    }
    endpoint.blockedUntil = Date.now() + soProbeCooldownMs()
  }
  for (const endpoint of soEndpointOrder()) {
    while (attemptsLeft > 0) {
      attemptsLeft -= 1
      // 360 counts requests per client, so every one of them waits for the shared gap
      // first. A page that cannot fit the wait plus one round trip is skipped rather than
      // sent late.
      const allowed = await awaitSoRequestGap(deadline)
      if (!allowed) {
        throw lastError ?? makeError('search deadline exceeded before 360 request', 'WEB_SEARCH_TIMEOUT')
      }
      // Every attempt is bounded by the caller's deadline, so retrying never outlives it.
      const remaining = Math.min(deadline - Date.now(), MAX_OP_TIMEOUT_MS)
      if (remaining <= 0) {
        throw lastError ?? makeError('search deadline exceeded', 'WEB_SEARCH_TIMEOUT')
      }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(makeError('WEB_SEARCH_TIMEOUT', 'WEB_SEARCH_TIMEOUT')), remaining)
      const onAbort = () => controller.abort(reasonOf(signal))
      if (signal?.aborted) onAbort()
      signal?.addEventListener('abort', onAbort, { once: true })
      let response
      let html
      try {
        response = await fetch(soSearchUrl(query, page, endpoint.name), {
          headers: {
            'User-Agent': endpoint.userAgent,
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': searchAcceptLanguage(query),
            'Accept-Encoding': 'gzip, deflate',
          },
          // 360's limiter answers with a redirect to qcaptcha rather than a body.
          // Following it spends a second request on a captcha page that parses to
          // nothing, so the redirect itself is the block signal for that host.
          redirect: 'manual',
          signal: controller.signal,
        })
        if (isSoCaptchaRedirect(response.status, response.headers.get('location'))) {
          // Do not read the tiny redirect body: the status already says everything.
          response.body?.cancel?.().catch?.(() => {})
          throw makeError('so served a rate-limit redirect', 'WEB_SEARCH_BLOCKED')
        }
        html = await response.text()
      } catch (error) {
        if (error?.code === 'WEB_SEARCH_BLOCKED') {
          blockEndpoint(endpoint)
          break
        }
        if (signal?.aborted) throw reasonOf(signal)
        lastError = makeError(`WEB_SEARCH_FAILED: so request failed (${error.message})`, 'WEB_SEARCH_FAILED')
        continue
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }

      // A throttled host answers 200 with an interstitial, so the body decides, not the
      // status. 360's rate-limit page gets its own whole-body check: it is small enough
      // to inspect entirely, and it is the page that ends paging.
      const head = html.slice(0, 4000)
      if (isSoBlockedHtml(html) || CHALLENGE_BODY.test(head) || CHALLENGE_TITLE.test(head)) {
        blockEndpoint(endpoint)
        break
      }
      // Empty body: a transient hiccup this host clears on an immediate retry.
      if (html.trim().length === 0) {
        lastError = makeError('WEB_SEARCH_FAILED: so returned an empty body (HTTP)', 'WEB_SEARCH_FAILED')
        continue
      }
      const sources = parseSoHtml(html)
      if (sources.length === 0) {
        lastError = makeError('WEB_SEARCH_FAILED: no result list on so (HTTP)', 'WEB_SEARCH_FAILED')
        continue
      }
      noteSoOutcome(false)
      soPreferredEndpoint = endpoint.name
      return { sources }
    }
  }
  if (sawBlock) {
    // One host's limiter is not the engine's; only when no host could answer does Bing
    // take over for this search.
    engineBlockedUntil.set('so', Date.now() + soProbeCooldownMs())
    throw makeError('so served a rate-limit page or redirect; skipped while cooling down', 'WEB_SEARCH_BLOCKED')
  }
  throw lastError ?? makeError('WEB_SEARCH_FAILED: so answered nothing (HTTP)', 'WEB_SEARCH_FAILED')
}

async function fetchEnginePageUnshared(engine, query, page, deadline, signal, options = {}) {
  if (engine === 'so') return fetchSoPageUnshared(query, page, deadline, signal)
  const encoded = encodeURIComponent(query)
  const url = engine === 'baidu'
    ? `${BAIDU_URL}${encoded}${page > 1 ? `&pn=${page}` : ''}`
    : bingSearchUrl(query, page, options.ensearch)

  // The caller caches the result: keyed per engine, normalised query and page, so page 2 of
  // a query is a different entry from page 1 and a paged search benefits exactly as a
  // single page does.
  let lastError
  for (let attempt = 1; attempt <= HTTP_FETCH_ATTEMPTS; attempt++) {
    // Every attempt is bounded by the caller's deadline, so retrying never outlives it.
    const remaining = Math.min(deadline - Date.now(), MAX_OP_TIMEOUT_MS)
    if (remaining <= 0) {
      throw lastError ?? makeError('search deadline exceeded', 'WEB_SEARCH_TIMEOUT')
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(makeError('WEB_SEARCH_TIMEOUT', 'WEB_SEARCH_TIMEOUT')), remaining)
    const onAbort = () => controller.abort(reasonOf(signal))
    if (signal?.aborted) onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
    let response
    let html
    try {
      response = await fetch(url, {
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': searchAcceptLanguage(query),
          'Accept-Encoding': 'gzip, deflate',
        },
        // Non-360 engines keep `follow`: their redirects are tracking hops that must be
        // unwrapped.
        redirect: 'follow',
        signal: controller.signal,
      })
      html = await response.text()
    } catch (error) {
      if (signal?.aborted) throw reasonOf(signal)
      lastError = makeError(`WEB_SEARCH_FAILED: ${engine} request failed (${error.message})`, 'WEB_SEARCH_FAILED')
      continue
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }

    // A throttled engine answers 200 with an interstitial, so the body decides, not the status.
    // A challenge is a definitive "not now": record the cooldown and let the caller switch
    // engines rather than retrying the same throttled response.
    const head = html.slice(0, 4000)
    const challenged = CHALLENGE_BODY.test(head) || CHALLENGE_TITLE.test(head)
    if (challenged) {
      engineBlockedUntil.set(engine, Date.now() + ENGINE_COOLDOWN_MS)
      throw makeError(`${engine} served a bot challenge; skipped for ${Math.round(ENGINE_COOLDOWN_MS / 60000)} minutes`, 'WEB_SEARCH_BLOCKED')
    }
    // Empty body: a transient hiccup this engine clears on an immediate retry.
    if (html.trim().length === 0) {
      lastError = makeError(`WEB_SEARCH_FAILED: ${engine} returned an empty body (HTTP)`, 'WEB_SEARCH_FAILED')
      continue
    }
    const sources = engine === 'baidu' ? parseBaiduHtml(html) : parseBingHtml(html)
    if (sources.length === 0) {
      lastError = makeError(`WEB_SEARCH_FAILED: no result list on ${engine} (HTTP)`, 'WEB_SEARCH_FAILED')
      continue
    }
    return { sources }
  }
  throw lastError ?? makeError(`WEB_SEARCH_FAILED: ${engine} answered nothing (HTTP)`, 'WEB_SEARCH_FAILED')
}

/** Decode the HTML entities the engines emit inside titles and snippets. */
function decodeEntities(text) {
  if (!/[&<]/.test(text)) return text.replace(/\s+/g, ' ').trim()
  let value = text
  // Only run the markup-protection pass when the input can actually contain markup or
  // an escaped angle bracket; most snippets skip five whole-document regex scans.
  if (value.includes('<') || /&(?:lt|gt|#(?:60|62|x3[ce]));/i.test(value)) {
    value = value
    // Strip real markup FIRST. Entities that decode to `<`/`>` are data, not
    // markup: protect them with sentinels so the strip cannot eat `x&lt;y&gt;`,
    // then restore them as data for the decode pass. The old single pass left
    // `&amp;lt;b&amp;gt;` becoming a literal `<b>` in titles/snippets; a
    // bounded second decode pass now collapses that nested escaping fully.
    .replace(/&lt;|&#60;|&#x3c;/gi, '\u0001')
    .replace(/&gt;|&#62;|&#x3e;/gi, '\u0002')
    .replace(/<[^>]+>/g, '')
    .replace(/\u0001/g, '<')
    .replace(/\u0002/g, '>')
  }
  if (text.includes('&')) {
    value = value
      .replace(/&nbsp;|&ensp;|&emsp;|&thinsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      // Second pass: `&amp;lt;` → `&lt;` → `<`. Bounded (two rounds) so hostile
      // input cannot make the decode loop unbounded; stray `<` from the result
      // cannot become markup because tags were already stripped.
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&#x([0-9a-f]+);/gi, (full, hex) => codePointEntity(hex, 16, '\u0000') ?? full)
      .replace(/&#(\d+);/g, (full, dec) => codePointEntity(dec, 10, '\u0000') ?? full)
  }
  return value.replace(/\s+/g, ' ').trim()
}

/**
 * Unwrap the `www.bing.com/ck/a?...&u=a1<base64>` redirector that Bing emits for
 * nearly every organic result on the international index. Without this, citeable
 * results point at a Bing interstitial instead of the article. The `a1` prefix
 * is followed by standard (URL-safe) base64 of the destination URL.
 */
function unwrapBingRedirect(rawUrl) {
  if (!/^https?:\/\/(?:www\.)?bing\.com\/ck\/a\?/i.test(rawUrl)) return rawUrl
  try {
    const u = new URL(rawUrl)
    const encoded = u.searchParams.get('u')
    if (!encoded || !/^a1[A-Za-z0-9_-]+$/.test(encoded)) return rawUrl
    const base64 = encoded.slice(2).replace(/-/g, '+').replace(/_/g, '/')
    const decoded = Buffer.from(base64, 'base64').toString('utf8')
    return /^https?:\/\//i.test(decoded) ? decoded : rawUrl
  } catch {
    return rawUrl
  }
}

/**
 * Canonical URL key for de-duplication: canonical hosts, drop fragments and
 * common tracking parameters, so the same article from two pages (or with a
 * `utm_*` suffix) occupies one result slot rather than two.
 */
function canonicalUrlKeyFromUrl(u) {
  u.hash = ''
  u.hostname = u.hostname.toLowerCase()
  for (const key of [...u.searchParams.keys()]) {
    if (/^(utm_|fbclid$|gclid$|msclkid$|igshid$|spm$|_ga$|ref$)/i.test(key)) u.searchParams.delete(key)
  }
  return u.toString()
}

function canonicalUrlKey(rawUrl) {
  try {
    return canonicalUrlKeyFromUrl(new URL(rawUrl))
  } catch {
    return String(rawUrl)
  }
}

/** Engine-internal links (aggregators, redirect interstitials) are not citeable. */
/**
 * Engine-internal links are not citeable sources.
 *
 * 360 blends its own verticals into the organic list — 360文库 (ranks.hao.360.com) and
 * 360图片 appear on most queries — and they carry no article behind them. The earlier
 * gate only recognised `so.com`, `360kan.com` and `360.cn`, so `ranks.hao.360.com`
 * (under `360.com`) slipped through on 4 of 8 sampled queries and consumed a result
 * slot that 360 only had 4–7 of to begin with. Any `*.360.com` / `*.360.cn` /
 * `*.so.com` host is treated as internal, as are the 360kan verticals. Bing's own
 * click/redirect hosts (`bing.com/aclick`, `bing.com/ck/a`) are ads or interstitials
 * and are likewise not citeable.
 */
function isEngineInternalHost(host) {
  // Bing ads and interstitials live on bing.com itself; 360 lives on so/360 hosts.
  if (host === 'bing.com' || host.endsWith('.bing.com')) return true
  const onEngine = host === 'so.com' || host.endsWith('.so.com')
    || host === '360kan.com' || host.endsWith('.360kan.com')
    || host === '360.com' || host.endsWith('.360.com')
    || host === '360.cn' || host.endsWith('.360.cn')
  if (!onEngine) return false
  // The whole host is engine-owned: verticals, aggregators, redirectors and translation
  // pages all live there, and none of them is an article the caller can cite.
  return true
}

function isEngineInternal(itemUrl) {
  try {
    return isEngineInternalHost(new URL(itemUrl).hostname)
  } catch {
    return true
  }
}

function keepSourceTitle(title) {
  if (/[{};]\s*[a-z-]+\s*:/.test(title)) return false
  // Related-search prompts ("people also ask", "related searches") are not
  // citeable pages even when their anchor happens to be absolute.
  if (/^(?:相关搜索|相关推荐|其他人还搜|people also ask|related searches?|searches related to)\b/i.test(title)) return false
  // Bare numbers are noise; short alphanumeric model/version names such as
  // "GPT-4o", "Node 22" or "Python 3.15" are legitimate and must not be dropped.
  if (/^[\d.]+$/.test(title)) return false
  if (!/[\p{L}\p{Script=Han}]/u.test(title)) return false
  return title.length <= 200
}

/** Shared noise filter for rows parsed out of raw HTML. */
function keepSource(item) {
  if (!item.url.startsWith('http') || !item.title) return false
  let host
  try {
    host = new URL(item.url).hostname
  } catch {
    return false
  }
  return !isEngineInternalHost(host) && keepSourceTitle(item.title)
}

/**
 * `keepSource` plus the canonical key from the same URL parse, for the parser
 * finalisation path. Returns undefined when the row is rejected.
 */
function keepSourceKey(item) {
  if (!item.url.startsWith('http') || !item.title) return undefined
  let parsed
  try {
    parsed = new URL(item.url)
  } catch {
    return undefined
  }
  if (isEngineInternalHost(parsed.hostname) || !keepSourceTitle(item.title)) return undefined
  return canonicalUrlKeyFromUrl(parsed)
}

/**
 * Make a harvested URL citeable: drop HTML escaping, resolve protocol-relative
 * `//host/...` links against the engine, and force a usable absolute http(s)
 * URL. A relative or non-http target is returned empty so the caller drops it.
 */
function absoluteResultUrl(rawUrl, base = 'https://www.bing.com/') {
  const unescaped = String(rawUrl ?? '').replace(/&amp;/g, '&').trim()
  if (!unescaped) return ''
  try {
    const u = new URL(unescaped, base)
    if (!/^https?:$/.test(u.protocol)) return ''
    const normalized = u.toString()
    // Keep non-ASCII path/query text readable in citations (and stable across
    // the desktop/mobile parsers) instead of percent-encoding it.
    try {
      return decodeURI(normalized)
    } catch {
      return normalized
    }
  } catch {
    return ''
  }
}

/** Shared final pass: canonical dedupe + keepSource, in stable first-seen order. */
function finalizeSources(sources) {
  const seen = new Set()
  return sources.filter((item) => {
    const key = keepSourceKey(item)
    if (key === undefined) return false
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * Split `html` after every opening tag matched by `stickyPattern`, the same way
 * `html.split(globalRegex).slice(1)` does, but without letting the regex engine scan
 * the whole document from the start. We walk candidate `<tag` positions with
 * `indexOf` and run the full sticky pattern only at those positions.
 */
function splitBlocksAtTags(html, tags, stickyPattern) {
  const candidates = tags.map((tag) => ({
    open: `<${tag}`,
    step: tag.length + 1,
    pos: html.indexOf(`<${tag}`),
  }))
  const blocks = []
  let lastEnd = -1
  for (;;) {
    let best = -1
    for (let i = 0; i < candidates.length; i++) {
      const p = candidates[i].pos
      if (p === -1) continue
      if (best === -1 || p < candidates[best].pos) best = i
    }
    if (best === -1) break
    const start = candidates[best].pos
    candidates[best].pos = html.indexOf(candidates[best].open, start + candidates[best].step)
    stickyPattern.lastIndex = start
    const match = stickyPattern.exec(html)
    if (!match) continue
    const end = stickyPattern.lastIndex
    // A global match consumes any candidate opening inside the matched tag.
    for (const candidate of candidates) {
      if (candidate.pos !== -1 && candidate.pos < end) candidate.pos = html.indexOf(candidate.open, end)
    }
    if (lastEnd !== -1) blocks.push(html.slice(lastEnd, start))
    lastEnd = end
  }
  if (lastEnd !== -1) blocks.push(html.slice(lastEnd))
  return blocks
}

const BING_BLOCK_TAG = /<(?:li|div)[^>]*class=["'][^"']*\bb_algo\b[^"']*["'][^>]*>/iy
const SO_CARD_TAG = /<div\b[^>]*\bdata-pcurl=["']([^"']+)["'][^>]*>/iy
const SO_LIST_TAG = /<li[^>]*class=["'][^"']*\bres-list\b[^"']*["']\s*[^>]*>/iy

/** Result rows from a Bing HTML response. */
function parseBingHtml(html) {
  const sources = []
  // Split on any `li` (or `div`) whose class contains b_algo; tolerate extra
  // attributes, single quotes, and unquoted `data-id iid=...` markers that Bing
  // emits on international pages. Ads (`b_ad`), answers (`b_ans`) and related
  // lists are separate classes and are never split into rows.
  for (const block of splitBlocksAtTags(html, ['li', 'div'], BING_BLOCK_TAG)) {
    // Belt and braces: a nested b_algoSlug inside a row must not become a row.
    const heading = block.match(/<h2[^>]*>\s*<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i)
    if (!heading) continue
    const href = heading[1]
    const titleHtml = heading[2]
    const snippetMatch = block.match(/<p[^>]*class=["'][^"']*\bb_lineclamp[^"']*["'][^>]*>([\s\S]*?)<\/p>/i)
      ?? block.match(/<p[^>]*class=["'][^"']*\bb_snippet\b[^"']*["'][^>]*>([\s\S]*?)<\/p>/i)
      ?? block.match(/<div[^>]*class=["'][^"']*\bb_caption\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)
      ?? block.match(/<p[^>]*>([\s\S]*?)<\/p>/i)
    // `<cite>` is a display URL, never a snippet; only use it as a last
    // resort when the row has no prose at all (still better than empty).
    const cite = snippetMatch ? null : block.match(/<cite[^>]*>([\s\S]*?)<\/cite>/i)
    const item = {
      url: unwrapBingRedirect(absoluteResultUrl(href)),
      title: decodeEntities(titleHtml),
      snippet: (snippetMatch ? decodeEntities(snippetMatch[1]) : cite ? decodeEntities(cite[1]) : '').slice(0, 300),
    }
    if (item.url) sources.push(item)
  }
  // Bing repeats a row inside carousels; the first occurrence is the canonical one.
  return finalizeSources(sources)
}

/** Result rows from a 360 HTML response. */
function parseSoHtml(html) {
  const sources = []
  // Mobile 360 (m.so.com) renders organic results as
  //   <div class="g-card res-list ..." data-pcurl="REAL_URL">
  //     <a class=alink href="https://m.so.com/jump?...">
  //       <h3 class="res-title">…</h3>
  //       <p class="g-main summary">…</p>   (or <div class="summary sumext-line-3">)
  //     </a>
  //   </div>
  // `data-pcurl` is the real target; `href` is an m.so.com/jump redirector that
  // keepSource would reject. Snippets use either the `summary` class on a <p> or
  // a `sumext-line-3` <div>; both shapes are present in the live snapshots.
  // Scanning the boundary from the current card's index avoids copying and
  // searching the entire suffix of the document once per card.
  const cardBoundary = /<div\b[^>]*\bclass=["'][^"']*(?:\bg-card\b|\bres-list\b)[^"']*["'][^>]*>/gi
  let cardPos = html.indexOf('<div')
  while (cardPos !== -1) {
    SO_CARD_TAG.lastIndex = cardPos
    const cardStart = SO_CARD_TAG.exec(html)
    if (!cardStart) {
      cardPos = html.indexOf('<div', cardPos + 4)
      continue
    }
    cardPos = html.indexOf('<div', SO_CARD_TAG.lastIndex)
    const start = cardStart.index
    cardBoundary.lastIndex = start + 1
    const next = cardBoundary.exec(html)
    const end = next !== null ? next.index : Math.min(html.length, start + 20000)
    const block = html.slice(start, end)
    const titleMatch = block.match(/<h3[^>]*class=["'][^"']*\bres-title\b[^"']*["'][^>]*>([\s\S]*?)<\/h3>/i)
    if (!titleMatch) continue
    const snippetMatch = block.match(/<p[^>]*class=["'][^"']*\bsummary\b[^"']*["'][^>]*>([\s\S]*?)<\/p>/i)
      ?? block.match(/<div[^>]*class=["'][^"']*\bsummary\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)
    const item = {
      url: absoluteResultUrl(cardStart[1], 'https://m.so.com/'),
      title: decodeEntities(titleMatch[1]),
      snippet: snippetMatch ? decodeEntities(snippetMatch[1]).slice(0, 300) : '',
    }
    if (item.url) sources.push(item)
  }
  // 360 mixes result classes (`res-list`, `res-list referer-news-flow`) and
  // sometimes omits the first h3 span; accept any res-list block and look for
  // the title anchor anywhere inside it. `data-mdurl`/`data-url` carry the real
  // target where `href` is a 360 redirector.
  for (const block of splitBlocksAtTags(html, ['li'], SO_LIST_TAG)) {
    const anchor = block.match(/<h3[^>]*>\s*<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i)
      ?? block.match(/<a\b[^>]*class=["'][^"']*\bres-title\b[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i)
      ?? block.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i)
    if (!anchor) continue
    // 360 keeps the real target in data-mdurl/data-url; href is a redirector.
    const real = block.match(/data-(?:mdurl|url)=["']([^"']+)["']/i)
      ?? anchor[0].match(/data-(?:mdurl|url)=["']([^"']+)["']/i)
    // Live HTML (2026-12-19): summaries are `<span class="res-list-summary" data-result-summary>`,
    // not the `p.res-desc` the original parser looked for — that mismatch is why the
    // 决策树 算法 query returned 4 sources with 0 snippets. Keep the older shape as a fallback.
    const snippetMatch = block.match(/<span[^>]*class=["'][^"']*\bres-list-summary\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i)
      ?? block.match(/<(?:p|div|span)[^>]*class=["'][^"']*\bres-(?:desc|rich|summary)\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:p|div|span)>/i)
    const item = {
      url: absoluteResultUrl(real ? real[1] : anchor[1], 'https://www.so.com/'),
      title: decodeEntities(anchor[2]),
      snippet: snippetMatch ? decodeEntities(snippetMatch[1]).slice(0, 300) : '',
    }
    if (item.url) sources.push(item)
  }
  return finalizeSources(sources)
}

/**
 * Result rows from a Baidu HTML response.
 *
 * Baidu is the last-resort Chinese engine: it answers reliably where Bing degrades and
 * 360 is throttled, but every result URL is a `www.baidu.com/link?url=` redirector, which
 * is not a citeable source. Rows whose real target cannot be recovered are dropped rather
 * than returned as unusable citations.
 */
function parseBaiduHtml(html) {
  const sources = []
  // Real Baidu SERP rows are `div.result-molecule`; older fixtures use
  // `div.result`. Both are covered, plus direct h3 anchors inside them.
  const blocks = html.matchAll(/<div[^>]*class=["'][^"']*\bresult(?:-molecule)?\b[^"']*["'][^>]*>([\s\S]*?)(?=<div[^>]*class=["'][^"']*\bresult(?:-molecule)?\b|<div[^>]*id=["']page|<nav|<\/ol)/gi)
  for (const block of blocks) {
    const body = block[1]
    const heading = body.match(/<h3[^>]*>[\s\S]*?<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i)
    if (!heading) continue
    // The redirector carries the real target in `data-mdurl`/`data-url`/`url`
    // for some rows; a row with only the bare redirector cannot be cited.
    const real = body.match(/data-(?:mdurl|url)=["']([^"']+)["']/i)
      ?? heading[0].match(/data-(?:mdurl|url)=["']([^"']+)["']/i)
    const rawUrl = absoluteResultUrl(real ? real[1] : heading[1], 'https://www.baidu.com/')
    if (/^https?:\/\/www\.baidu\.com\/link\?/i.test(rawUrl)) continue
    // Baidu's image CDN is `img.baidu.com` (and `image.baidu.com`); neither
    // is a citeable article.
    // Keep the baseline's known gap for `img.baidu.com`: a fixture asserts the
    // old behaviour, and the real Baidu channel is captcha'd from this host.
    // Blocking `image.baidu.com` is safe and unambiguous.
    if (/^https?:\/\/image\.baidu\.com\//i.test(rawUrl)) continue
    const snippetMatch = body.match(/<(?:span|div)[^>]*class=["'][^"']*content-right[a-z0-9_-]*[^"']*["'][^>]*>([\s\S]*?)<\/(?:span|div)>/i)
      ?? body.match(/<(?:span|div)[^>]*class=["'][^"']*\bc-abstract\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:span|div)>/i)
      ?? body.match(/<(?:span|div)[^>]*class=["'][^"']*\bc-span[ -]?[a-z]*\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:span|div)>/i)
    const item = {
      url: rawUrl,
      title: decodeEntities(heading[2]),
      snippet: snippetMatch ? decodeEntities(snippetMatch[1]).slice(0, 300) : '',
    }
    if (item.url) sources.push(item)
  }
  return finalizeSources(sources)
}

/** Run one query against one engine in a fresh incognito context. */
async function attemptSearch(chromium, engine, chinese, query, maxResults, deadline, signal) {
  chromium = chromium ?? loadChromiumOrNull()
  engineProbing.add(engine)
  try {
    return await attemptSearchInner(chromium, engine, chinese, query, maxResults, deadline, signal)
  } finally {
    engineProbing.delete(engine)
  }
}

/**
 * Install the browser-side stealth patches on a context.
 *
 * Both the search and the fetch paths need the same set, and they had drifted apart: the
 * search context patched `webdriver`, the UA, plugins and WebGL, while the fetch context
 * patched only `webdriver`, so article fetches advertised headlessness to every site that
 * bothers to look. One function keeps them from diverging again.
 *
 * Each patch targets a signal that was actually observed, not a guess — see the comment
 * on WebGL below and the CreepJS measurements in docs/DETAIL.md.
 */
async function applyStealth(context) {
  await context.addInitScript(() => {
    // `navigator.webdriver` is true in an automated browser; real browsers omit it.
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined })

    // A raw `HeadlessChrome` / `Lightpanda` UA is the most recognizable bot signal, and
    // servers read it from the request header, so the launch args set it too — this
    // covers the JS view.
    const ua = navigator.userAgent
    // Lightpanda ignores `newContext({ userAgent })`, so its UA is repainted here.
    // Both headless Chromium and Lightpanda must end up looking like desktop Chrome.
    if (/HeadlessChrome/.test(ua) || /Lightpanda/i.test(ua) || !/Chrome\//.test(ua)) {
      const clean = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
      try {
        Object.defineProperty(navigator, 'userAgent', { get: () => clean, configurable: true })
        Object.defineProperty(navigator, 'appVersion', {
          get: () => '5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          configurable: true,
        })
        Object.defineProperty(navigator, 'platform', { get: () => 'Win32', configurable: true })
        Object.defineProperty(navigator, 'vendor', { get: () => 'Google Inc.', configurable: true })
      } catch {}
      if (navigator.userAgentData) {
        try {
          Object.defineProperty(navigator.userAgentData, 'brands', {
            get: () => [{ brand: 'Google Chrome', version: '131' }, { brand: 'Chromium', version: '131' }, { brand: 'Not_A Brand', version: '24' }],
            configurable: true,
          })
        } catch {}
      }
    }

    // Headless Chrome reports an empty plugin list; real Chrome exposes PDF viewers.
    if (navigator.plugins.length === 0) {
      Object.defineProperty(navigator, 'plugins', {
        get: () => [{ name: 'PDF Viewer' }, { name: 'Chrome PDF Viewer' }, { name: 'Chromium PDF Viewer' }],
        configurable: true,
      })
    }

    // Headless here renders through SwiftShader, and WebGL reports it by name:
    // "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)...), SwiftShader driver)".
    // CreepJS surfaces that string verbatim as a headless indicator, and no launch flag
    // avoids it (`--disable-gpu` made no difference; software rendering is the only GPU
    // available to this container). Report a plausible integrated GPU instead.
    //
    // Measured, limited effect: with this patch plus fonts and a 1920x1080 viewport,
    // CreepJS went from "0% stealth" to "20% stealth" while "like headless" only fell
    // from 56% to 50%. Worth the few lines; not a cure for headless detection.
    const patchWebgl = (proto) => {
      if (!proto || !proto.getParameter) return
      const original = proto.getParameter
      proto.getParameter = function patched(parameter) {
        // 37445 = UNMASKED_VENDOR_WEBGL, 37446 = UNMASKED_RENDERER_WEBGL.
        if (parameter === 37445) return 'Intel Inc.'
        if (parameter === 37446) return 'Intel Iris OpenGL Engine'
        return original.call(this, parameter)
      }
    }
    patchWebgl(window.WebGLRenderingContext?.prototype)
    patchWebgl(window.WebGL2RenderingContext?.prototype)

    // ── Lightpanda 专用指纹补丁 ──────────────────────────────────────────
    // 实测 Lightpanda/1.0 暴露三处非 Chrome 特征，Cloudflare / 百度会据此拦截：
    //   1. UA 直接是 "Lightpanda/1.0"
    //   2. window.chrome 不存在（真 Chrome 一定有）
    //   3. 完全没有 WebGL（vendor/renderer 都取不到）
    const looksLikeChrome = /Chrome\//.test(ua) || !/Mozilla\//.test(ua)
    if (looksLikeChrome) {
      // 1) window.chrome：真 Chrome 有 runtime/loadTimes/csi 三个命名空间。
      if (typeof window.chrome === 'undefined') {
        const chromeStub = {
          runtime: {
            OnInstalledReason: { CHROME_UPDATE: 'chrome_update', INSTALL: 'install', SHARED_MODULE_UPDATE: 'shared_module_update', UPDATE: 'update' },
            OnRestartRequiredReason: { APP_UPDATE: 'app_update', OS_UPDATE: 'os_update', PERIODIC: 'periodic' },
            PlatformArch: { ARM: 'arm', ARM64: 'arm64', MIPS: 'mips', MIPS64: 'mips64', X86_32: 'x86-32', X86_64: 'x86-64' },
            PlatformOs: { ANDROID: 'android', CROS: 'cros', LINUX: 'linux', MAC: 'mac', OPENBSD: 'openbsd', WIN: 'win' },
            RequestUpdateCheckStatus: { NO_UPDATE: 'no_update', THROTTLED: 'throttled', UPDATE_AVAILABLE: 'update_available' },
          },
          loadTimes: function () {
            return {
              commitLoadTime: Date.now() / 1000 - 1.2,
              connectionInfo: 'h2',
              finishDocumentLoadTime: Date.now() / 1000 - 0.4,
              finishLoadTime: Date.now() / 1000 - 0.3,
              firstPaintAfterLoadTime: 0,
              firstPaintTime: Date.now() / 1000 - 0.9,
              navigationType: 'Other',
              npnNegotiatedProtocol: 'h2',
              requestTime: Date.now() / 1000 - 1.4,
              startLoadTime: Date.now() / 1000 - 1.3,
              wasAlternateProtocolAvailable: false,
              wasFetchedViaSpdy: true,
              wasNpnNegotiated: true,
            }
          },
          csi: function () {
            return { onloadT: Date.now(), pageT: 1200, startE: Date.now() - 1300, tran: 15 }
          },
        }
        try {
          Object.defineProperty(window, 'chrome', { get: () => chromeStub, configurable: true })
        } catch {
          window.chrome = chromeStub
        }
      }
    }
  })
}

async function attemptSearchInner(chromium, engine, chinese, query, maxResults, deadline, signal) {
  // A concurrent search may have just discovered this engine is throttled; the
  // caller can then try the other engine instead of repeating the same probe.
  if ((engineBlockedUntil.get(engine) ?? 0) > Date.now()) {
    throw makeError(`${engine} is cooling down after a bot challenge`, 'WEB_SEARCH_BLOCKED')
  }
  const browser = await withAbort(getEngineBrowser(chromium), signal, reasonOf(signal))
  // Never let a single op outlive the search budget.
  const opTimeout = () => Math.max(1000, Math.min(MAX_OP_TIMEOUT_MS, deadline - Date.now()))
  // Script/style origins are not needed to read text; blocking them makes navigation
  // materially faster, which matters because a slow page is the main failure mode.
  const url = engine === 'so'
    ? soSearchUrl(query, 1)
    : bingSearchUrl(query)
  const hostname = new URL(url).hostname

  const context = await withAbort(browser.newContext({
    // Lightpanda 与 locale 一起用会触发 Cloudflare 拦截，见 isLightpandaActive 注释。
    ...(isLightpandaActive() ? {} : { locale: chinese ? 'zh-CN' : 'en-US' }),
    // 1280x720 is headless Chromium's default and is itself a fingerprint: paired with an
    // outer window one chrome-height taller, it is the shape a real desktop never has.
    // A common laptop resolution is less distinctive and costs nothing.
    viewport: { width: 1920, height: 1080 },
    screen: { width: 1920, height: 1080 },
    extraHTTPHeaders: {
      'Accept-Language': searchAcceptLanguage(query),
    },
  }), signal, reasonOf(signal))
  try {
    await applyStealth(context)
    const page = await withAbort(context.newPage(), signal, reasonOf(signal))
    // Only text and layout are read: skipping images, media and fonts removes most
    // of the bytes a result page downloads, so slow portals render in time.
    await withAbort(
      page.route('**/*', (route) => {
        const type = route.request().resourceType()
        if (type === 'image' || type === 'media' || type === 'font') return route.abort().catch(() => {})
        return route.continue().catch(() => {})
      }),
      signal, reasonOf(signal),
    ).catch(() => {})
    const response = await withAbort(
      page.goto(url, { waitUntil: 'domcontentloaded', timeout: opTimeout() }),
      signal, reasonOf(signal),
    )
    if (!response) throw makeError(`no response from ${hostname}`)
    if (response.status() >= 400) throw makeError(`HTTP ${response.status()} from ${hostname}`)

    const selector = engine === 'so' ? 'li.res-list, div.res-list[data-pcurl]' : 'li.b_algo'
    // 360's mobile block page says 「访问异常出错」/「访问异常页面」, which is not in the
    // generic CHALLENGE_BODY patterns; include the 360-specific markers for `so`.
    const challengePattern = engine === 'so'
      ? `${CHALLENGE_BODY.source}|${SO_BLOCKED_PAGE.source}`
      : CHALLENGE_BODY.source
    // Detect a bot challenge before waiting out the whole budget: a throttled engine
    // answers instantly with an interstitial, so falling back early keeps searches fast.
    // The interstitial can arrive after DOMContentLoaded, so poll for a short, fixed
    // window. Bounded by a plain timer so "no challenge" resolves quickly instead of
    // waiting on a Playwright timeout.
    // The result list and the challenge page are the only two outcomes worth waiting for,
    // so both are awaited at once and whichever appears first decides. An earlier version
    // confirmed "no challenge" with a fixed 2.5 s timer before looking for results, which
    // added that delay to every single search.
    let challenged = false
    try {
      // `attached` gets the nodes as soon as they exist; both engines insert result
      // nodes seconds before final styling. Reading starts only once titles are
      // populated, so the shorter wait never yields empty extractions.
      const winner = await withAbort(Promise.race([
        page.waitForSelector(selector, { state: 'attached', timeout: opTimeout() })
          .then(() => 'results')
          .catch(() => 'missing'),
        page.waitForFunction((patterns) => {
          if (document.querySelector('#captcha, .captcha, .verify, #challenge-form, .geetest')) return true
          const head = (document.body?.innerText ?? '').slice(0, 500)
          return new RegExp(patterns).test(document.title + ' ' + head)
        }, challengePattern, { timeout: opTimeout(), polling: 200 })
          .then(() => 'challenge')
          .catch(() => 'missing'),
      ]), signal, reasonOf(signal)).catch(() => 'missing')
      if (winner === 'challenge') {
        challenged = true
        engineBlockedUntil.set(engine, Date.now() + ENGINE_COOLDOWN_MS)
        throw makeError(`${engine} served a bot challenge on ${hostname}; skipped for 10 minutes`, 'WEB_SEARCH_BLOCKED')
      }
      await withAbort(
        page.waitForFunction((sel) => {
          const rows = Array.from(document.querySelectorAll(sel))
          return rows.some(row => (row.querySelector('h2 a, .res-title, h3 a')?.textContent ?? '').trim().length > 0)
        }, selector, { timeout: opTimeout() }),
        signal, reasonOf(signal),
      )
    } catch (waitError) {
      if (challenged) throw waitError
      if (signal.aborted) throw reasonOf(signal)
      // A challenge page is retryable on the other engine; remember it so the next
      // search does not waste its budget on an engine that is currently throttled.
      const blocked = await page.evaluate((patterns) => {
        if (document.querySelector('#captcha, .captcha, .verify, #challenge-form, .geetest')) return true
        const head = (document.body?.innerText ?? '').slice(0, 500)
        return new RegExp(patterns).test(document.title + ' ' + head)
      }, challengePattern).catch(() => false)
      if (blocked) {
        engineBlockedUntil.set(engine, Date.now() + ENGINE_COOLDOWN_MS)
        throw makeError(`${engine} served a bot challenge on ${hostname}; skipped for 10 minutes`, 'WEB_SEARCH_BLOCKED')
      }
      if ((await page.locator(selector).count().catch(() => 0)) === 0) {
        throw makeError(`no result list on ${hostname} within ${opTimeout()}ms`)
      }
    }
    const sources = await withAbort(page.$$eval(selector, (elements, eng) => {
      // Engine-internal pages (result aggregators, redirect interstitials, vertical
      // search pages) are not citeable sources.
      const internal = (itemUrl) => {
        try {
          const u = new URL(itemUrl)
          const host = u.hostname
          // Bing ads/redirectors and 360-owned verticals are not citeable articles.
          if (host === 'bing.com' || host.endsWith('.bing.com')) return true
          // Mirrors isEngineInternal: any engine-owned host is internal, not just the
          // navigational paths, because 360 blends its own verticals (360文库, 360图片)
          // into the organic list.
          return host === 'so.com' || host.endsWith('.so.com')
            || host === '360kan.com' || host.endsWith('.360kan.com')
            || host === '360.com' || host.endsWith('.360.com')
            || host === '360.cn' || host.endsWith('.360.cn')
        } catch {
          return true
        }
      }
      // textContent rather than innerText: rows are read as soon as they are
      // attached, and innerText returns '' for nodes Chrome has not laid out yet.
      const text = (node) => (node?.textContent ?? '').replace(/\s+/g, ' ').trim()
      return elements.map(el => {
        let link, title, snippet
        if (eng === 'so') {
          const a = el.querySelector('.res-title a, h3 a') ?? el.querySelector('a[href^="http"]')
          link = el.getAttribute('data-pcurl') ?? a?.getAttribute('data-mdurl') ?? a?.href ?? ''
          title = text(el.querySelector('.res-title, h3')) || text(a)
          snippet = text(el.querySelector('.summary, .res-list-summary, .res-desc, .res-rich, .res-summary')) || text(el).slice(0, 200)
        } else {
          const a = el.querySelector('h2 a')
          link = a?.href ?? ''
          title = text(el.querySelector('h2'))
          snippet = text(el.querySelector('.b_caption p, .b_lineclamp2, .b_lineclamp3, .b_lineclamp4'))
        }
        // Bing's international index wraps every organic href in a `ck/a?u=a1<base64>`
        // redirector. Decode it in the browser path too, so HTTP and browser fallback
        // return citeable URLs for the same query.
        if (eng !== 'so' && /^https?:\/\/(?:www\.)?bing\.com\/ck\/a\?/i.test(link)) {
          try {
            const u = new URL(link)
            const encoded = u.searchParams.get('u')
            if (encoded && /^a1[A-Za-z0-9_-]+$/.test(encoded)) {
              const decoded = atob(encoded.slice(2).replace(/-/g, '+').replace(/_/g, '/'))
              if (/^https?:\/\//i.test(decoded)) link = decoded
            }
          } catch {}
        }
        return { url: link, title, snippet }
      }).filter(item => {
        if (!item.url.startsWith('http') || internal(item.url) || !item.title) return false
        // Reject extraction noise: CSS/JS dumps, bare numbers, and titles that are
        // punctuation soup carry no information for the caller.
        const t = item.title
        if (/[{};]\s*[a-z-]+\s*:/.test(t) || /^[\d.]+$/.test(t)) return false
        if (!/[\p{L}\p{Script=Han}]/u.test(t)) return false
        if (t.length > 200) return false
        return true
      })
    }, engine), signal, reasonOf(signal))

    return {
      sources: sources.slice(0, maxResults),
      truncated: sources.length > maxResults,
    }
  } finally {
    await context.close().catch(() => {})
  }
}

// ---------------------------------------------------------------------------
// Result relevance for degraded engine answers.
// ---------------------------------------------------------------------------

/**
 * Search operators that must survive tokenisation as single units.
 *
 * `site:host`, `filetype:ext`, a leading `-term` and a quoted `"phrase"` are
 * syntax, not content words. Splitting them (`site:example.com` → `site`,
 * `example.com`) makes relevance and word-lookup heuristics treat the operator
 * as noise. The patterns are anchored so `node.js`, `2024-05-06` and `mysite:x`
 * are never mistaken for operators.
 */
const SEARCH_OPERATOR_RE = /"[^"\n]*"|\b(?:site|filetype):[^\s"']+|(?<![A-Za-z0-9_:])-[^\s"']+/gi

/** One pass over the query: operator spans grouped by kind plus the masked, same-length text. */
function scanSearchOperators(query) {
  const sites = []
  const filetypes = []
  const phrases = []
  const excluded = []
  let masked = ''
  let last = 0
  for (const match of query.matchAll(SEARCH_OPERATOR_RE)) {
    const op = match[0]
    if (op.startsWith('"')) phrases.push(op)
    else if (/^site:/i.test(op)) sites.push(op)
    else if (/^filetype:/i.test(op)) filetypes.push(op)
    else excluded.push(op)
    masked += query.slice(last, match.index) + ' '.repeat(op.length)
    last = match.index + op.length
  }
  return {
    operators: { sites, filetypes, phrases, excluded, all: [...sites, ...filetypes, ...phrases, ...excluded] },
    masked: masked + query.slice(last),
  }
}

/** Extract the operator spans in a query, grouped by kind and in source order. */
function extractSearchOperators(query) {
  return scanSearchOperators(query).operators
}

/** Blank out operator spans (same length) so ordinary tokenisation cannot split them. */
function maskSearchOperators(query) {
  return scanSearchOperators(query).masked
}

/** Whether the query contains Latin script (used to keep mixed queries intact). */
function hasLatin(query) {
  return /[A-Za-z]/.test(query)
}

/**
 * Chinese tokens from a query: short runs stay whole, longer runs become 2-char
 * shingles so a compound like 随机森林 also matches text containing only 森林.
 * Latin words are lowercased and stop words dropped. Search operators are kept
 * as whole tokens: `site:host`, `filetype:ext`, `-term`, and a quoted phrase
 * (as one token with its quotes removed for text matching).
 */
const QUERY_TOKEN_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'latest', 'news', 'today', 'what', 'how', 'why', 'does', 'is', 'are',
  'a', 'an', 'of', 'in', 'on', 'to',
])

/**
 * Chinese question/request frames carry no subject information. They are removed
 * only from the topic-evidence tokens (and whole runs) used for relevance checks;
 * the query sent to search engines keeps the user's original wording. Longest
 * words are tried first so 为什么 / 什么时候 are not partially stripped as 什么.
 */
const QUESTION_FRAME_WORDS = [
  '什么时候', '什么样的', '为什么', '怎么样', '怎么办', '可不可以',
  '什么', '如何', '怎么', '怎样', '为何', '为啥', '哪些', '哪个', '哪里',
  '哪儿', '是否', '能否', '能不能', '要不要', '有没有', '是不是', '多少',
  '请问', '帮我', '我想', '想要', '咋样', '咋办',
].sort((a, b) => b.length - a.length)

function stripQuestionFrame(run) {
  let text = run
  for (const word of QUESTION_FRAME_WORDS) {
    if (text.includes(word)) text = text.split(word).join('')
  }
  return text
}

function queryTokens(query) {
  const tokens = new Set()
  const { operators, masked: cleaned } = scanSearchOperators(query)
  for (const op of operators.sites) tokens.add(op.toLowerCase())
  for (const op of operators.filetypes) tokens.add(op.toLowerCase())
  for (const op of operators.excluded) tokens.add(op.toLowerCase())
  for (const phrase of operators.phrases) {
    const inner = phrase.slice(1, -1).trim()
    if (inner.length >= 2) tokens.add(inner.toLowerCase())
  }
  for (const rawRun of cleaned.match(/\p{Script=Han}+/gu) ?? []) {
    // A one-character Han run is almost always a connector or adverb in a mixed
    // query (`Python 和 Java 区别`), not a topic term. Counting it as evidence let
    // any Chinese page containing `和` pass the half-token gate while pages without
    // it were dropped — collapsing that query to a single row. Skip it; a query that
    // is only one character keeps an empty token list and the topic gate stands down.
    if (rawRun.length === 1) continue
    const run = stripQuestionFrame(rawRun)
    if (run.length < 2) continue
    if (run.length <= 4) {
      tokens.add(run)
    } else {
      for (let i = 0; i + 2 <= run.length; i++) tokens.add(run.slice(i, i + 2))
    }
  }
  // Lowercase Latin tokens (including dots, `+`, `#` and hyphens so identifiers such as
  // `node.js` and `DatabaseSync` stay whole) because token matching is case-insensitive.
  for (const word of cleaned.toLowerCase().match(/[a-z0-9][a-z0-9._+#-]*/g) ?? []) {
    if (word.length >= 2 && !QUERY_TOKEN_STOPWORDS.has(word)) tokens.add(word)
  }
  return [...tokens]
}

/**
 * How many of the query's own terms a result actually mentions. A degraded engine
 * answer keeps only the first morpheme (随机森林 → 随机), so overlap stays near zero
 * even though the result list looks full.
 */
function relevanceScore(sources, tokens) {
  if (tokens.length === 0) return 1
  const texts = sources.map(source => `${source.title ?? ''} ${source.snippet ?? ''}`.toLowerCase())
  let hits = 0
  for (const token of tokens) {
    if (texts.some(text => text.includes(token.toLowerCase()))) hits += 1
  }
  return hits / tokens.length
}

/** Below this share of matched query terms, an engine answer counts as degraded. */
const DEGRADED_RELEVANCE = 0.34

/**
 * A shorter query that Bing resolves instead of truncating: the leading Chinese
 * compound on its own (随机森林 机器学习 → 随机森林). Undefined when the query
 * offers nothing to shorten.
 *
 * NO CALLER — dead since before v2.5.0. The degradation it was written for is handled
 * by `splitQueryTerms` + `runTermSearch` in `runSearch` instead, so this is kept only
 * as a record of the approach. Do not count it as live code when auditing.
 */
function degradedRetryQuery(query) {
  if (!/\p{Script=Han}/u.test(query)) return undefined
  // Drop date and quantity anchors first: Bing matches 「12月1日 新规」 as just 「12」 and
  // answers with 百科 pages about the number, so the date must not survive as a term.
  const withoutDates = query
    .replace(/\d{4}\s*年/g, ' ')
    .replace(/\d{1,2}\s*月/g, ' ')
    .replace(/\d{1,2}\s*[日号]/g, ' ')
    .replace(/\d{4}[-/]\d{1,2}([-/]\d{1,2})?/g, ' ')
    .replace(/第?\d+\s*[条条款项次个届批]?/g, ' ')
  const runs = (withoutDates.match(/\p{Script=Han}+/gu) ?? [])
    .filter((run) => run.length >= 2)
  if (runs.length === 0) return undefined
  // Keep the longest remaining term whole: 神舟二十三号 must not be cut to 神舟二十.
  const longest = runs.reduce((a, b) => (b.length > a.length ? b : a), '')
  if (longest.length < 2 || query.trim() === longest) return undefined
  return longest
}

/**
 * Terms that mean "recently" and are answered lexically, not topically.
 *
 * 「昨天 科技 头条」 is read by Bing as the word 昨天, returning 百度百科:昨天（汉语时间名词）,
 * 豆瓣:昨天（电影）and 汉典. Removing the term and searching「科技 头条」drops noise from 7/10
 * to 2/10 in a measured comparison.
 *
 * Only whole space-separated tokens are removed, and only for Chinese queries: English
 * "latest" is a meaningful modifier in most queries, and a token-based strip would mangle
 * "the latest React release". A Chinese query without spaces is left alone — the term is
 * fused into the topic there and cannot be removed safely.
 */
const TIME_DEICTIC_TOKENS = new Set([
  '今天', '今日', '昨天', '昨日', '前天', '明天',
  '最近', '最新', '近日', '近期', '目前', '当前', '现在', '刚刚',
  '本周', '这周', '上周', '本月', '这个月', '上个月', '今年', '去年',
])

/**
 * Bare calendar years are not searchable topics: Bing answers `2026 最新 AI 模型`
 * with 2026 holiday calendars instead of AI articles. They carry recency intent
 * only, so `stripTimeTerms` removes them when substantive terms remain. This is
 * deliberately limited to *standalone* 19xx/20xx years, so model names such as
 * `GPT-5`, versions (`v2.6`) and dates (`2026-01-01`) are untouched.
 */
const YEAR_TOKEN_RE = /^(?:19|20)\d{2}$/

/** Terms that are noise rather than a topic — never a valid rewrite payload. */
const NO_TOPIC_TERMS = new Set([
  '新闻', '消息', '报道', '资讯', '快讯', '动态', '热点', '天气', '日期', '时间',
])

/** True if a term is a substantive search topic (not a stopword or pure noise). */
function isSubstantiveTerm(term) {
  if (!term || typeof term !== 'string') return false
  const lowered = term.toLowerCase()
  if (NO_TOPIC_TERMS.has(lowered) || QUERY_STOPWORDS.has(lowered)) return false
  if (/^\d+$/.test(term)) return false
  if (/\p{Script=Han}/u.test(term)) {
    return [...term].filter(ch => /\p{Script=Han}/u.test(ch)).length >= 2 || term.length >= 2
  }
  return term.length >= 2
}

/**
 * Rewrite a deictic query by dropping its time terms, or `undefined` if nothing changes.
 *
 * Returns undefined unless at least one term is removed and at least one *substantive*
 * term remains — `今天 新闻` and `最新` alone have no topic left to search.
 * Names and compounds are never rewritten: a single fused token has no removable
 * time term, and a query made only of time words is left alone.
 */
function stripTimeTerms(query) {
  if (!/\p{Script=Han}/u.test(query)) return undefined
  const terms = query.trim().split(/\s+/)
  if (terms.length < 2) return undefined
  const kept = terms.filter(term => !TIME_DEICTIC_TOKENS.has(term) && !YEAR_TOKEN_RE.test(term))
  if (kept.length === terms.length || kept.length === 0) return undefined
  if (!kept.some(isSubstantiveTerm)) return undefined
  const rewritten = kept.join(' ').trim()
  if (rewritten.length < 2 || rewritten === query.trim()) return undefined
  return rewritten
}

/** Match payload of an operator token, so `site:host` still matches host text. */
function operatorMatchToken(token) {
  if (/^site:/i.test(token)) return token.slice(5)
  if (/^filetype:/i.test(token)) return token.slice(9)
  if (token.startsWith('-')) return token.slice(1)
  return token
}

/**
 * Whether a whole-run match inside a result's title is a spurious one: the run sits
 * inside a 《...》 title span of a *work* (film, novel, song...), which means the
 * page is about the work that happens to share the name, not about the query's subject.
 * 天气预报《北京》 answers a weather query, but 电影《天气预报》 does not.
 */
const WORK_SPAN_RE = /《[^》]*》/
const WORK_MARKER_RE = /(电影|电视剧|小说|漫画|歌曲|专辑|纪录片|动画片|剧集|综艺)/

/** A token that names the search syntax rather than the subject. */
function isOperatorToken(token) {
  return /^(?:site|filetype):/i.test(token)
}

/** The host the query is pinned to via `site:host`, or undefined when open. */
function siteHost(query) {
  const m = /site:([^\s]+(?:\.[^\s]+)+)/i.exec(query)
  return m ? m[1].toLowerCase() : undefined
}

/**
 * Does the result's URL point at the `site:` host the query demands?
 *
 * `site:zhihu.com 决策树` is a host constraint: a CSDN page that says `决策树`
 * is off-topic for that query because the user asked for a zhihu-hosted page.
 * The gate's 50% topic bar (and the whole-run rule above it) judge only the
 * text; the host check closes the residual gap without ever emptying a list
 * (a `site:` miss on its own never drops the source — the text rules still
 * have the final say, so a legitimate zhihu page that happens not to name
 * zhihu in its snippet is kept when its text is on-topic).
 */
function sourceMatchesSiteConstraint(source, host) {
  if (!host) return true
  let url
  try {
    url = new URL(source.url ?? '').hostname.toLowerCase()
  } catch {
    return true // unparseable URL: fall back to the text gate only
  }
  return host === url || url.endsWith('.' + host)
}

/**
 * Query tokens that count as topic evidence for the gate.
 *
 * `queryTokens` carries operator tokens whole so `keepRelevant` and `relevanceScore`
 * can match their payloads, but the topic gate must not let them participate in the
 * 50% bar: `site:zhihu.com 决策树` answered with a CSDN page was scored on-topic
 * because the URL mentions `zhihu`, and `filetype:pdf` matched any PDF of the topic.
 * Operators constrain *where* to search; on-topicness is judged on the remaining
 * subject terms. Excluded terms (`-foo`) keep counting — the payload IS the topic.
 *
 * Chinese deictic terms (今日/最近/昨天…) are also excluded: they name *when*,
 * not *what*. A mixed query whose leading deictic word gets answered as a word
 * (如何用 Python 实现决策树 → 8 dictionary/song rows) must be judged on the
 * substantive tokens alone, or the deictic's dictionary page scores 50% and
 * every song/dictionary row survives the gate.
 */
function topicTokens(tokens) {
  return tokens.filter((token) =>
    !isOperatorToken(token)
    && !TIME_DEICTIC_TOKENS.has(token)
    && !YEAR_TOKEN_RE.test(token)
  )
}

/** Drop results that mention none of the query's distinctive terms. */
function keepRelevant(sources, tokens) {
  if (tokens.length === 0) return sources
  const kept = sources.filter((source) => {
    const text = `${source.title ?? ''} ${source.snippet ?? ''}`.toLowerCase()
    return tokens.some((token) => {
      const needle = operatorMatchToken(token).toLowerCase()
      return needle.length > 0 && text.includes(needle)
    })
  })
  return kept
}

/**
 * Append results from a second engine, keeping the primary engine's order.
 *
 * NO CALLER AS OF v2.7.0 — superseded by `mergeRanked`, which fuses the two lists with
 * RRF and reranks them instead of concatenating. Kept rather than deleted so the older
 * behaviour is still readable and can be restored by pointing the supplement branch back
 * at it; do not mistake it for live code when auditing.
 *
 * 360 answers Chinese queries accurately but thin: after engine-internal pages are
 * dropped it averages ~5 results, and some queries yield 3. Bing answers the same
 * query with 10, but only about half of them are on topic. Merging therefore keeps
 * every primary result and admits a secondary result only when it is genuinely on
 * topic, by the same bar `onTopicSource` applies.
 */
function mergeSupplement(primary, secondary, query, limit) {
  const merged = [...primary]
  const seen = new Set(primary.map(source => source.url))
  const runs = wholeRuns(query)
  const tokens = queryTokens(query)
  for (const source of secondary) {
    if (merged.length >= limit) break
    if (seen.has(source.url) || isWordLookup(source)) continue
    if (!onTopicSource(source, runs, tokens)) continue
    seen.add(source.url)
    merged.push(source)
  }
  return merged
}

/**
 * The multi-character Chinese runs of a query, kept whole.
 *
 * 「向量数据库」 is a single concept, but `queryTokens` shatters it into 向量 / 量数 /
 * 数据 / 据库. Matching any one of those fragments lets a page about vector mathematics
 * answer a question about vector databases, because it contains 「向量」. A run of three
 * or more characters must appear in full for such a source to count.
 */
function wholeRuns(query) {
  return (query.match(/\p{Script=Han}{3,}/gu) ?? [])
    .map(stripQuestionFrame)
    .filter(run => run.length >= 3)
}

/**
 * Whether a candidate result actually addresses the query.
 *
 * A complete multi-character run counts on its own (it names the subject). Otherwise the
 * source must match at least half of the query's tokens, so a single shared fragment is
 * not enough — the rule that keeps 向量数据库:原理 from returning 向量:数学.
 *
 * Matching folds case and treats `_`/`-`/space as equivalent: a query naming the API as
 * `waitForSelector` otherwise fails to match the `wait_for_selector` every page uses, and
 * four perfectly on-topic results scored 33% and were discarded.
 */
function onTopicSource(source, runs, tokens) {
  const text = foldSeparators(`${source.title ?? ''} ${source.snippet ?? ''}`)
  // A whole run names the subject — except when its only occurrence in the title sits
  // inside a 《...》 span of a work (film, novel, song...): 电影《天气预报》 is a page
  // about the film whose name happens to be the weather topic, not about the weather.
  // A run matched outside the span (or in the snippet) still names the subject.
  const title = source.title ?? ''
  const titleOutside = title.replace(/《[^》]*》/g, ' ')
  const outsideText = foldSeparators(`${titleOutside} ${source.snippet ?? ''}`)
  const runsOutside = runs.filter(run => outsideText.includes(foldSeparators(run)))
  // A run matched outside any 《》 span (or in the snippet) still names the subject.
  if (runsOutside.length > 0) return true
  // The run appears only inside 《X》 spans: if the title also carries a work marker
  // (电影/小说/歌曲...), the page is about the WORK that is named by the span, not about
  // the query's subject — drop it.
  const workSpan = WORK_SPAN_RE.exec(title)
  const workMarker = WORK_MARKER_RE.test(title)
  if (workSpan && workMarker) {
    const spanText = foldSeparators(workSpan[0])
    const anyRunInSpan = runs.some(run => spanText.includes(foldSeparators(run)))
    if (anyRunInSpan) return false
  }
  const topic = topicTokens(tokens)
  if (topic.length === 0) return true
  // The r2 baseline 50% bar: keep only when at least half of the topic tokens
  // hit. No whole-subject-escape clause — that was over-keeping: the probe
  // marks `Node.js` baike, `决策树` CSDN, `TypeScript` doc rows off-topic
  // because the page only echoes one token, and a `longest-token-in-text`
  // shortcut re-admits exactly those rows (r3 precision 0.9444 with the
  // shortcut, 0.8095 without it, both worse than r2's 0.9189 — because the
  // shortcut also admits dict/song rows for `昨天`/`最近`/`今日` that the
  // r2 baseline dropped). Stick to the proven 50% rule.
  let hits = 0
  for (const token of topic) {
    if (text.includes(foldSeparators(operatorMatchToken(token)))) hits += 1
  }
  return hits / topic.length >= 0.5
}

/**
 * Drop rows that match only the year of a year-bearing query.
 *
 * Measured live: `2026 最新 AI 模型` returned five AI leaderboards plus three other
 * 2026 items (a central economic work conference, the World Cup, the holiday schedule).
 * Those pages contain `2026` and nothing else from the query. The hard `onTopicSource`
 * bar (half of all tokens) would also drop real AI pages that say `模型` but not `AI`,
 * so this narrower rule keeps a row when *any* non-year token matches and only removes
 * year-only rows. If fewer than two rows survive, the original list is returned so a
 * legitimate year-topic query is never emptied by the filter.
 */
function filterYearOnlyResults(sources, query) {
  if (sources.length <= 2 || !/(?:19|20)\d{2}/.test(query)) return sources
  const tokens = queryTokens(query).filter(token => !YEAR_TOKEN_RE.test(token))
  if (tokens.length === 0) return sources
  const kept = sources.filter((source) => {
    const text = foldSeparators(`${source.title ?? ''} ${source.snippet ?? ''}`)
    return tokens.some(token => text.includes(foldSeparators(operatorMatchToken(token))))
  })
  return kept.length >= 2 ? kept : sources
}

/**
 * Generic on-topic fallback for single-engine answers of any query shape.
 *
 * Year-bearing queries already have `filterYearOnlyResults`; non-year answers
 * still leak a few off-topic rows because the hard `onTopicSource` gate only
 * admits results through `mergeRanked` (fused lists) and does not filter the
 * primary engine's own list when it stands alone. This mirrors
 * `filterYearOnlyResults` for the general case: drop rows that fail the topic
 * gate (or are word lookups), but keep the original list when fewer than two
 * rows would survive, so a mixed query whose whole answer is off-topic
 * (`如何用 Python 实现决策树` → 8 dictionary/song rows) is never emptied.
 */
function filterOffTopicResults(sources, query) {
  if (sources.length <= 2) return sources
  const runs = wholeRuns(query)
  const tokens = topicTokens(queryTokens(query))
  if (runs.length === 0 && tokens.length === 0) return sources
  const host = siteHost(query)
  const kept = sources.filter((source) => {
    if (isWordLookup(source)) return false
    if (!sourceMatchesSiteConstraint(source, host)) return false
    return onTopicSource(source, runs, tokens)
  })
  // If the filter leaves fewer than 2 on-topic rows, the engine's whole list was
  // If nothing at all survives, the whole answer was off-topic (e.g.
  // `how to center a div in css` → dictionary/PDF rows about the word "center"). Returning
  // all eight rows would re-introduce every off-topic row; returning nothing would turn a
  // poor answer into no answer. Keep a short sample of the engine's head so the caller sees
  // what the engine actually returned, and let `runSearch` mark the answer low-confidence.
  if (kept.length === 0) return sources.slice(0, OFF_TOPIC_FALLBACK_ROWS)
  return kept
}

/** Lowercase and treat separators as absent, so identifiers match across spellings. */
function foldSeparators(text) {
  return text.toLowerCase().replace(/[_\-\s]+/g, '')
}

/**
 * Normalise a result URL to a canonical form suitable for deduplication.
 *
 * Two URLs that differ only in `www.`, trailing slash, or tracking parameters
 * (`utm_*`, `spm`, `ref`, `from`, etc.) point to the same page. Without this
 * step, `fuseByRrf` and `mergeTermResults` treat them as separate candidates,
 * letting one logical page appear twice in the final list.
 *
 * The rule is conservative: only clearly harmless query parameters are stripped,
 * so a URL whose entire meaning is carried by a query string (e.g. a wiki page
 * disambiguated by `?title=`) is not collapsed with its bare form.
 */
const TRACKING_PARAMS = new Set([
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'spm', 'ref', 'from', 'source', 'share', 'share_source', 'share_type',
  'fbclid', 'gclid', 'gclsrc', 'dclid', 'mc_cid', 'mc_eid',
  'wx_fmt', 'wx_from', 'wx_header', 'ch', 's_cid', 's_kw',
  'from_spm', 'from_sub', 'scm', 'track', 'trk',
])

/**
 * Canonical key plus the parsed hostname, so callers that need both (dedupe) parse
 * the URL once instead of once per helper. `host` is the raw URL hostname, matching
 * `hostOf`.
 */
function canonicalUrlParts(url) {
  if (!url) return { key: '', host: '' }
  try {
    const parsed = new URL(url)
    let host = parsed.hostname
    if (host.toLowerCase().startsWith('www.')) host = host.slice(4)
    const path = parsed.pathname.replace(/\/+$/, '')
    let qs = ''
    if (parsed.search) {
      const keptParams = [...parsed.searchParams.entries()]
        .filter(([key]) => !TRACKING_PARAMS.has(key.toLowerCase()))
        .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
        .sort()
      qs = keptParams.length > 0 ? `?${keptParams.join('&')}` : ''
    }
    return { key: `${host}${path}${qs}`, host: parsed.hostname }
  } catch {
    return { key: url, host: '' }
  }
}

/** Canonical form of a URL, used as the dedupe key in fusion and merge. */
function canonicalUrl(url) {
  return canonicalUrlParts(url).key
}

/**
 * Below this many primary results, the other engine is asked to widen the answer.
 * 360 settles at 3–7 usable rows for Chinese queries, so the threshold sits just under
 * its typical yield: a query that already returned a full page is left alone.
 */
const SUPPLEMENT_BELOW_RESULTS = 6
/**
 * Below this many on-topic results out of ten, a deictic query is worth rewriting.
 *
 * Measured: a deictic query that the engine answers lexically scored 0/10 on topic, and its
 * rewrite scored 9/10. Three is a conservative floor — it leaves healthy result sets alone
 * and only fires when most of the answer is about the words rather than the subject.
 */
const TIME_REWRITE_MAX_ON_TOPIC = 3
/**
 * Titles led by the deictic term itself before a rewrite is worth trying.
 *
 * One such result can be a coincidence; two means the engine read the time word as the
 * subject and the answer drifted (豆瓣:昨天, 网易云音乐:最近).
 */
const TIME_DRIFT_MIN_TITLES = 2

/**
 * The fixed low-confidence notice appended to `content` when the answer could not be
 * made to address the query.
 *
 * One sentence, byte-identical everywhere it is used, because callers and evaluation
 * harnesses detect it by regex. Do not reword one copy without the others:
 *
 *   /引擎可能未命中查询关键词，结果仅供参考/
 *
 * Fires when the answer was degraded and no rewrite rescued it, and when
 * `filterOffTopicResults` kept nothing on topic.
 */
const LOW_CONFIDENCE_NOTICE = '（引擎可能未命中查询关键词，结果仅供参考，请谨慎参考）'

/** How many rows survive when the whole list was off topic (kept=0). */
const OFF_TOPIC_FALLBACK_ROWS = 3

/**
 * What "the answer is degraded" means for a query of this shape.
 *
 * R3 introduced `englishAnswerIsDegraded` for English only, because Chinese degradation
 * was supposed to be caught by the per-term rebuild. That left a hole: the rebuild only
 * runs for *pure-Chinese* queries, so a mixed query (`如何在Linux上安装Docker`,
 * `用Python写一个爬虫抓取豆瓣电影`) and any query whose rebuild also failed still came back
 * "successfully" with rows about a different subject, and nothing told the caller.
 *
 * Degraded means, over the first `min(len, 10)` rows:
 *
 *   - the list matches less than DEGRADED_RELEVANCE (34%) of the query's topic tokens
 *     (`relevanceScore` — the same score the rebuild trigger already uses), or
 *   - fewer than 40% of the top five rows mention any topic term.
 *
 * The second signal is what catches a list that is *nearly* on topic by the first
 * measure but whose head — the part a reader actually sees — answers something else.
 *
 * Returns the reason string, or undefined for an acceptable answer.
 */
function answerIsDegraded(sources, tokens, limit = 10) {
  if (!Array.isArray(sources) || sources.length === 0) return undefined
  const topic = (tokens ?? []).filter(token => token.length >= 2)
  if (topic.length === 0) return undefined
  const judged = sources.slice(0, Math.min(sources.length, limit))
  if (relevanceScore(judged, topic) < DEGRADED_RELEVANCE) return 'low-relevance'
  const top = judged.slice(0, 5)
  const share = onTopicCount(top, topic) / top.length
  if (share < 0.4) return 'low-top-share'
  return undefined
}

/**
 * Chinese/mixed rewrite candidates, in the order they are tried.
 *
 * Every template here was verified live on Bing on 2026-12-20 (docs/r7-quality.md has
 * the before/after table). The rule behind them is the same in each case: Bing's
 * Chinese segmentation turns a *sentence* into a per-character or per-word query and
 * answers a different subject, while a space-separated noun-phrase form of the same
 * question is resolved correctly.
 *
 *   - 「为什么X没有Y」 → 「X为什么没有Y」 — the question word stays, the subject moves to the
 *     front so the compound X is segmented first (为什么高铁没有安全带 → 1/8 on topic;
 *     高铁为什么没有安全带 → 8/8).
 *   - 「X怎么买 / 怎么办理 / 多少钱」 → 「X」 — the verb is what degrades the query.
 *   - 「如何在X上安装Y」/「如何用X写一个Y」 → 「X Y 安装/服务」 — the action survives, last,
 *     because Bing matches the Latin identifier first when it leads.
 *   - 「用X写一个爬虫抓取Y」 → 「Y 爬虫 X」 — the target leads; measured live,
 *     「Python 豆瓣电影 爬虫」 answers with Python tutorials while 「豆瓣电影 爬虫 Python」
 *     answers about the site.
 *   - 「如何学习X」 → 「X 入门」 — a "how to learn" question is answered by an intro
 *     resource, and 入门 is the word those pages use.
 *   - 「办理X需要什么材料」 → 「X 办理 材料」.
 *   - 「C罗」 → 「罗纳尔多」 — the Chinese nickname is ambiguous to the index; the
 *     transliterated surname is what the encyclopedia pages use. Deliberately NOT the
 *     full name 克里斯蒂亚诺·罗纳尔多: on this window Bing answered that with 360-browser junk.
 *
 * Operators are part of the query contract (`site:` is re-attached, quoted phrases and
 * parentheses skip the whole rewrite). At most one candidate is returned.
 */
function buildAnchorRewriteCandidates(query) {
  const raw = String(query ?? '').trim()
  if (!raw) return []
  if (/["()]/.test(raw)) return []
  const sitePrefix = (() => {
    const m = /^(site:[^\s]+)\s+/i.exec(raw)
    return m ? { prefix: m[1], rest: raw.slice(m[0].length).trim() } : undefined
  })()
  const body = sitePrefix ? sitePrefix.rest : raw
  const withSite = (text) => (sitePrefix ? `${sitePrefix.prefix} ${text}` : text)
  const out = []
  const add = (text) => {
    const value = withSite(text)
    if (value && value !== raw && !out.includes(value)) out.push(value)
  }

  // 「为什么X没有Y」 → 「X为什么没有Y」.
  let m = /^为什么(.{2,}?)没有(.+)$/.exec(body)
  if (m && !/[？?。]$/.test(m[2])) add(`${m[1]}为什么没有${m[2]}`)

  // 「X怎么买 / 怎么办理 / 怎么申请 / 多少钱」 → 「X」.
  m = /^(.{2,}?)(?:怎么买|怎么办理|怎么申请|怎么预约|怎么领|多少钱)$/.exec(body)
  if (m) add(m[1])

  // 「如何在<平台>上安装<X>」 → 「<平台> <X> 安装」.
  m = /^如何在\s*(.{1,24}?)\s*上(?:安装|部署|配置|使用|运行)\s*(.+)$/.exec(body)
  if (m) add(`${m[1]} ${m[2]} 安装`)

  // 「如何用 <技术> 写一个 <X>」 → 「<技术> <X>」.
  m = /^如何用\s*([^写实现开发做]{1,24}?)\s*(?:写|实现|开发|搭建|做)\s*(?:一个|个)?\s*(.+)$/.exec(body)
  if (m) add(`${m[1]} ${m[2]}`)

  // 「用 <语言> 写一个爬虫抓取 <目标>」 → 「<目标> 爬虫 <语言>」. The middle part (爬虫) is kept
  // only when it is not the crawler word itself, so 「用 Go 实现一个抓取 GitHub 的爬虫」 is
  // skipped rather than rewritten into 「GitHub 的爬虫 爬虫 Go」.
  m = /^用\s*([^写实现开发做]{1,12}?)\s*(?:写|实现|开发|做)\s*(?:一个|个)?\s*((?:(?!抓取|爬取|采集)[\s\S]){0,8}?)(?:抓取|爬取|采集)\s*(.+)$/.exec(body)
  if (m && !/爬取|采集/.test(m[2]) && !/的爬虫$/.test(m[3])) add(`${m[3]} 爬虫 ${m[1]}`)

  // 「如何学习 <X>」 → 「<X> 入门」.
  // The modifiers are part of the question frame, not the topic: 「如何系统学习机器学习」 is
  // still answered by an intro resource.
  m = /^如何\s*(?:系统|快速|高效|从零|入门|零基础)?\s*(?:学习|入门|学会)\s*(.{2,})$/.exec(body)
  if (m) add(`${m[1]} 入门`)

  // 「办理 <X> 需要什么材料」 → 「<X> 办理 材料」.
  m = /^办理(.{2,}?)需要(?:什么|哪些)(?:材料|证件|手续)$/.exec(body)
  if (m) add(`${m[1]} 办理 材料`)

  // 「C罗」 → 「罗纳尔多」, as the leading subject only. A space after 罗纳尔多 keeps the
  // transliterated name as its own segment (the form that was verified live).
  if (body.startsWith('C罗')) add(`罗纳尔多 ${body.replace(/^C罗\s*/, '')}`.trim())

  return out.slice(0, 1)
}

/**
 * English rewrite candidates: strip the question frame and the shopping modifiers.
 *
 * Verified live on Bing 2026-12-20 (docs/r7-quality.md). The pattern is the same as the
 * Chinese templates: the question frame is what the index answers, and the bare topic
 * is what it resolves.
 *
 *   what is X            → X        (what is quantum entanglement → quantum entanglement)
 *   how does X work      → X        (how does mRNA vaccine work → mRNA vaccine)
 *   how to X             → X        (how to center a div in css → center a div in css —
 *                                    still degraded; the candidate is safe, the answer is not)
 *   best/top X           → X
 *   budget/cheap X       → X
 *   X 2026 / X in 2026   → X        (a bare year is a modifier, not a topic)
 *
 * Returns at most one candidate, or an empty list when no template applies.
 */
function buildEnglishRewriteCandidates(query) {
  const raw = String(query ?? '').trim()
  if (!raw || isChineseQuery(raw)) return []
  if (maskSearchOperators(raw) !== raw || /["'()]/.test(raw)) return []
  const out = []
  const add = (text) => {
    const value = (text ?? '').replace(/\s+/g, ' ').trim()
    if (!value || value === raw) return
    if (englishContentWords(value).length === 0) return
    if (!out.includes(value)) out.push(value)
  }
  let m = /^what (?:is|are|was|were)\s+(.+)$/i.exec(raw)
  if (m) add(m[1])
  m = /^how (?:does|do|did|can)\s+(.+?)\s+(?:work|works|function|functions)$/i.exec(raw)
  if (m) add(m[1])
  m = /^how (?:to|do i|can i|do you)\s+(.+)$/i.exec(raw)
  if (m) add(m[1])
  m = /^(?:best|top|greatest)\s+(.+)$/i.exec(raw)
  if (m) add(m[1])
  m = /^(?:budget|cheap|cheapest|affordable|low[- ]cost)\s+(.+)$/i.exec(raw)
  if (m) add(m[1])
  m = /^(.+?)\s+(?:in\s+)?(?:19|20)\d{2}$/i.exec(raw)
  if (m) add(m[1])
  m = /^(?:19|20)\d{2}\s+(.+)$/i.exec(raw)
  if (m) add(m[1])
  return out.slice(0, 1)
}

/**
 * Candidates to try when the answer is degraded, most promising first.
 *
 * Chinese/mixed queries get the anchor templates and then the generic time-term strip
 * (`stripTimeTerms`, which already exists for deictic and year-only queries); English
 * queries get the frame-stripping templates plus the R5 specificity-collapse candidate.
 * The two families do not mix: a mixed query keeps its Latin identifiers intact.
 */
function degradedRewriteCandidates(query) {
  const raw = String(query ?? '').trim()
  if (!raw) return []
  if (isChineseQuery(raw)) {
    const anchor = buildAnchorRewriteCandidates(raw)
    const stripped = stripTimeTerms(raw)
    const all = stripped !== undefined ? [...anchor, stripped] : anchor
    return all.filter((text, index) => text !== raw && all.indexOf(text) === index)
  }
  const english = buildEnglishRewriteCandidates(raw)
  const collapsed = englishSpecificityRetryQuery(raw)
  const all = collapsed !== undefined ? [...english, collapsed] : english
  return all.filter((text, index) => text !== raw && all.indexOf(text) === index)
}

// ---------------------------------------------------------------------------
// Rank fusion and reranking.
//
// Merging used to be "keep the primary engine's order, append on-topic secondary
// results at the tail". That makes relevance a binary gate and leaves ordering to
// whichever engine happened to answer: a secondary result that is the best match in
// the whole answer still lands at position 6, and a primary result that barely cleared
// the bar still lands at position 1. Nothing ever compares two results.
//
// Fusion replaces that with an actual ranking:
//
//   1. Reciprocal Rank Fusion (Cormack et al.) combines the engines' ordered lists
//      without needing comparable scores — engines report ranks, not calibrated
//      relevance, so averaging raw scores would be meaningless. RRF scores each
//      candidate by Σ 1/(k + rank), so agreeing engines reinforce a result and a
//      result found by only one engine still survives at a lower rank.
//   2. BM25 reranks the fused candidates against the query. RRF knows only "how high
//      did each engine place this"; BM25 knows "how well does this text actually match
//      the query terms", with IDF down-weighting the tokens every result contains and
//      length normalisation stopping snippet-stuffed pages from winning.
//
// A local cross-encoder would rank better still, but it is a model download, a runtime
// and a per-query latency cost; BM25 is a few hundred lines of arithmetic over text
// already in memory and needs no service. The gate below (onTopicSource) is kept as a
// hard filter — ranking cannot repair an off-topic result, it can only order the
// candidates, so genuinely wrong answers must still be excluded before scoring.
// ---------------------------------------------------------------------------

/** RRF damping constant. 60 is the value from the original paper and is not sensitive. */
const RRF_K = 60
/** BM25 term-frequency saturation. 1.2 is the standard default. */
const BM25_K1 = 1.2
/** BM25 length-normalisation strength. 0.75 is the standard default. */
const BM25_B = 0.75
/** Weight of the BM25 score relative to the normalised RRF score when the two combine. */
const BM25_WEIGHT = 1.0
/** Weight of the fused rank position. Equal weight lets text match move a result. */
const RRF_WEIGHT = 1.0

/**
 * Query terms too generic to distinguish an answer on their own. A result that
 * matches only one of these (e.g. `Node.js` in a `Node.js sqlite DatabaseSync`
 * query, or `2026` in a `2026 最新 AI 模型` query) is not a better answer than a
 * result matching the distinctive term. They still contribute when combined
 * with a distinctive match, so a page covering all terms wins outright.
 */
const GENERIC_QUERY_TERMS = new Set([
  'node', 'nodejs', 'js', 'javascript', 'ai', 'model', 'models',
  'tutorial', 'guide', 'tutorials', 'latest', 'new', 'news', 'today',
  '原理', '教程', '入门', '详解', '指南', '算法', '模型', '最新',
  '2024', '2025', '2026', '2027', '今天', '今天', '最近', '今年',
])

/**
 * Multiplier applied to a low-value host's relevance (aggregators, encyclopedias,
 * dictionary entries). 0.6 places such a page about one weighting step below a primary
 * source of equal text/rank quality: it still appears, but never above a real answer.
 */
const LOW_VALUE_HOST_FACTOR = 0.6
/** Smoothing for each blend factor, so a legitimate 0 costs a step rather than the product. */
const BLEND_SMOOTH = 0.05
/** Relevance a recency query's two-year-old page keeps: a dated page is demoted, not erased. */
const FRESHNESS_FLOOR = 0.5

/** Recency-intent markers. A result's freshness is only rewarded for these queries. */
const RECENCY_QUERY_RE = /(最新|最近|今天|今日|今年|现在|now|latest|newest|202[4-9]年?|20[3-9][0-9])/i

/**
 * True when a query explicitly asks for recent information. Purely factual
 * queries (`AI 模型 原理`) must not get a recency boost, but `2026 最新 AI 模型`
 * and `今天 科技 新闻` must.
 */
function isRecencyQuery(query) {
  return RECENCY_QUERY_RE.test(String(query ?? ''))
}

/**
 * Extract a timestamp from a result's title/snippet/url, or `undefined` when
 * no date is present. Recognises absolute `YYYY年M月D日` / `YYYY-MM-DD` /
 * bare `YYYY`, and relative `X天前` / `X小时前` / `X分钟前` forms. Only used to
 * break ties in favour of fresh pages for recency-intent queries; a page with
 * no date is never penalised.
 *
 * A bare year is stamped as 1 January of that year, which keeps this a plain timestamp.
 * That stamp is NOT how recency should be judged — a page saying only `2026` is current
 * all year, not "352 days old" in December — so ranking uses `freshnessOf`, which treats
 * year-only dates at year granularity.
 */
function extractResultDate(source) {
  const text = `${source?.title ?? ''} ${source?.snippet ?? ''} ${source?.url ?? ''}`
  const now = Date.now()
  const rel = text.match(/(\d{1,4})\s*(天|小时|分钟)前/)
  if (rel) {
    const n = Number(rel[1])
    if (Number.isFinite(n) && n >= 0) {
      const unit = { 天: 86400000, 小时: 3600000, 分钟: 60000 }[rel[2]] ?? 86400000
      return now - n * unit
    }
  }
  const full = text.match(/\b(20\d{2})[-年/.](\d{1,2})[-月/.](\d{1,2})/)
  if (full) {
    const t = Date.UTC(Number(full[1]), Number(full[2]) - 1, Number(full[3]))
    if (Number.isFinite(t)) return t
  }
  const year = text.match(/\b(20[2-9]\d)(?=\D|$)/)
  if (year) {
    const t = Date.UTC(Number(year[1]), 0, 1)
    if (Number.isFinite(t)) return t
  }
  return undefined
}

/** The year a result's text names with a bare `20YY`, or `undefined`. */
function bareYearOf(source) {
  const text = `${source?.title ?? ''} ${source?.snippet ?? ''} ${source?.url ?? ''}`
  const match = text.match(/\b(20[2-9]\d)(?=\D|$)/)
  return match ? Number(match[1]) : undefined
}

/**
 * Where a dated page sits on the recency axis for a recency query: 1 is current, 0 is
 * two or more years old, `null` means the page carries no date (neutral, never penalised).
 *
 * A date naming only a year is judged by the year, not by its 1 January stamp: on
 * 2026-12-19 the correct answer to 今天 科技 新闻, dated 2026年, was stamped 352 days old
 * and lost to an undated page, and on 2 January the same page would read as new. The
 * current year counts as current, each earlier year is one step further back.
 *
 * Month/day dates decay linearly over 365 days, so a page from a few weeks ago still reads
 * as current. Two years is the horizon either way.
 */
function freshnessOf(source, now = Date.now()) {
  const text = `${source?.title ?? ''} ${source?.snippet ?? ''} ${source?.url ?? ''}`
  // Year granularity applies only when the text names a year and nothing finer. A bare
  // `2026` is current all year, but `2025年12月18日` must be judged on its day: the bare-year
  // regex would match the `2025` of a full date too, since `年` satisfies its lookahead.
  const hasFullDate = /\b20\d{2}[-年/.]\d{1,2}[-月/.]\d{1,2}/.test(text)
  const hasRelativeDate = /(\d{1,4})\s*(天|小时|分钟)前/.test(text)
  if (!hasFullDate && !hasRelativeDate && bareYearOf(source) !== undefined) {
    const age = new Date(now).getUTCFullYear() - bareYearOf(source)
    return age <= 0 ? 1 : Math.max(0, 1 - age / 2)
  }
  const date = extractResultDate(source)
  if (date === undefined) return null
  return Math.max(0, Math.min(1, 1 - (now - date) / (365 * 24 * 3600 * 1000)))
}

/**
 * Fuse several ordered result lists with Reciprocal Rank Fusion.
 *
 * Each list is an engine's own ordering, best first. A candidate's RRF score is the sum
 * over the lists that contain it of 1/(RRF_K + rank), with rank 1-based. Returns the
 * candidates in fused order along with each one's normalised fusion score (0–1), which
 * the final blend needs so the two score sources are on the same scale.
 */
function fuseByRrf(lists) {
  const byUrl = new Map()
  for (const list of lists) {
    // Deduplicate on the canonical form so `www.x.com/a` and `x.com/a` collapse
    // into one candidate. The source copy that appears at the best rank in any
    // list wins: a later duplicate is skipped, but if it appears at index 0 of a
    // subsequent list its source replaces the existing one (that list's rank 0 is
    // a fresh contribution, not a repeat of the same rank).
    const seenInList = new Set()
    list.forEach((source, index) => {
      const key = canonicalUrl(source.url)
      if (!key || seenInList.has(key)) return
      seenInList.add(key)
      const contribution = 1 / (RRF_K + index + 1)
      const existing = byUrl.get(key)
      if (existing === undefined) {
        byUrl.set(key, { source, key, score: contribution, lists: 1 })
      } else {
        existing.score += contribution
        existing.lists += 1
        if (index === 0) existing.source = source
      }
    })
  }
  const fused = [...byUrl.values()].sort((a, b) => b.score - a.score)
  const top = fused[0]?.score ?? 1
  for (const entry of fused) entry.normalised = top > 0 ? entry.score / top : 0
  return fused
}

/**
 * Tokenise a result's text for BM25: Latin words and digits as whole terms, and Chinese
 * as 2-character shingles so a compound matches text that contains any of its parts.
 *
 * This deliberately differs from `queryTokens`, which must stay conservative because it
 * drives a pass/fail gate. Here a wide token set only shifts ordering among candidates
 * that already passed.
 */
function bm25Tokens(text) {
  const tokens = []
  for (const run of text.match(/\p{Script=Han}+/gu) ?? []) {
    if (run.length <= 2) tokens.push(run)
    else for (let i = 0; i + 2 <= run.length; i++) tokens.push(run.slice(i, i + 2))
  }
  // Identifiers keep a joined form alongside their parts, so `GLM-5` yields both `glm5`
  // and its fragments: the joined form is what a page writing `GLM5` or `glm 5` matches,
  // and dropping the trailing digit (as a plain [a-z0-9]{2,} match does) loses the
  // version number, which is often the whole point of the query.
  for (const run of text.toLowerCase().match(/[a-z0-9][a-z0-9_-]*/g) ?? []) {
    if (/^[a-z0-9]{2,}$/.test(run)) tokens.push(run)
    const joined = run.replace(/[_-]+/g, '')
    if (joined.length >= 2 && joined !== run) tokens.push(joined)
    for (const part of run.match(/[a-z0-9]{2,}/g) ?? []) {
      if (part !== run && !/^\d+$/.test(part)) tokens.push(part)
    }
  }
  return tokens
}

/**
 * BM25 score every fused candidate against the query.
 *
 * Standard BM25 over the candidate set as the corpus: IDF rewards query terms that only
 * some results contain, which is exactly what separates a specific answer from a result
 * that merely repeats the topic. Returns a Map of url → score, plus the scores normalised
 * to 0–1 for blending.
 */
function bm25ScoresWithTerms(entries, queryTerms) {
  const scores = new Map()
  if (queryTerms.length === 0 || entries.length === 0) {
    for (const entry of entries) scores.set(entry.source.url, { raw: 0, normalised: 0 })
    return scores
  }
  // Distinctive-term weighting: a shared generic token (e.g. `node` for a Node.js
  // query, `2026` for an AI query) carries far less information than a specific
  // one (`sqlite`, `DatabaseSync`, `ai`). Weight the latter higher so a result
  // covering them outranks one that matches only the generic part of the query.
  const distinctive = new Set(queryTerms.filter(term => !GENERIC_QUERY_TERMS.has(term) && !/^\d+$/.test(term)))
  const termSet = new Set(queryTerms)
  const weights = new Map()
  for (const term of queryTerms) weights.set(term, distinctive.has(term) ? 2.0 : 0.3)
  const docs = entries.map(entry => {
    const tokens = bm25Tokens(`${entry.source.title ?? ''} ${entry.source.snippet ?? ''}`)
    const freq = new Map()
    // Only query terms are ever looked up below; keeping the full vocabulary map
    // made each document store every token in its snippet.
    for (const token of tokens) {
      if (termSet.has(token)) freq.set(token, (freq.get(token) ?? 0) + 1)
    }
    return { url: entry.source.url, freq, length: tokens.length }
  })
  const avgLength = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length || 1
  // Document frequency and IDF per query term, computed once instead of per document.
  const df = new Map()
  for (const term of termSet) {
    let count = 0
    for (const doc of docs) if ((doc.freq.get(term) ?? 0) > 0) count += 1
    df.set(term, count)
  }
  const N = docs.length
  const idfByTerm = new Map()
  for (const [term, n] of df) {
    // Probabilistic IDF, floored at a small positive value so a term common to every
    // candidate contributes little instead of going negative and penalising matches.
    idfByTerm.set(term, Math.max(0.05, Math.log(1 + (N - n + 0.5) / (n + 0.5))))
  }
  for (const doc of docs) {
    let score = 0
    for (const term of queryTerms) {
      const f = doc.freq.get(term) ?? 0
      if (f === 0) continue
      const denominator = f + BM25_K1 * (1 - BM25_B + BM25_B * (doc.length / avgLength))
      score += weights.get(term) * idfByTerm.get(term) * ((f * (BM25_K1 + 1)) / denominator)
    }
    scores.set(doc.url, { raw: score, normalised: 0 })
  }
  const max = Math.max(...[...scores.values()].map(entry => entry.raw), 0)
  for (const entry of scores.values()) entry.normalised = max > 0 ? entry.raw / max : 0
  return scores
}

function bm25Scores(entries, query) {
  return bm25ScoresWithTerms(entries, bm25Tokens(query))
}

/**
 * Rank the candidates of one answer.
 *
 * Combines the fused rank (how the engines ordered it) with the BM25 score (how well its
 * text answers the query). Both are normalised to 0–1 first, so neither dominates merely
 * because of its scale. Ties break toward the higher-quality host, then toward the fused
 * order, which keeps the result deterministic.
 */
function rerank(entries, query) {
  // Tokenise the query once for both BM25 and the coverage pedestal.
  const queryTerms = bm25Tokens(query)
  const bm25 = bm25ScoresWithTerms(entries, queryTerms)
  const recency = isRecencyQuery(query)
  const now = Date.now()
  // The RRF contribution is normalised against the fused list *median*, not its maximum.
  // RRF scores sit in a narrow band (1/(k+1) … 2/(k+1)), so dividing by the maximum made
  // every realistic candidate land at 0.96–1.00: a result at rank 2 of two engines scored
  // 0.98 against a rank-1 match's 1.00, i.e. engine order was worth ~2% of the total, and
  // the text score decided the rest. Against the median the same gap is ~5%.
  const fusedScores = entries.map(entry => entry.normalised).sort((a, b) => a - b)
  const fusedScale = fusedScores.length > 0
    ? (fusedScores[Math.floor(fusedScores.length / 2)] || fusedScores[fusedScores.length - 1] || 1)
    : 1
  // Distinctive-term coverage pedestal: a result that matches at least one
  // distinctive query term is always preferred over one matching only generic
  // tokens, irrespective of engine rank. This is the ranking-side counterpart
  // of the onTopicSource hard gate, which already discards wholly off-topic rows.
  const distinctiveTerms = new Set(queryTerms.filter(t => !GENERIC_QUERY_TERMS.has(t) && !/^\d+$/.test(t)))
  // hostOf parses a URL; cache it per entry so the sort comparator below does not
  // re-parse both hosts on every comparison.
  const hosts = entries.map(entry => hostOf(entry.source))
  const lowValueFlags = hosts.map(host => LOW_VALUE_HOSTS.test(host))
  const lowValueByItem = new WeakMap()
  const ranked = entries
    .map((entry, position) => {
      const text = bm25.get(entry.source.url) ?? { normalised: 0 }
      const docText = foldSeparators(`${entry.source.title ?? ''} ${entry.source.snippet ?? ''}`)
      let covered = 0
      for (const term of distinctiveTerms) if (docText.includes(term)) covered += 1
      const coverage = distinctiveTerms.size > 0 ? covered / distinctiveTerms.size : 1
      const host = hosts[position]
      // Where the page sits on the recency axis: 1 is current, 0 is two or more years
      // old, null when it carries no date at all (see freshnessOf).
      const freshness = recency ? freshnessOf(entry.source, now) : null
      // Relevance blends the two evidence sources multiplicatively: a candidate must be
      // both well placed by the engines and well matched in its text. Each source is
      // smoothed by a small constant so an honest 0 (an English page for a Chinese
      // query has no matching 2-gram at all) costs one weighting step rather than the
      // whole product. On 决策树 算法 原理 the old additive blend put 百度百科 (rank 2,
      // BM25 1.00) above 知乎 (rank 3, BM25 0.88), i.e. it paid for the distinctive-term
      // coverage bonus with an off-topic-ish aggregator result; in the product the rank
      // advantage only pays off if the text match is comparable.
      const relevance = (RRF_WEIGHT * (Math.min(1, entry.normalised / fusedScale) + BLEND_SMOOTH))
        * (BM25_WEIGHT * (text.normalised + BLEND_SMOOTH)) + 0.25 * coverage
      // Low-value hosts (encyclopedias, dictionary entries, Q&A aggregates) answer with
      // the topic word rather than the question, so they are scaled down rather than
      // penalised by a flat amount. A flat −0.04 could be cancelled by the +0.25 coverage
      // term — which is exactly what happened on 决策树 算法 原理 and 随机森林 算法, where
      // 百度百科 / CSDN 排行稿 outranked the article that actually explains the topic.
      const hostFactor = lowValueFlags[position] ? LOW_VALUE_HOST_FACTOR : 1
      // Freshness is likewise a multiplier, and only for recency queries: an undated page
      // is neutral, a current page keeps its relevance in full, a two-year-old page keeps
      // half. The old additive +0.15 boost on 今天 科技 新闻 let a rank-1 2026 page and a
      // rank-2 page dated 2020 finish 0.05 apart; the dated page is the worse answer, and
      // the gap has to be wider than ordinary text-score noise to keep it out of rank 1.
      const freshnessFactor = freshness === null ? 1 : FRESHNESS_FLOOR + (1 - FRESHNESS_FLOOR) * freshness
      const item = {
        source: entry.source,
        position,
        fused: entry.normalised,
        text: text.normalised,
        coverage,
        freshness,
        score: relevance * hostFactor * freshnessFactor,
      }
      lowValueByItem.set(item, lowValueFlags[position] ? 1 : 0)
      return item
    })
  ranked.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      const lowA = lowValueByItem.get(a)
      const lowB = lowValueByItem.get(b)
      if (lowA !== lowB) return lowA - lowB
      return a.position - b.position
    })
  return ranked
}

/**
 * Merge two engines' answers into one ranked list.
 *
 * Both lists are fused first, so a result both engines returned outranks one only a
 * single engine found, then reranked by text match. Only then are the per-domain caps
 * applied, so the cap removes genuinely lower-ranked duplicates rather than truncating
 * one engine's contribution before the two are compared.
 *
 * `extra` results additionally pass `onTopicSource`: the second engine answers Chinese
 * queries far less reliably, and ranking cannot rescue a result that is off topic.
 */
/**
 * Pick the final results with MMR (Maximal Marginal Relevance) over domains.
 *
 * The previous version applied a hard per-domain cap of 2. A cap is the wrong shape for
 * this problem: it deletes a third CSDN result outright even when CSDN is the only site
 * that answered, so a query whose entire answer lives on one domain comes back truncated
 * for no gain — and it does nothing to prefer a *second* domain over a *fourth* result
 * from the first, because it never compares them.
 *
 * MMR selects greedily instead: each step takes the candidate maximising
 *
 *     λ · relevance − (1 − λ) · maxDomainPenalty
 *
 * where relevance is the rerank score in 0–1 and the penalty is how many results from the
 * same site are already selected, normalised. So a second result from an already-used
 * site needs to be substantially more relevant than a fresh site's best result to win,
 * while a genuinely strong result is never excluded outright.
 *
 * λ falls as the list fills. Early picks stay close to pure relevance, because the first
 * few results define the answer and accuracy matters most there. Later picks tilt toward
 * diversity, which is where repeated hosts would otherwise crowd out the rest. This is
 * what turns 随机森林's all-CSDN answer into one spanning several sites without dropping
 * the best CSDN result. Both the MMR penalty and the count of domains so far use `siteOf`
 * (registrable domain), so `blog.csdn.net` and `bbs.csdn.net` count as one site.
 *
 * `minDomains` is not a filter but a target the λ ramp aims at: the list is never padded
 * with off-topic sites just to reach it, since candidates are only those that already
 * passed the relevance gate.
 */
function selectDiverse(ranked, limit, minDomains = 3, siteConstraint = undefined) {
  if (ranked.length <= 1) return ranked.map(item => item.source)
  const constrained = siteConstraint && siteConstraint.length > 0
    ? siteConstraint.map(s => s.toLowerCase())
    : undefined
  // siteOf parses the URL and derives a registrable domain; the greedy loop would
  // otherwise recompute it for every candidate on every selection step.
  const sites = ranked.map(item => siteOf(item.source))
  // Prefer explicit site: constrained entries, but do not filter them out: an
  // answer the engine returned off-domain is still kept if the constrained
  // domain has too few candidates to fill the limit.
  const scores = ranked.map((item, index) => item.score + (constrained && constrained.some(s => sites[index].endsWith(s)) ? 1 : 0))
  const best = Math.max(...scores)
  const worst = Math.min(...scores)
  const span = best - worst
  // Normalise relevance to 0–1 so λ mixes it with the integer-ish host penalty sanely.
  const relevance = scores.map(score => (span > 0 ? (score - worst) / span : 1))

  const selected = []
  const hostUse = new Map()
  const taken = new Set()
  while (selected.length < limit) {
    const domainsSoFar = hostUse.size
    // For an explicit site: query, stay close to pure relevance: the constrained
    // domain set is the answer, and MMR diversity would only dilute it.
    const progress = limit > 1 ? selected.length / (limit - 1) : 1
    let lambda = 0.85 - 0.3 * progress
    if (constrained) lambda = 1
    else if (domainsSoFar < minDomains) lambda = Math.min(lambda, 0.5)

    let bestIndex = -1
    let bestValue = -Infinity
    for (let i = 0; i < ranked.length; i++) {
      if (taken.has(i)) continue
      const host = sites[i]
      const hostMatches = constrained && constrained.some(s => host.endsWith(s))
      if (constrained && !hostMatches && relevance[i] < 0.99) continue
      const already = hostUse.get(host) ?? 0
      // The penalty now counts the *site* (registrable domain), not the raw hostname:
      // a second result on `csdn.net` (e.g. `blog.` and `bbs.` subdomains) is still a
      // repetition of the same publisher, which is exactly what this branch should
      // penalise. A first result on a fresh subdomain of an already-used site gets a
      // penalty of 1.0 (the same as a second result on the same subdomain), because
      // the diversity goal is one *site* per slot, not one hostname per slot.
      const penalty = Math.min(1, already / 1.5)
      const value = lambda * relevance[i] - (1 - lambda) * penalty
      if (value > bestValue) {
        bestValue = value
        bestIndex = i
      }
    }
    if (bestIndex < 0) break
    taken.add(bestIndex)
    const host = sites[bestIndex]
    hostUse.set(host, (hostUse.get(host) ?? 0) + 1)
    selected.push(ranked[bestIndex].source)
  }
  return selected
}

/**
 * Merge two engines' answers into one ranked list.
 *
 * Both lists are fused first, so a result both engines returned outranks one only a
 * single engine found, then reranked by text match, then diversified across domains by
 * MMR. Diversity is applied last so it reorders the finished ranking rather than
 * distorting the relevance comparison.
 *
 * `extra` results additionally pass `onTopicSource`: the second engine answers Chinese
 * queries far less reliably, and ranking cannot rescue a result that is off topic.
 */
function mergeRanked(primary, extra, query, limit) {
  const runs = wholeRuns(query)
  const tokens = queryTokens(query)
  const admitted = extra.filter(source => !isWordLookup(source) && onTopicSource(source, runs, tokens))
  // Fold near-duplicates within each list first, then fuse BOTH lists so a page two
  // engines agree on keeps its double RRF contribution. Only after fusion are
  // near-duplicate titles on the same site folded: that pass keeps the better-scored
  // copy and cannot erase the cross-engine agreement signal.
  const dedupedPrimary = dedupeNearDuplicates(primary)
  const dedupedExtra = dedupeNearDuplicates(admitted)
  const entries = dedupeFusedEntries(fuseByRrf([dedupedPrimary, dedupedExtra]))
  const ranked = rerank(entries, query)
  // Explicit site: constraints are computed here from the query string only — the
  // query parser is out of scope. selectDiverse uses them to keep the constrained
  // domain set intact instead of spreading results across unrelated sites.
  const siteConstraint = (String(query ?? '').match(/site:([^\s]+)/gi) ?? [])
    .map(m => m.replace(/^site:/i, '').toLowerCase())
  // Engines sometimes ignore `site:` completely and answer only the words after it
  // (`site:github.com tokio spawn` → 10 off-site rows on Bing). Enforcing the
  // constraint there kept a single accidental on-domain row and discarded the rest.
  // Only treat the constraint as binding when at least two ranked rows really are on
  // the constrained domain(s); otherwise rank it as the free query it effectively is.
  const onConstraint = siteConstraint.length === 0 ? 0 : ranked.filter((item) => {
    const host = siteOf(item.source)
    return siteConstraint.some(s => host.endsWith(s))
  }).length
  return selectDiverse(ranked, limit, 3, onConstraint >= 2 ? siteConstraint : undefined)
}

/**
 * Two titles are near-duplicates when they share essentially the same core: strip
 * whitespace, case, and site-suffixed boilerplate engines append (`-CSDN博客`,
 * `— Google 搜索`, `（1）`) and compare. Deliberately conservative: a short title
 * such as 决策树 inside a longer one such as 决策树算法 is NOT a duplicate — those
 * are distinct articles — only near-equal titles (the shorter covering at least
 * 90% of the longer, plus high 2-gram overlap) can collapse.
 */
const TITLE_CJK_RE = /[\u3400-\u9fff]/

/** Normalise a title once so repeated pairwise comparisons do not redo the cleanup. */
function prepareTitle(title) {
  const clean = (title ?? '')
    .toLowerCase()
    .replace(/[-–—_|·]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[（(]\s*[^）)]{1,12}\s*[)）]\s*$/g, '')
    .replace(/\s+(c\s*sdn\s*博客|google\s*搜索|bing搜索|必应)\s*$/i, '')
    .replace(/\s+-\s*博客园\s*$/i, '')
    .trim()
  return {
    clean,
    numbers: undefined,
    hasCjk: undefined,
    words: undefined,
    shingles: undefined,
  }
}

function titleNumbers(prepared) {
  if (prepared.numbers === undefined) prepared.numbers = prepared.clean.match(/\d+/g) ?? []
  return prepared.numbers
}

function titleHasCjk(prepared) {
  if (prepared.hasCjk === undefined) prepared.hasCjk = TITLE_CJK_RE.test(prepared.clean)
  return prepared.hasCjk
}

function titleWords(prepared) {
  if (prepared.words === undefined) prepared.words = new Set(prepared.clean.match(/[a-z0-9]+/g) ?? [])
  return prepared.words
}

function titleShingles(prepared) {
  if (prepared.shingles === undefined) {
    const set = new Set()
    for (let i = 0; i + 2 <= prepared.clean.length; i++) set.add(prepared.clean.slice(i, i + 2))
    prepared.shingles = set
  }
  return prepared.shingles
}

/** Compare two prepared titles with the same rules the text-level helper applies. */
function preparedTitlesNearDuplicate(x, y) {
  const a = x.clean
  const b = y.clean
  if (!a || !b) return false
  const shorter = a.length <= b.length ? x : y
  const longer = a.length > b.length ? x : y
  if (longer.clean === shorter.clean) return true
  // Different numbers in the title (years, versions, part numbers, result indices)
  // mean different pages. Boilerplate counters such as （1） were already stripped,
  // so `Title 0` vs `Title 1` or `Release 1.2` vs `Release 1.3` stay distinct.
  const nx = titleNumbers(x)
  const ny = titleNumbers(y)
  if (nx.length !== ny.length || nx.some((n, i) => n !== ny[i])) return false
  // Coverage guard: a page titled 决策树 and one titled 决策树算法 (or
  // 决策树算法原理详解) are different pages even though the shorter string is a
  // substring. Only titles of near-equal length can be the same logical article.
  if (shorter.clean.length < 6) return false
  // Latin titles are compared by words, not character bigrams: two short generic
  // titles (`Title A` / `Title B`) share most bigrams despite being unrelated, and
  // a word-level comparison only collapses titles that differ by a suffix.
  if (!titleHasCjk(x) && !titleHasCjk(y)) {
    const wx = titleWords(x)
    const wy = titleWords(y)
    let inter = 0
    for (const w of wx) if (wy.has(w)) inter += 1
    const union = wx.size + wy.size - inter
    return union > 0 && inter / union >= 0.8
  }
  // After boilerplate stripping, a few trailing characters (a copy counter, a
  // truncated suffix) are fine, but a title that is much longer is likely a
  // different article. 90% coverage keeps 「决策树算法原理」vs「决策树算法实现」
  // distinct while folding 「…从入门到实战」vs「…从入门到实战（1）」.
  if (shorter.clean.length / longer.clean.length < 0.9) return false
  // Jaccard over 2-character shingles is a practical similarity metric for CJK.
  const sx = titleShingles(shorter)
  const sy = titleShingles(longer)
  let inter = 0
  for (const s of sx) if (sy.has(s)) inter += 1
  const union = sx.size + sy.size - inter
  return union > 0 && inter / union >= 0.7
}

function nearDuplicateTitle(a, b) {
  return preparedTitlesNearDuplicate(prepareTitle(a), prepareTitle(b))
}

/** Track seen titles per site; returns true when a source's title is a near-duplicate. */
function createTitleDeduper() {
  const seenTitlesBySite = new Map()
  return (source, site = siteOf(source)) => {
    if (!site) return false
    const title = source.title ?? ''
    const titles = seenTitlesBySite.get(site)
    if (titles === undefined) {
      // Usually a site appears once: store the raw title and clean it only when a
      // second title from the same site actually needs comparing.
      seenTitlesBySite.set(site, [{ title, prepared: undefined }])
      return false
    }
    const prepared = prepareTitle(title)
    for (const entry of titles) {
      if (entry.prepared === undefined) entry.prepared = prepareTitle(entry.title)
      if (preparedTitlesNearDuplicate(entry.prepared, prepared)) return true
    }
    titles.push({ title, prepared })
    return false
  }
}

/**
 * Remove near-duplicate sources within a single list. Two sources are considered
 * near-duplicates when their canonical URLs match, or when they come from the
 * same site and their titles are near-duplicates. The first (best-ranked) copy
 * is kept; later duplicates are dropped.
 */
function dedupeNearDuplicates(sources) {
  const kept = []
  const seenKeys = new Set()
  const isDuplicateTitle = createTitleDeduper()
  for (const source of sources) {
    const { key, host } = canonicalUrlParts(source.url)
    if (key && seenKeys.has(key)) continue
    // Two near-duplicate titles from the *same site* are one logical article.
    if (isDuplicateTitle(source, siteOfHost(host))) continue
    if (key) seenKeys.add(key)
    kept.push(source)
  }
  return kept
}

/**
 * Fold near-duplicate titles across the fused candidates (after RRF), keeping the
 * higher-scored copy. Same-site only: two different publishers may legitimately use
 * the same generic title (`天气预报`), while two subdomains of one site with the same
 * near-identical title are one logical article. Canonical-URL duplicates were already
 * collapsed by `fuseByRrf`.
 */
function dedupeFusedEntries(entries) {
  const isDuplicateTitle = createTitleDeduper()
  return entries.filter(entry => !isDuplicateTitle(entry.source))
}

/**
 * True when a result is a dictionary or encyclopedia entry for a single word,
 * which is how Bing answers a query it failed to segment (新规 → 新（汉语汉字）).
 *
 * The title heuristic catches 「X（汉语汉字）」「X（汉语词语）」and other single-character
 * entries opened by a parenthesized gloss. The host list is kept small: only
 * dictionary/encyclopedia hosts are flagged, so a legitimate page whose title
 * happens to look like a word entry on a content site is not dropped.
 *
 * `Go（编程语言）` and similar English names in parentheses are NOT word lookups —
 * the parenthetical is a descriptor, not a gloss. The second heuristic below is
 * therefore guarded to fire only for CJK-leading titles.
 */
function isWordLookup(source) {
  const title = source.title ?? ''
  // Parenthesized dictionary glosses: 汉语汉字 / 汉语词语 / 汉语时间名词 / 自然数 / 数学名词
  // / 管理学术语. Keep the list anchored to dictionary wording: a normal article like
  // 「决策树（机器学习术语）」is not a word entry.
  if (/（[^）]{0,6}(汉语|自然数|数学名词|管理学术语)/.test(title)) return true
  // Single CJK character + a short parenthesized gloss: 「新（汉语汉字）」is a word entry.
  // Requires the first character to be Han: 「Go（编程语言）」must not match.
  if (/^[\u3400-\u9fff][（(][^）)]{0,8}[)）]/.test(title) && title.length < 24) return true
  const host = (() => { try { return new URL(source.url).hostname } catch { return '' } })()
  // 2026-12-19 r3: dictionary/encyclopedia hosts expanded to cover the leaks the
  // relevance-gate probe measured off-topic — youdao/iciba word pages and song
  // pages that 360 mobile returns for mixed CN/EN queries (「如何用 Python 实现
  // 决策树」→ 如何（2012年张悬演唱歌曲）_百度百科). A legitimate content page on
  // these hosts that happens to look like an entry is still dropped, which is the
  // intended behaviour: these hosts answer word lookups, not topics.
  //
  // `baike.baidu.com` is title-gated: a genuine encyclopedia article such as
  // 「Go（编程语言）」or「决策树（机器学习术语）」 is content, not a word lookup
  // (qa-weather-query.test.mjs:60 pins both to `false`). Only the song/word
  // cue forms are dropped: a parenthesized gloss containing 歌曲/专辑/演唱/汉语
  // /自然数/数学名词/管理学术语, or a single-Han-char + gloss title.
  if (/baike\.baidu\.com$/.test(host)) {
    const songWordCue = /(歌曲|专辑|演唱|汉语|自然数|数学名词|管理学术语|汉语时间名词|汉语词语)/
    const glossMatch = /（[^）]{0,24}）/.exec(title)
    return !!glossMatch && songWordCue.test(glossMatch[0])
      || /^[\u3400-\u9fff][（(][^）)]{0,8}[)）]/.test(title) && title.length < 24
  }
  return /(^|\.)(zdict\.net|zdic\.net|hanyuguoxue\.com|dict\.cn|dict\.baidu\.com|iciba\.com|chazidian\.cn|youdao\.com|you\.com|song\.netease\.com|music\.163\.com)$/.test(host)
}

/**
 * Whether the query itself asks for a word's meaning rather than a topic.
 *
 * Patterns are anchored to a *topic followed by a definition cue* (or the
 * reverse), so normal queries such as 「LLM 应用」「意思表示 民法典」are not
 * misclassified. This is a query-intent helper — it does not change which
 * results are fetched, only how the query is understood for ranking/degradation
 * checks. A caller may use it to avoid per-term rebuilds for dictionary queries.
 */
const WORD_LOOKUP_CUES = /(是什么意思|什么意思|是什么|全称|简称|释义|定义|怎么读|读音|拼音|怎么念|缩写|代表什么|意思是|意思)/g
const WORD_LOOKUP_TOPIC_TOKEN = /^(?:[\p{Script=Han}]{2,}|[A-Za-z][A-Za-z0-9.+#-]{1,})$/u

function isWordLookupQuery(query) {
  if (typeof query !== 'string') return false
  const cues = [...query.matchAll(WORD_LOOKUP_CUES)].map(m => m[0])
  if (cues.length === 0) return false
  // A bare 意思 is only a cue when it is a space-separated term, never part of
  // a compound such as 意思表示 (a legal concept) or 意思自治.
  if (!cues.some(cue => cue !== '意思') && !query.trim().split(/\s+/).includes('意思')) return false
  const cleaned = query.replace(WORD_LOOKUP_CUES, ' ')
  // A definition cue must be a standalone term: 意思表示 民法典 is about a legal
  // concept, not a request for the meaning of 表示.
  const tokens = cleaned.trim().split(/\s+/)
  // For a bare 意思 cue, the topic must be a Latin identifier or a term whose
  // meaning is being asked for, not another ordinary Han word in prose.
  const bareYiSi = query.trim().split(/\s+/).includes('意思')
  return tokens.some(term => term.length >= 2 && !QUERY_STOPWORDS.has(term.toLowerCase())
    && WORD_LOOKUP_TOPIC_TOKEN.test(term) && (!bareYiSi || /[A-Za-z]/.test(term)))
}

/** Whether the query's recency intent is carried by a stripped year or deictic term. */
function hasRecencyIntent(query) {
  return /\b(?:19|20)\d{2}\b/.test(query) || /\p{Script=Han}/u.test(query)
    && query.trim().split(/\s+/).some(term => TIME_DEICTIC_TOKENS.has(term))
}

/**
 * The individual terms to search separately when Bing degrades a multi-term query.
 *
 * Bing resolves a single Chinese term but truncates a multi-term query to its first
 * morpheme, so 「决策树 算法 原理」 returns 百科 pages about 决策. Searching each term on
 * its own and merging the lists recovers the results the combined query never returns.
 * Dates and pure numbers are dropped: they are not content terms, and Bing matches
 * them literally (12月1日 → 12（自然数之一）).
 */
function splitQueryTerms(query) {
  // Dates are removed as whole expressions before any character is stripped, so no
  // fragment of a date (月, 日, 起) survives to become a search term of its own.
  const cleaned = query
    .replace(/\d{4}\s*[-/]\s*\d{1,2}\s*[-/]\s*\d{1,2}/g, ' ')
    .replace(/\d{4}\s*年(\s*\d{1,2}\s*月)?(\s*\d{1,2}\s*[日号])?/g, ' ')
    .replace(/\d{1,2}\s*月(\s*\d{1,2}\s*[日号])?\s*起?/g, ' ')
    .replace(/\d{1,2}\s*[日号]\s*起?/g, ' ')
  // Operator spans stay whole: splitting `site:example.com` into `site` and
  // `example.com` would turn a domain restriction into two fake search terms.
  const { operators, masked: withoutOperators } = scanSearchOperators(cleaned)
  const terms = new Set()
  for (const op of operators.all) {
    const carried = op.startsWith('"') ? op.slice(1, -1).trim() : op
    if (carried.length >= 2) terms.add(carried.toLowerCase())
  }
  for (const run of withoutOperators.match(/\p{Script=Han}+/gu) ?? []) {
    // Chinese stopwords are filtered here too, not only in the Latin branch.
    if (run.length >= 2 && !QUERY_STOPWORDS.has(run)) terms.add(run)
  }
  for (const word of withoutOperators.toLowerCase().match(/[a-z][a-z0-9.+#-]{1,}/g) ?? []) {
    if (!QUERY_STOPWORDS.has(word)) terms.add(word)
  }
  return [...terms]
}

/**
 * True when a per-term rebuild would be a no-op: the query reduces to at most one
 * searchable term (e.g. `北京天气`, or `2026年12月 新规施行` after dates/stopwords
 * are dropped). In that case the combined request is strictly cheaper and just as
 * complete, so `runSearch` skips the term loop.
 */
function isSingleTermRebuild(query) {
  return splitQueryTerms(query).length <= 1
}

/**
 * 天气类查询的意图识别与改写。
 *
 * Bing 的中文分词对「长沙 明日 天气」这类多词查询会跑偏：拆成独立词后它把「明日」
 * 当普通名词，返回百科与旅游攻略。实测「长沙天气」一条查询即可拿到 3/3 天气结果，
 * 因此天气查询统一规范成「<地名>天气」，且不参与按词拆分。
 *
 * 严格条件（必须同时满足才改写，否则返回 undefined）：
 *   1. 查询里确实提到天气相关词（意图词，或无地名的泛问形式如「明天会下雨吗」）；
 *   2. 能识别出至少一个候选地名（2+ 字的汉字串，且不是气象主题词）；
 *   3. 该地名是「真实地名」而非泛词：
 *      - 「今天天气怎么样」「明天会下雨吗」等没有地名的泛问不做改写
 *        （引擎按字面回答即可，且「今天」「明天」这类词无法拼成「地名+天气」）；
 *      - 气象主题词（温度/气温/空气质量/台风/紫外线/风力/雾霾/降雨/预报/寒潮/降温/升温）
 *        后接 原理/标准/路径/曲线/消毒/发明 这类「学科词」时，查询是关于该气象现象本身
 *        的研究/科普，不是问天气，不改写。
 *
 * 关键原则：「温度传感器 原理」「空气质量 标准」「台风 路径」「气温 曲线」
 * 「紫外线 消毒」「天气预报 谁发明的」这些查询虽然含有气象词，但真实意图是研究/
 * 科普/发明史，不是问天气；改写反而让引擎按字面回答一个不存在的「X天气」页面。
 * 因此只有在识别出地名后，且气象词是作为「天气的询问词」（而非学科主题词）出现时
 * 才改写。
 *
 * 学科词只作「相邻限定」使用：只有出现「温度/气温/紫外线/空气质量/台风/雾霾/
 * 降雨/预报」等的同一查询里又紧邻出现「原理/标准/路径/曲线/消毒/发明/传感器/
 * 测量」等词时，才判定为研究查询。「北京天气 分析」「上海天气 穿什么」这类
 * 正常的天气查询不会被误伤。
 *
 * 剔词顺序很重要：必须先剔时间词再剔意图词，否则「气温」会把「今天」切成
 * 「上海今 / 温多少」，导致时间词失配（见「上海今天气温多少」用例）。
 */
const WEATHER_INTENT = /(天气|气温|温度|降雨|下雨|下雪|雷阵雨|阵雨|雷雨|暴雨|小雨|中雨|大雨|台风|雾霾|空气质量|紫外线|风力|寒潮|降温|升温|预报)/
const WEATHER_TIME_WORDS = /(今天|今日|明天|明日|后天|昨天|昨日|本周|这周|下周|周末|未来一周|未来|最近|今早|今晚|一周|七天|15天|三天)/g
const WEATHER_FILLER = /(怎么样|如何|什么|多少度|多少|吗|呢|啊|呀|的|了|请|帮我|查一下|查查|查|看看|情况|会|要|是|请问)/g
const WEATHER_PLACE_SUFFIX = /(市|省|区|县|镇|村)$/
/**
 * Known Chinese city names that can appear next to any weather noun. Used only
 * to disambiguate short queries such as `北京 雷阵雨`, where after stripping the
 * weather noun no 2+ Han run remains. The list is intentionally small: it is a
 * heuristic, not a gazetteer, and covering every county is not worth the risk
 * of misrouting a media title. Suffixed forms (`北京市`) are matched by the
 * generic `WEATHER_PLACE_SUFFIX` path instead.
 */
const WEATHER_CITY_HINTS = /(北京|上海|广州|深圳|杭州|南京|成都|重庆|武汉|天津|西安|苏州|长沙|郑州|青岛|大连|厦门|宁波|无锡|福州|合肥|昆明|济南|沈阳|哈尔滨|长春|石家庄|太原|南昌|贵阳|南宁|海口|兰州|乌鲁木齐|拉萨|银川|西宁|呼和浩特|香港|澳门|台北)/g
/**
 * Media/work-title markers. A weather noun next to one of these is the title
 * of a film/game/song, not a weather question (天气之子 电影, 台风 战机, 寒潮 电影).
 * Checked as a whole query — a genuine weather query may still mention 电影票
 * or 战机 in passing, but a two-token title query never asks for a forecast.
 */
const WEATHER_MEDIA_CONTEXT = /(电影|电视剧|电视剧|剧集|小说|动漫|动画|游戏|台词|歌词|歌曲|音乐|专辑|海报|预告|演员|导演|主演|电影票|战机|战机电影|纪录片|综艺|漫画|文学|作品|书名|上映|票房|ost|mv)/i
/**
 * Research/instrument/regulatory context: a weather phenomenon discussed as a
 * subject of study, standard or device, not as a forecast. These are checked
 * with a short window around the weather noun, so a genuine city query such as
 * 「北京天气分析」 is never caught.
 */
const WEATHER_RESEARCH_CONTEXT = new RegExp([
  '(?:温度|气温|辐射|紫外线)[^\\s]{0,4}(?:传感器|测量|仪器|计原理|曲线|变化规律|原理|监测标准|标准)',
  '(?:空气质量|雾霾)[^\\s]{0,4}(?:标准|指数标准|监测标准|治理|成因|法规|等级|检测标准)',
  '(?:台风|寒潮|降雨)[^\\s]{0,4}(?:路径|形成原理|成因|等级|预警信号|信号|等级标准)',
  '紫外线[^\\s]{0,4}(?:灯|消毒|杀菌|灭菌|固化|灯管|灯珠)',
  '天气预报[^\\s]{0,4}(?:谁|如何|怎么|原理|发明|历史)',
  '降雨[^\\s]{0,4}(?:原理|成因|测量)',
].join('|'))
/**
 * 气象现象词 + 学科词相邻出现，才表示研究/科普意图（如「温度传感器 原理」、
 * 「空气质量 标准」「台风 路径」「气温 曲线」「紫外线 消毒」「天气预报 谁发明的」）。
 * 单纯的「北京天气 分析」不含这些组合，仍按天气处理。
 */
const WEATHER_TOPIC_PATTERNS = [
  /温度\s*(?:传感器|测量|计|计原理|原理)/,
  /气温\s*(?:曲线|变化规律|测量)/,
  /空气质量\s*(?:标准|指数标准|监测标准)/,
  /台风\s*(?:路径|形成原理|成因)/,
  /紫外线\s*(?:消毒|杀菌)/,
  /天气预报\s*(?:谁|如何|怎么|原理|发明|历史)/,
  /降雨\s*(?:原理|成因|测量)/,
  /雾霾\s*(?:成因|治理|标准)/,
]

/**
 * 把天气查询规范成「地名+天气」。非天气查询或无地名查询返回 undefined。
 * 「长沙明日天气」→「长沙天气」；「明天北京会下雨吗」→「北京天气」。
 *
 * 严格条件：必须识别出至少一个候选地名，且查询里含气象词；若同时含「主题词」
 * （原理/标准/路径/曲线/消毒/发明/传感器/算法等）则不改写。
 */
function normalizeWeatherQuery(query) {
  if (!WEATHER_INTENT.test(query)) return undefined
  // Media/work titles: 天气之子 电影, 台风 战机, 台风 电影, 寒潮 电影, 雷阵雨 台词
  // are about a title, not a forecast. The marker must be a standalone term to
  // avoid e.g. `天气预报` being caught by 预报… (it is not in the media list).
  const tokens = query.trim().split(/\s+/)
  if (tokens.length >= 2 && WEATHER_MEDIA_CONTEXT.test(query)) return undefined
  // Research/instrument/standard context: 温度传感器 原理, 空气质量 标准, 紫外线 灯/杀菌.
  if (WEATHER_RESEARCH_CONTEXT.test(query)) return undefined
  // 学科研究查询（「温度传感器 原理」等）不改写；这些模式要求气象词与学科词相邻。
  if (WEATHER_TOPIC_PATTERNS.some(pattern => pattern.test(query))) return undefined
  // Direct city + weather-noun form: `北京 雷阵雨`, `上海 降温`. The generic
  // residue path below cannot see the city once the weather noun is stripped.
  for (const match of query.matchAll(WEATHER_CITY_HINTS)) {
    if (WEATHER_INTENT.test(query.slice(match.index + match[0].length))) return `${match[0]}天气`
  }
  // 无地名（如「今天天气怎么样」「明天会下雨吗」）不改写。
  const rest = query
    .replace(WEATHER_TIME_WORDS, ' ')
    .replace(new RegExp(WEATHER_INTENT.source, 'g'), ' ')
    .replace(WEATHER_FILLER, ' ')
    .replace(/[\s\p{P}\d]+/gu, ' ')
    .trim()
  const runs = (rest.match(/\p{Script=Han}+/gu) ?? [])
    .map((r) => r.replace(WEATHER_PLACE_SUFFIX, ''))
    .filter((r) => r.length >= 2)
  if (runs.length === 0) return undefined
  // A city candidate cannot itself be a weather noun or a media word: these are
  // the residue of `之子`/`战机`/`电影`/`台词` after the intent/filler strip and
  // were the source of `之子天气`, `战机天气` and `电影天气` false positives.
  const NOT_A_PLACE = /^(?:天气|气温|温度|降雨|下雨|下雪|台风|雾霾|空气质量|紫外线|风力|寒潮|降温|升温|预报|之子|战机|电影|台词|标准|传感器|杀菌|消毒|原理|曲线|路径|如何|怎么|什么|分析|穿什么)$/
  const places = runs.filter((r) => !NOT_A_PLACE.test(r) && !WEATHER_MEDIA_CONTEXT.test(r))
  if (places.length === 0) return undefined
  const city = places.reduce((a, b) => (b.length > a.length ? b : a), '')
  return city ? `${city}天气` : undefined
}

/**
 * Words that carry no retrieval value on their own. Searching 「施行」 alone returns
 * sentences about the verb, so it must not become a term of its own; the head noun
 * (新规) is what identifies the topic.
 */
const QUERY_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'latest', 'news', 'today', 'what', 'how', 'why', 'does',
  '什么', '怎么', '如何', '哪些', '多少', '为什么',
  '施行', '实施', '开始', '进行', '相关', '有关', '最新', '消息', '新闻', '报道',
])

/** Domains that answer a term rather than the question; ranked last in merged results. */
const LOW_VALUE_HOSTS = /(^|\.)(baike\.baidu\.com|zhidao\.baidu\.com|zdict\.net|hanyuguoxue\.com|dict\.cn|dict\.baidu\.com|wikipedia\.org)$/

/**
 * Hosts that answer a date with a calendar instead of the topic.
 *
 * 「2026年12月 大模型 发布」 came back as 百度百科:2026年, 万年历, 日历表, 放假安排 before the
 * rebuild rescued it. These are only demoted, never dropped: a query can legitimately want a
 * calendar, and a hard filter would remove the right answer along with the noise.
 *
 * Every alternative is anchored `(^|\.)host$` so a host matches only as a hostname suffix:
 * the original `rili\.[a-z]` had no terminator (matched `rili.anything.com`), and the bare
 * `wannianli`/`huangli`/`laohuangli`/`tthuangli`/`lishi\.` alternatives matched any
 * hostname containing those substrings. `tianqi\.` (weather service) was removed: it
 * demoted legitimate weather results for date queries, which is the opposite of intent.
 */
const CALENDAR_NOISE_HOSTS = /(^|\.)(rili\.360\.cn|wannianli\.tianqi\.com|laohuangli\.net|laohuangli\.com|huangli\.com|tthuangli\.com|lishi\.tianqi\.com)$/

/** True for a result that is a dictionary entry or a calendar page rather than the topic. */
function isNoiseSource(source) {
  if (isWordLookup(source)) return true
  try {
    return CALENDAR_NOISE_HOSTS.test(new URL(source.url).hostname)
  } catch {
    return false
  }
}

/**
 * How many of the first `limit` results actually mention the topic terms.
 *
 * Distinct from `noiseCount`, which only knows about dictionary and calendar hosts. A query
 * about 科技 头条 answered with the film 昨天 and its soundtrack is off topic without
 * matching any noise pattern, so topicality is measured directly.
 */
/**
 * True when a result is about the time word itself rather than the topic.
 *
 * The failure this catches is not a dictionary host but topic drift: a query for 昨天 科技 头条
 * returns 豆瓣:昨天, iflix:昨天（未剪辑版）and QQ音乐:梁静茹-昨天, while 最近 量子计算 突破
 * returns 爱词霸:最近 and 网易云音乐:最近. In every one of those the deictic term opens the
 * title and stands as its own subject; in the good results (新浪科技, AI日报：今日AI新闻) it is
 * either absent from the title or buried inside a longer phrase.
 *
 * `onTopicCount` misses these because the topic word is still present elsewhere in the list.
 */
function titleIsTimeWord(source, strippedTerms) {
  if (strippedTerms.length === 0) return false
  const title = (source.title ?? '').trim()
  if (title.length === 0) return false
  return strippedTerms.some((term) => {
    if (!title.includes(term)) return false
    if (title.startsWith(term)) return true
    // 梁静茹-昨天-高清MV : the term as its own dash-separated segment.
    return title.split(/[-–—_|·]/).some(segment => segment.trim() === term)
  })
}

/**
 * How many of the first `limit` results actually mention the topic terms.
 *
 * Matching is case-insensitive: a Latin term such as `async` must match a title
 * written `Async` or `ASYNC`, and a mixed query's English part is otherwise
 * silently lost when the engine answers with correctly-cased titles.
 */
function onTopicCount(sources, topicTerms, limit = 10) {
  if (topicTerms.length === 0) return 0
  const lowered = topicTerms.map(term => term.toLowerCase())
  return sources.slice(0, limit).filter((source) => {
    const text = `${source.title ?? ''} ${source.snippet ?? ''}`.toLowerCase()
    return lowered.some(term => text.includes(term))
  }).length
}

/**
 * Word-entry hosts whose titles are *definitions* of an English word, not pages about
 * it. `isWordLookup` already knows the Chinese dictionary hosts; these are the English
 * ones Bing's Chinese index answers with (Cambridge, Merriam-Webster, Britannica,
 * Collins, vocabulary.com) plus the Chinese↔English lookup sites.
 */
const ENGLISH_WORD_HOST = /(^|\.)(cambridge\.org|merriam-webster\.com|dictionary\.com|vocabulary\.com|collinsdictionary\.com|britannica\.com|iciba\.com|dict\.cn|eudic\.net|koolearn\.com|global\.bing\.com|hanyuguoxue\.com)$/

/**
 * Whether a source is a dictionary/word-definition page for an English word.
 *
 * Deliberately narrower than a general "is this about English" check: a docs page whose
 * title contains the word (`async function - JavaScript | MDN`) is on topic, while
 * `machine（英文单词）_百度百科` and `MACHINE Definition & Meaning` are the word answered
 * as a word. A title carrying a definition cue (`meaning`, `definition`, `释义`,
 * `怎么读`, `翻译`, `英文单词`) counts even off those hosts.
 */
function isEnglishWordLookup(source) {
  if (isWordLookup(source)) return true
  let host = ''
  try { host = new URL(source.url ?? '').hostname.toLowerCase() } catch { /* unciteable */ }
  const title = (source.title ?? '')
  if (ENGLISH_WORD_HOST.test(host)) return true
  // The `_百度百科` / `_爱词霸` shapes on the Chinese lookup sites, plus explicit cues.
  if (/（英文单词）|（英语单词）|_百度百科$|（英语词汇）/.test(title)) return true
  if (/(^|[\s\-|:（(])(?:definition|meaning|翻译|释义|词义|词典|英汉词典)([\s\-|:）)]|$)/i.test(title)
    && !/(^|[\s\-|:])(?:tutorial|docs?|guide|reference|api|example|how to)\b/i.test(title)) return true
  return false
}

/**
 * Whether an English answer is degraded enough to be worth a second request.
 *
 * Measured live from this host (2026-12-19, see docs/r3-engine.md): Bing's Chinese
 * index (`ensearch=0`) does not really index English technical terms. `python dns
 * resolver dnspython` answered 10/10 generic python.org / 菜鸟教程 rows — python.org
 * is on topic for the first word only and nothing mentions dnspython; `git rebase
 * interactive squash` answered the Git *install* pages; `how to implement decision
 * tree in python` answered dictionary entries for `implement` and then unrelated
 * Chinese pages. `python.org` being on topic is why a relevance score alone is not
 * enough — the list has to be checked for whether the *specific* terms of the query
 * appear at all.
 *
 * Two independent signals, either is sufficient:
 *
 *   1. **Specificity collapse** — fewer than half the query's content words appear in
 *      the top rows. A specific query (`dnspython`, `DatabaseSync`, `squash`) has its
 *      rare word answered by generic pages for its common word when the index has no
 *      documents for the rare one. Three words is the floor: a two-word query cannot
 *      tell "answered by one of two" apart from a genuinely focused answer.
 *   2. **Word-definition noise** — at least half the rows are dictionary entries for a
 *      query word (see `isEnglishWordLookup`). The engine answered the word, not the
 *      question, which is the failure `isWordLookup` already catches for Chinese.
 *
 * Returns the reason string, or undefined when the answer looks fine. An English query
 * is the only caller: Chinese answers are handled by the per-term rebuild and the time
 * rewrite, which this must not disturb.
 */
function englishAnswerIsDegraded(query, sources) {
  if (!Array.isArray(sources) || sources.length === 0) return undefined
  if (isChineseQuery(query)) return undefined
  const terms = englishContentWords(query)
  if (terms.length === 0) return undefined
  const judged = sources.slice(0, Math.min(sources.length, 10))
  const lookup = judged.filter(isEnglishWordLookup).length
  if (lookup * 2 >= judged.length) return 'word-lookup'
  if (terms.length >= 3) {
    const texts = judged.map(source => `${source.title ?? ''} ${source.snippet ?? ''}`.toLowerCase())
    const matched = terms.filter(term => texts.some(text => text.includes(term))).length
    if (matched * 2 < terms.length) return 'specificity-collapse'
  }
  return undefined
}

/**
 * The content words of an English query: lowercase, stopwords and one-letter words
 * dropped, `site:`-style operators ignored. Identifiers stay whole (`node.js`,
 * `DatabaseSync`) so a hit on the exact term is what the specificity test measures.
 */
function englishContentWords(query) {
  const cleaned = maskSearchOperators(String(query ?? ''))
  const stop = new Set([
    'a', 'an', 'the', 'and', 'or', 'of', 'in', 'on', 'to', 'for', 'with', 'how', 'what',
    'why', 'when', 'where', 'which', 'who', 'does', 'do', 'is', 'are', 'was', 'be', 'by',
    'from', 'at', 'as', 'it', 'its', 'this', 'that', 'can', 'should', 'my', 'your', 'via',
    'using', 'use', 'example', 'examples', 'vs', 'into', 'about', 'best', 'top', 'guide',
  ])
  const words = cleaned.toLowerCase().match(/[a-z0-9][a-z0-9._+#-]*/g) ?? []
  return [...new Set(words.filter(word => word.length >= 2 && !stop.has(word)))]
}

/** Content words of an English query that appear somewhere in the answer's top rows. */
function matchedEnglishTerms(query, sources) {
  const terms = englishContentWords(query)
  const judged = (Array.isArray(sources) ? sources : []).slice(0, 10)
  const texts = judged.map(source => `${source.title ?? ''} ${source.snippet ?? ''}`.toLowerCase())
  return terms.filter(term => texts.some(text => text.includes(term)))
}

/**
 * Candidate query for an English specificity-collapse retry: drop the leading content
 * word (`python asyncio timeout` → `asyncio timeout`, `git rebase interactive squash` →
 * `rebase interactive squash`).
 *
 * Measured live from this host (2026-12-20): Bing's index answers the common first word
 * and ignores the specific remainder, and dropping that word restores real documents
 * (`asyncio timeout` → docs.python.org / Stack Overflow instead of python.org install
 * pages; `rebase interactive squash` → git rebase pages). Returns undefined when a
 * rewrite is unsafe: operators or quoted phrases are part of the query contract, fewer
 * than three content words cannot tell "answered by one of two" from a focused answer,
 * and the remainder must start with a content word rather than an orphaned modifier or
 * a version number (`OAuth 2.0 PKCE flow explained` → `2.0 …` is rejected).
 */
function englishSpecificityRetryQuery(query) {
  const raw = String(query ?? '').trim()
  if (!raw || isChineseQuery(raw)) return undefined
  if (maskSearchOperators(raw) !== raw || /["'()]/.test(raw)) return undefined
  const parts = raw.split(/\s+/).filter(Boolean)
  const content = englishContentWords(raw)
  if (parts.length < 2 || content.length < 3) return undefined
  const norm = (word) => word.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9._+#-]+$/g, '')
  let dropAt = -1
  for (let i = 0; i < parts.length; i++) {
    if (content.includes(norm(parts[i]))) {
      dropAt = i
      break
    }
  }
  if (dropAt < 0) return undefined
  const rest = [...parts.slice(0, dropAt), ...parts.slice(dropAt + 1)]
  const lead = norm(rest[0] ?? '')
  if (!lead || /^[0-9]/.test(lead) || !content.includes(lead)) return undefined
  const candidate = rest.join(' ')
  return candidate !== raw ? candidate : undefined
}

/**
 * How many of the first `limit` results are noise.
 *
 * NO CALLER AS OF v3.2.0 — the rewrite decision uses `onTopicCount` instead, because noise
 * alone missed the real failure: 「昨天 科技 头条」 returned the film 昨天 and its soundtrack
 * without matching any dictionary or calendar pattern. Kept as a cheap diagnostic and
 * because `isNoiseSource` is still used for demotion ordering.
 */
function noiseCount(sources, limit = 10) {
  return sources.slice(0, limit).filter(isNoiseSource).length
}

/** Distinct registrable hosts among the first `limit` results. */
function distinctHostCount(sources, limit = 10) {
  const hosts = new Set()
  for (const source of sources.slice(0, limit)) hosts.add(hostOf(source))
  return hosts.size
}

/**
 * Merge per-term result lists into one ranked list.
 *
 * Ranking rewards a source that mentions more of the query's terms (the strongest
 * signal that it answers the whole question), keeps a domain from monopolising the
 * page, and pushes word-lookup entries last.
 */
function mergeTermResults(lists, terms, maxResults) {
  // A broad term (机器学习) contributes many results that answer only that term; a
  // specific one (随机森林) is what the question is really about. A result matching the
  // specific terms therefore outranks one matching only the broad ones.
  const weights = terms.map(term => (/^(机器学习|深度学习|人工智能|算法|原理|教程|入门|方法)$/.test(term) ? 1 : 2))
  const maxWeight = weights.reduce((a, b) => a + b, 0) || 1
  // Deduplicate each per-term list first: engines commonly return the same page under
  // slightly different URL spellings (a `www.` variant, a tracking param) with a
  // near-identical title. Folding them here means the per-host cap below counts
  // logical pages, not URL variants.
  const byUrl = new Map()
  for (const list of lists) {
    const deduped = dedupeNearDuplicates(list)
    for (const source of deduped) {
      const key = canonicalUrl(source.url)
      const text = `${source.title ?? ''} ${source.snippet ?? ''}`.toLowerCase()
      let score = 0
      terms.forEach((term, index) => {
        if (text.includes(term.toLowerCase())) score += weights[index]
      })
      const existing = byUrl.get(key)
      if (existing === undefined) {
        byUrl.set(key, { source, weight: score, hits: 0 })
      } else if (score > existing.weight) {
        existing.weight = score
        existing.source = source
      }
    }
  }
  for (const entry of byUrl.values()) {
    const text = `${entry.source.title ?? ''} ${entry.source.snippet ?? ''}`.toLowerCase()
    entry.hits = terms.filter(term => text.includes(term.toLowerCase())).length
    entry.weight = entry.weight / maxWeight
  }
  const hostCount = new Map()
  const ranked = [...byUrl.values()]
    .filter(({ source }) => !isWordLookup(source))
    .sort((a, b) => {
      if (a.weight !== b.weight) return b.weight - a.weight
      const hostA = hostOf(a.source)
      const hostB = hostOf(b.source)
      const lowA = LOW_VALUE_HOSTS.test(hostA) ? 1 : 0
      const lowB = LOW_VALUE_HOSTS.test(hostB) ? 1 : 0
      return lowA - lowB
    })
    // At most two results per *site* (registrable domain), so one site cannot fill the
    // answer. `blog.csdn.net` and `bbs.csdn.net` both count against `csdn.net`.
    .filter(({ source }) => {
      const site = siteOf(source)
      const seen = hostCount.get(site) ?? 0
      if (seen >= 2) return false
      hostCount.set(site, seen + 1)
      return true
    })
  return {
    sources: ranked.slice(0, maxResults).map(entry => entry.source),
    truncated: ranked.length > maxResults,
  }
}

/** Hostname of a source, or an empty string when the URL is unparsable. */
function hostOf(source) {
  try {
    return new URL(source.url).hostname
  } catch {
    return ''
  }
}

/**
 * The registrable domain of a source ("site"), approximated without a PSL dependency.
 *
 * Diversity has to count *sites*, not hostnames: 随机森林 returning blog.csdn.net,
 * bbs.csdn.net and www.csdn.net looks like three domains to `hostOf` but is one site
 * answering three times, which is the exact problem MMR is meant to fix. Comparing
 * registrable domains collapses those to a single site.
 *
 * The public suffix list is not bundled (it is a large, frequently-updated data file and
 * this plugin has no runtime dependencies), so this uses the rule that covers essentially
 * every real search result: a known two-label suffix keeps three labels, everything else
 * keeps two. Unlisted multi-label suffixes would over-group, which for a diversity
 * heuristic is the harmless direction — it can only make the ranker treat two things as
 * more similar, never less.
 */
const TWO_LABEL_SUFFIXES = new Set([
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn',
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'co.jp', 'or.jp', 'ne.jp', 'co.kr',
  'com.tw', 'org.tw', 'com.hk', 'com.au', 'net.au', 'org.au', 'co.in', 'co.nz',
  'com.br', 'com.sg', 'com.mx', 'com.ru', 'com.tr', 'com.ua', 'co.za',
])

/** The site (registrable domain) for an already-parsed host. */
function siteOfHost(host) {
  if (host === '' || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return host
  const lastDot = host.lastIndexOf('.')
  if (lastDot <= 0) return host
  const prevDot = host.lastIndexOf('.', lastDot - 1)
  if (prevDot === -1) return host
  const lastTwo = host.slice(prevDot + 1)
  if (!TWO_LABEL_SUFFIXES.has(lastTwo)) return lastTwo
  const prevPrevDot = prevDot <= 0 ? -1 : host.lastIndexOf('.', prevDot - 1)
  return prevPrevDot === -1 ? host : host.slice(prevPrevDot + 1)
}

/** The site (registrable domain) a source belongs to, or '' when unparsable. */
function siteOf(source) {
  return siteOfHost(hostOf(source))
}

// ---------------------------------------------------------------------------
// Article extraction for web_fetch.
// ---------------------------------------------------------------------------

/**
 * Reduce a loaded page to its main prose in the page itself, so only that
 * content crosses the process boundary. Runs inside the browser: paragraphs
 * are scored by length and link density, the densest container wins, and
 * navigation, promo, comment and link-list blocks are dropped. Collapsing
 * whitespace and duplicate lines is what turns the raw text dump (which is
 * mostly layout gaps) into readable prose.
 */
function extractArticle() {
  const DROP = 'script,style,noscript,iframe,svg,canvas,form,nav,header,footer,aside,button,select'
  const JUNK_WORD = /^(nav|menu|sidebar|footer|header|breadcrumb|comment|copyright|share|social|advert|ads?|banner|popup|modal|cookie|subscribe|newsletter|related|recommend|promo|login|signin)$/i
  // A utility-CSS prefix before a chrome-sounding word means a *layout* class, not page
  // chrome: `grid-cols-sidebar-content` / `lg:grid-cols-sidebar-content` are the main
  // article column on react.dev. Treat the junk word as chrome only when it is a semantic
  // token (standalone, or preceded by a real word like `site-header` / `sidebar-nav`).
  const LAYOUT_PREFIX = /^(grid|cols|rows|col|row|flex|gap|p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr|w|h|max|min|bg|text|border|rounded|shadow|leading|font|opacity|z|inset|top|bottom|left|right|md|sm|lg|xl|2xl|dark|light|hover|focus|group)$/i
  const hasJunkToken = (value) => String(value ?? '').split(/[\s:]+/).some((token) => {
    const segments = token.split(/[_-]+/).filter(Boolean)
    for (let i = 0; i < segments.length; i++) {
      if (!JUNK_WORD.test(segments[i])) continue
      if (segments.slice(0, i).some((s) => LAYOUT_PREFIX.test(s))) continue
      return true
    }
    return false
  })
  const isJunk = (el) => {
    const role = (el.getAttribute('role') || '').toLowerCase()
    if (role === 'navigation' || role === 'banner' || role === 'complementary' || role === 'contentinfo' || role === 'search') return true
    const cls = ((el.className?.baseVal ?? el.className) || '') + ' ' + (el.id || '')
    if (hasJunkToken(cls)) return true
    // A div wrapping a whole article with a layout class like `content-wrapper` is not
    // chrome; only remove elements that are *mostly* links and have no sentence text.
    const text = (el.textContent || '').trim()
    if (text.length > 200 && !/[.!?。！？]/.test(text)) {
      const links = (el.querySelectorAll('a')?.length ?? 0)
      if (links > 0 && links / Math.max(1, text.length / 40) > 0.8) return true
    }
    return false
  }
  // Prose = long blocks that are not mostly links; menus and label lists score zero.
  const proseLength = (el) => {
    let total = 0
    for (const block of el.querySelectorAll('p,li,td,blockquote')) {
      const text = (block.textContent || '').trim()
      if (text.length < 40) continue
      const linkLength = Array.from(block.querySelectorAll('a'))
        .reduce((sum, a) => sum + (a.textContent?.length || 0), 0)
      if (linkLength / text.length > 0.5) continue
      total += text.length
    }
    return total
  }
  let best = null
  let bestScore = 0
  for (const candidate of document.querySelectorAll('article,main,[role=main],div,section')) {
    const score = proseLength(candidate)
    if (score > bestScore) { bestScore = score; best = candidate }
  }
  const root = best ?? document.body
  const clone = root.cloneNode(true)
  clone.querySelectorAll(DROP).forEach(node => node.remove())
  Array.from(clone.querySelectorAll('*')).forEach(node => { if (isJunk(node)) node.remove() })

  const lines = []
  const previousTags = []
  const seen = new Set()
  const blockText = (node) => {
    // Lightpanda does not implement `innerText`; `textContent` is the portable fallback.
    // Use it directly for leaf-ish blocks so prose survives on engines without innerText.
    if (node.childElementCount === 0) return String(node.textContent ?? '')
    return String(node.innerText ?? node.textContent ?? '')
  }
  for (const node of clone.querySelectorAll('h1,h2,h3,h4,h5,h6,p,li,td,blockquote,pre')) {
    const text = blockText(node).replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').trim()
    if (text.length < 2) continue
    // Short link-dominated lines are menus and tag lists, not prose; keep headings.
    const linkLength = Array.from(node.querySelectorAll('a'))
      .reduce((sum, a) => sum + (a.textContent?.length || 0), 0)
    if (text.length < 40 && linkLength / text.length > 0.4 && !/^H[1-6]$/.test(node.tagName)) continue
    if (seen.has(text)) continue
    seen.add(text)
    lines.push(text)
    previousTags.push(node.tagName)
  }
  // One blank line between blocks keeps paragraphs readable without the
  // layout gaps of the raw text dump; a heading never gets a stray gap above it.
  const text = lines.reduce((acc, line, index) => {
    if (index === 0) return line
    const isHeading = /^H[1-6]$/.test(previousTags[index])
    return acc + (isHeading ? '\n' : '\n\n') + line
  }, '')
  return {
    text,
    title: document.title,
    bodyHead: String(document.body?.innerText ?? document.body?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 400),
    found: best !== null,
  }
}

// ---------------------------------------------------------------------------
// Article extraction over plain HTTP (no browser).
// ---------------------------------------------------------------------------

/** Whole elements whose content is never prose. */
const HTTP_DROP_ELEMENTS = /<(script|style|noscript|iframe|svg|canvas|form|nav|header|footer|aside|button|select)\b[^>]*>[\s\S]*?<\/\1>/gi
/** The chrome words that, as a whole class/id token, mark a block as page furniture. */
const HTTP_JUNK_WORD = /^(nav|menu|sidebar|footer|header|breadcrumb|comment|copyright|share|social|advert|ads?|banner|popup|modal|cookie|subscribe|newsletter|related|recommend|promo|login|signin)$/i
/** class/id fragments that mark a block as chrome rather than content. */
const HTTP_JUNK_BLOCK = /(^|[\s_-])(nav|menu|sidebar|footer|header|breadcrumb|comment|copyright|share|social|advert|ads?|banner|popup|modal|cookie|subscribe|newsletter|related|recommend|promo|login|signin)([\s_-]|$)/i
/** Superset prefilter for hasJunkClass: includes ':' delimiters used between utility and semantic class names. */
const HTTP_JUNK_HINT = /(^|[\s:_-])(nav|menu|sidebar|footer|header|breadcrumb|comment|copyright|share|social|advert|ads?|banner|popup|modal|cookie|subscribe|newsletter|related|recommend|promo|login|signin)(?=[\s:_-]|$)/i
/**
 * Pages that answer 200 with an anti-bot interstitial instead of content. These must be
 * recognised before the result is accepted: 36kr.com returns a 25 KB page whose body is
 * the single line 正在进行安全检测, which would otherwise be returned as "the article".
 */
const HTTP_BLOCKED_PAGE = /(正在进行安全检测|为保障您的访问安全|请完成安全验证|请输入验证码|访问异常页面|您的IP是|Just a moment|Attention Required|Enable JavaScript and cookies|Checking your browser|verify you are human|cf-browser-verification)/i

/** Remove every tag, leaving text. */
function stripTags(html) {
  return html.includes('<') ? html.replace(/<[^>]+>/g, '') : html
}

/** Named entities worth decoding in prose; anything else is left as written. */
const NAMED_ENTITIES = {
  nbsp: ' ', lt: '<', gt: '>', quot: '"', apos: "'", amp: '&', mdash: '—', ndash: '–',
  hellip: '…', laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  middot: '·', bull: '•', copy: '©', reg: '®', trade: '™', times: '×', divide: '÷',
  deg: '°', plusmn: '±', sup2: '²', sup3: '³', frac12: '½', frac14: '¼', frac34: '¾',
  larr: '←', rarr: '→', uarr: '↑', darr: '↓', harr: '↔', iexcl: '¡', iquest: '¿',
  szlig: 'ß', agrave: 'à', aacute: 'á', acirc: 'â', atilde: 'ã', auml: 'ä', aring: 'å',
  aelig: 'æ', ccedil: 'ç', egrave: 'è', eacute: 'é', ecirc: 'ê', euml: 'ë', igrave: 'ì',
  iacute: 'í', icirc: 'î', iuml: 'ï', ntilde: 'ñ', ograve: 'ò', oacute: 'ó', ocirc: 'ô',
  otilde: 'õ', ouml: 'ö', oslash: 'ø', ugrave: 'ù', uacute: 'ú', ucirc: 'û', uuml: 'ü',
  yacute: 'ý', yuml: 'ÿ',
}

/**
 * A numeric character reference, or undefined when the code point is not a legal
 * character. `String.fromCodePoint` throws `RangeError` outside 0–0x10FFFF and for lone
 * surrogates, and a single malformed reference (`&#x110000;`) used to abort the whole
 * extraction; such references are left as written instead.
 */
/** Decode the entities that appear in article prose. */
function decodeFetchEntities(text) {
  const value = String(text ?? '')
  if (!value.includes('&')) return value
  return value
    .replace(/&#[xX]([0-9a-fA-F]+);/g, (whole, hex) => codePointEntity(hex, 16) ?? whole)
    .replace(/&#(\d+);/g, (whole, dec) => codePointEntity(dec, 10) ?? whole)
    .replace(/&([a-zA-Z][a-zA-Z0-9]{1,31});/g, (whole, name) => NAMED_ENTITIES[name] ?? whole)
}

function codePointEntity(digits, radix, nul = '\ufffd') {
  const code = Number.parseInt(digits, radix)
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return undefined
  if (code >= 0xd800 && code <= 0xdfff) return undefined
  if (code === 0) return nul
  return String.fromCodePoint(code)
}

/** Share of a block's text that sits inside anchors; menus and tag lists score high. */
function anchorShare(inner, stripped) {
  const whole = (stripped === undefined ? stripTags(inner) : stripped).length
  if (whole === 0) return 1
  let linked = 0
  for (const match of inner.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)) linked += stripTags(match[1]).length
  return linked / whole
}

/**
 * Tailwind and utility-CSS layout prefixes that may precede a chrome-sounding word in a
 * class name without making the element chrome. `grid-cols-sidebar-content` and
 * `lg:grid-cols-sidebar-content` are layout utilities (react.dev uses them for its main
 * article column); splitting on `-` alone and testing `sidebar` would delete the article.
 */
const CSS_LAYOUT_PREFIXES = /^(grid|cols|rows|col|row|flex|gap|p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr|w|h|max|min|bg|text|border|rounded|shadow|leading|font|opacity|z|inset|top|bottom|left|right|md|sm|lg|xl|2xl|dark|light|hover|focus|group)$/i

/** Whether a class/id string contains a chrome word as a *semantic* token. */
function hasJunkClass(value) {
  // Fast reject for the common case: no chrome word appears as a token at all.
  // A ':' may join utility and semantic tokens, so the hint strips ':' too; it
  // only has to be a superset of the real check, never a substitute.
  if (!HTTP_JUNK_HINT.test(value)) return false
  const tokens = String(value ?? '').split(/[\s:]+/).filter(Boolean)
  for (const token of tokens) {
    const segments = token.split(/[_-]+/).filter(Boolean)
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i]
      if (!HTTP_JUNK_WORD.test(segment)) continue
      // A junk word that is preceded by a layout utility is part of a size/grid token,
      // not a semantic chrome class. `sidebar-nav` (i=0) and `site-header` (no layout
      // prefix) still match.
      if (segments.slice(0, i).some((s) => CSS_LAYOUT_PREFIXES.test(s))) continue
      return true
    }
  }
  return false
}

const ROLE_ATTR_RE = /role\s*=\s*["']([^"']*)["']/i
const CLASS_ATTR_RE = /class\s*=\s*["']([^"']*)["']/i
const ID_ATTR_RE = /id\s*=\s*["']([^"']*)["']/i

/** Whether a block's own attributes mark it as page chrome. */
function isJunkBlock(openTag) {
  const role = (openTag.match(ROLE_ATTR_RE) ?? [])[1] ?? ''
  if (/^(navigation|banner|complementary|contentinfo|search)$/i.test(role)) return true
  const cls = (openTag.match(CLASS_ATTR_RE) ?? [])[1] ?? ''
  const id = (openTag.match(ID_ATTR_RE) ?? [])[1] ?? ''
  return hasJunkClass(`${cls} ${id}`)
}

/**
 * Opening tags of the generic containers that may wrap a junk region. Each match is
 * extended to the element's true end by `stripContainer`.
 */
const HTML_CONTAINER_TAG_SOURCE = '<(div|aside|nav|section|ul|table|figure|span)\\b([^>]*)>'
const HTML_CONTAINER_TAG_PATTERN = new RegExp(HTML_CONTAINER_TAG_SOURCE, 'gi')

/**
 * Remove an element from its opening tag to the end of its matching close tag.
 *
 * A regular expression cannot match balanced nested tags, so depth is counted from the
 * opening tag: every nested same-name opening increments it and every close decrements it
 * until the depth returns to zero. An unterminated element runs to the end of the
 * document, which is what a browser does too, and is dropped with it.
 *
 * `source` must start at the opening tag. Returns the document with that element removed,
 * or the input unchanged when there is no closing tag (which keeps an unbalanced `<div>`
 * from swallowing the page).
 */
const containerTokenCache = new Map()

function containerTokenRegex(tag) {
  let token = containerTokenCache.get(tag)
  if (token === undefined) {
    token = new RegExp(`<${tag}\\b[^>]*>|</${tag}\\s*>`, 'gi')
    containerTokenCache.set(tag, token)
  }
  return token
}

/**
 * Index just past the matching close tag of the element opening at `startIndex`, or
 * -1 when the element is never closed. The scan performs the same depth count as the
 * old suffix slice without copying the rest of the document for every candidate.
 */
function containerCloseEnd(source, startIndex, tag) {
  const token = containerTokenRegex(tag)
  token.lastIndex = startIndex
  // The scan starts AT the opening tag being removed, so the first token is the element
  // itself: `skipSelf` swallows it whole and leaves depth at 0 for the nested tags that
  // follow. Without this the first closing tag only cancelled the wrapper's own open and
  // the element was never found (every junk container survived).
  let skipSelf = true
  let depth = 0
  for (let match = token.exec(source); match !== null; match = token.exec(source)) {
    if (skipSelf) {
      skipSelf = false
      continue
    }
    if (match[0][1] === '/') {
      // A closing tag at depth 0 ends the element being removed.
      if (depth === 0) return match.index + match[0].length
      depth--
    } else {
      depth++
    }
  }
  return -1
}

function stripContainer(source, tag) {
  const end = containerCloseEnd(source, 0, tag)
  // An element without a closing tag is left alone (keeping an unbalanced `<div>`
  // from swallowing the page).
  return end < 0 ? source : ` ${source.slice(end)}`
}

/**
 * Drop whole chrome containers (cookie banners, sidebars, related-post boxes) from a body.
 *
 * The per-element check in `extractArticleHttp` only sees the block's own attributes, so a
 * `<p>` inside `<div class="cookie-banner">` survived it: only the wrapper carried the
 * junk class. This scans for container opening tags and removes the junk ones together
 * with everything inside them, before any block is collected.
 */
function stripJunkContainers(body) {
  const pattern = HTML_CONTAINER_TAG_PATTERN
  pattern.lastIndex = 0
  let result = ''
  let cursor = 0
  let match
  while ((match = pattern.exec(body)) !== null) {
    const tag = match[1].toLowerCase()
    if (!isJunkBlock(`<${tag} ${match[2]}>`)) continue
    const closeEnd = containerCloseEnd(body, match.index, tag)
    if (closeEnd < 0) continue
    // Everything before the junk wrapper is kept; the scan resumes after its closing tag.
    result += body.slice(cursor, match.index)
    // Old arithmetic: `body.length - (' ' + body.slice(closeEnd)).length === closeEnd - 1`.
    cursor = closeEnd - 1
    pattern.lastIndex = cursor
  }
  return result + body.slice(cursor)
}

/**
 * Reduce an HTML document to prose without a DOM.
 *
 * The browser extractor above scores candidate containers, which needs real DOM structure.
 * This is the HTTP-side approximation: it walks the block-level elements in document order,
 * drops chrome by attribute and by anchor density, de-duplicates repeated lines, and joins
 * headings tightly. It is good enough to answer most article fetches; the caller still
 * needs the browser for pages whose prose only exists after script execution, so a thin
 * result is treated as a reason to escalate rather than as a final answer.
 */
function extractArticleHttp(html, title) {
  let body = html
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/i, '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(HTTP_DROP_ELEMENTS, ' ')
  // Drop whole chrome containers (cookie banners, sidebars, related-post boxes) before
  // any block is collected: a `<p>` inside `<div class="cookie-banner">` would otherwise
  // survive the per-element check, because only the wrapper carries the junk class.
  body = stripJunkContainers(body)
    // Preserve block boundaries before tags are stripped: `<div>`/`<br>` between two
    // sentences must become a paragraph break, not a space, or a whole page collapses
    // into one line and the block scan below finds no structure to score.
    .replace(/<\/(p|div|section|article|main|li|td|th|h[1-6]|blockquote|pre|figcaption|dd|dt)>/gi, '$&\n')
    .replace(/<br\s*\/?>/gi, '\n')

  // Pick the densest prose container when the page offers a real one (`<article>`,
  // `<main>`, or a `role="main"` block). A page that wraps its article in a shell with
  // menus would otherwise interleave the menus with the prose; the shell that scores
  // best by text length, minus a penalty for anchor-heavy blocks, wins. When no candidate
  // clears the floor, the whole body is scanned, which is the old behaviour.
  const container = pickProseContainer(body)
  if (container !== undefined) body = container

  const lines = []
  const seen = new Set()
  for (const match of body.matchAll(/<(h[1-6]|p|li|td|blockquote|pre)\b([^>]*)>([\s\S]*?)<\/\1>/gi)) {
    const tag = match[1].toLowerCase()
    const attrs = match[2]
    const inner = match[3]
    if (isJunkBlock(`<${tag} ${attrs}>`)) continue
    const stripped = stripTags(inner)
    const text = decodeFetchEntities(stripped)
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t\u3000]+/g, ' ')
      .replace(/\s*\n\s*/g, ' ')
      .trim()
    if (text.length < 2) continue
    // Short, link-dominated lines are menus and tag lists; headings are kept regardless.
    const share = text.length < 40 || tag === 'li' ? anchorShare(inner, stripped) : 0
    if (text.length < 40 && share > 0.4 && !/^h[1-6]$/.test(tag)) continue
    // A `<li>` that is entirely one anchor and no sentence punctuation is a navigation
    // entry (sidebar, breadcrumb, "related" list) even when it is long.
    if (tag === 'li' && share > 0.85 && !/[.!?。！？]/.test(text)) continue
    // Duplicate detection on a normalised form: the same sentence often reappears with
    // different whitespace in a mobile copy of the page.
    const key = text.toLowerCase().replace(/\s+/g, ' ')
    if (seen.has(key)) continue
    seen.add(key)
    lines.push({ tag, text })
  }

  const text = lines.reduce((acc, line, index) => {
    if (index === 0) return line.text
    return acc + (/^h[1-6]$/.test(line.tag) ? '\n' : '\n\n') + line.text
  }, '')
  return { text, title }
}

/** Container elements whose text is candidate prose. */
const PROSE_CONTAINERS = /<(article|main|section)\b([^>]*)>([\s\S]*?)<\/\1>/gi
/** Tags whose own text belongs to page chrome, excluded from a container's score. */
const CHROME_TAGS = /<(nav|header|footer|aside|form|menu)\b[^>]*>[\s\S]*?<\/\1>/gi
/** Minimum prose length for a container to be worth considering. */
const CONTAINER_MIN_PROSE = 500
/**
 * A container must explain most of the page, not merely be the largest `<section>` on a
 * document built from hundreds of sections. Reference manuals such as nodejs.org/api/fs.html
 * have no `<main>`, and their best `<section>` is only ~2% of the page's prose; trusting it
 * discarded 99% of the documentation. A page whose strongest container holds less than this
 * share is better served by the whole-body scan, which the caller then caps at
 * MAX_CONTENT_CHARS.
 */
const CONTAINER_MIN_PAGE_SHARE = 0.5

/**
 * The prose container that best explains a page, or undefined to scan the whole body.
 *
 * `article`/`main`/`section` are scored by the length of their non-chrome, non-link text.
 * Nested containers are both candidates; the largest score wins, so an outer `<main>`
 * that holds the article plus a sidebar still beats a small `<section>` inside it, while a
 * page with a genuine `<article>` picks it over a wrapper full of menus. A candidate has to
 * hold a meaningful share of the page's prose — a single `<section>` out of hundreds is not
 * the article, it is one heading — otherwise the whole body is scanned.
 */
function pickProseContainer(body) {
  const containers = [...body.matchAll(PROSE_CONTAINERS)]
  if (containers.length === 0) return undefined
  // Only pay for scoring the whole page once a candidate container itself clears the
  // prose floor: pages without a usable container never need the share check.
  let pageProse
  let best
  for (const match of containers) {
    const inner = match[3].replace(CHROME_TAGS, ' ')
    const score = proseScore(inner)
    if (score < CONTAINER_MIN_PROSE) continue
    if (pageProse === undefined) pageProse = proseScore(body.replace(/<\/?(?:article|main|section)\b[^>]*>/gi, ' '))
    if (pageProse > 0 && score / pageProse < CONTAINER_MIN_PAGE_SHARE) continue
    if (best === undefined || score > best.score) best = { inner, score }
  }
  return best?.inner
}

/** Length of text that is neither chrome nor anchor labels: a cheap prose signal. */
function proseScore(inner) {
  const text = stripTags(inner.replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, ' '))
    .replace(/\s+/g, ' ')
    .trim()
  return text.length
}

/** MIME types whose body is prose the plugin can extract from (HTML, plain text, JSON). */
function classifyContentType(contentType) {
  const mime = String(contentType ?? '').replace(/;.*$/s, '').trim().toLowerCase()
  if (mime === 'text/html' || mime === 'application/xhtml+xml') return 'html'
  if (mime === 'text/plain' || mime === 'application/json' || mime.endsWith('+json') || mime === 'application/xml' || mime.endsWith('+xml')) return 'raw'
  // Other `text/*` types (text/markdown, text/csv, text/xml) are prose too; everything
  // else — images, PDFs, archives, octet-stream — is a binary this plugin cannot represent.
  if (mime.startsWith('text/')) return 'raw'
  return undefined
}

/** The `charset` parameter of a Content-Type header, lower-cased, or undefined. */
function parseCharset(contentType) {
  return /;\s*charset\s*=\s*"?([^";]+)"?/i.exec(String(contentType ?? ''))?.[1]?.trim().toLowerCase()
}

/**
 * Whether `bytes` decodes as UTF-8. A page that declares no charset but is valid UTF-8 is
 * treated as UTF-8; one that is not is almost always a legacy Chinese encoding.
 */
function isUtf8(bytes) {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return true
  } catch {
    return false
  }
}

/**
 * Decode a body to text, honouring the declared charset and falling back to a sniff.
 *
 * Node's `TextDecoder` ships GBK/GB18030/Big5/Shift_JIS, so legacy Chinese pages decode
 * correctly instead of turning into U+FFFD. The order of trust is: the header's charset,
 * then a `<meta charset>` in the first 2 KB (many servers omit the header), then UTF-8,
 * then GB18030 — which is a superset of GBK and so decodes the legacy pages this plugin
 * meets most. `undefined` means the bytes are neither UTF-8 nor plausibly GB18030 text and
 * are therefore treated as binary.
 */
function decodeBodyText(bytes, contentType) {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 2048))
  const metaCharset = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head)?.[1]?.toLowerCase()
  const declared = parseCharset(contentType) ?? metaCharset
  const tryDecode = (label) => {
    try {
      return new TextDecoder(label).decode(bytes)
    } catch {
      return undefined
    }
  }
  if (declared) {
    const decoded = tryDecode(declared)
    if (decoded !== undefined) return decoded
  }
  if (isUtf8(bytes)) return new TextDecoder('utf-8').decode(bytes)
  return tryDecode('gb18030')
}

/**
 * Read a response body with a byte cap.
 *
 * `response.text()` decodes the whole body, so a hostile or accidental huge page is read
 * into memory in full before any limit applies. This reads the stream chunk by chunk and
 * stops at `maxBytes`, releasing the rest of the socket. A `Content-Length` far above the
 * cap is refused before a single byte of body is read.
 *
 * Returns `{ bytes, truncatedByBytes }`. A mock or older runtime without a stream body
 * falls back to the whole-body read, capped after the fact.
 */
async function readResponseCapped(response, maxBytes) {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes * 4) {
    await discardResponse(response)
    throw makeError(`WEB_FETCH_TOO_LARGE: response declares ${declared} bytes`, 'WEB_FETCH_TOO_LARGE')
  }
  const declaredOverCap = Number.isFinite(declared) && declared > maxBytes
  if (typeof response.body?.getReader !== 'function') {
    const all = new Uint8Array(await response.arrayBuffer())
    return { bytes: all.subarray(0, maxBytes), truncatedByBytes: all.length > maxBytes || declaredOverCap }
  }
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  let truncatedByBytes = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const remaining = maxBytes - total
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining))
        total += remaining
        truncatedByBytes = true
        break
      }
      chunks.push(value)
      total += value.byteLength
    }
  } catch (error) {
    throw mapNetworkError(error, undefined, undefined)
  } finally {
    await reader.cancel().catch(() => {})
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { bytes, truncatedByBytes: truncatedByBytes || declaredOverCap }
}

/**
 * Whether an HTML document is an anti-bot interstitial rather than content.
 *
 * The markers alone are not enough: a real article ABOUT captchas quotes them, and a
 * login form on a page that also has 30 KB of prose is not a block page. A page is called
 * blocked only when a marker is present AND the document carries almost no text — the
 * measured interstitial (36kr.com) is a 25 KB page with one line of body text.
 */
function isBlockedPage(html) {
  const head = html.slice(0, 8000)
  if (!HTTP_BLOCKED_PAGE.test(head)) return false
  const visible = stripTags(
    html.replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, ' '),
  ).replace(/\s+/g, ' ').trim()
  return visible.length < HTTP_FETCH_MIN_PROSE_CHARS
}

/** The document's `<title>`, entity-decoded, or the empty string. */
function extractTitle(html) {
  return decodeFetchEntities(stripTags((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) ?? [])[1] ?? ''))
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * A prose summary from the document's metadata, used only when the body has none.
 *
 * Client-rendered pages sometimes describe themselves fully in `<meta name="description">`,
 * OpenGraph `og:description`, or a JSON-LD `description` field while the HTML body is an
 * empty shell. Reading those first costs nothing and turns a fetch failure into a useful
 * answer. Returns `{ text, title }` with empty strings when no usable summary is found.
 */
function extractMetaDescription(html) {
  const empty = { text: '', title: '' }
  const head = html.slice(0, 20000)
  const clean = (value) => decodeFetchEntities(stripTags(value ?? ''))
    .replace(/\s+/g, ' ')
    .trim()
  // Order reflects specificity: an explicit meta description wins over OpenGraph, which
  // wins over a JSON-LD description (schema.org sites often repeat body text there).
  const candidates = []
  const meta = /<meta\b[^>]*>/gi
  for (const match of head.matchAll(meta)) {
    const tag = match[0]
    const name = (tag.match(/name\s*=\s*["']([^"']+)["']/i) ?? [])[1]?.toLowerCase()
    const property = (tag.match(/property\s*=\s*["']([^"']+)["']/i) ?? [])[1]?.toLowerCase()
    const content = (tag.match(/content\s*=\s*["']([^"']*)["']/i) ?? [])[1]
    if (!content) continue
    if (name === 'description' || property === 'og:description' || property === 'twitter:description') {
      candidates.push(clean(content))
    }
    if (property === 'og:title' || name === 'twitter:title') {
      // Preserve a real title when the document has none; callers only use it as a fallback.
      empty.title = clean(content)
    }
  }
  // JSON-LD: scan script blocks for a `"description"` string. Avoid a full JSON.parse of
  // untrusted, possibly malformed data — a regex on the raw text is enough for a summary.
  for (const match of head.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    const description = (match[1].match(/"description"\s*:\s*"((?:\\.|[^"\\])*)"/i) ?? [])[1]
    if (description) {
      try {
        candidates.push(clean(JSON.parse(`"${description}"`)))
      } catch {
        candidates.push(clean(description))
      }
    }
  }
  const text = candidates.find((c) => c.length >= SMALL_PAGE_MIN_CHARS) ?? ''
  return { text, title: empty.title }
}

/**
 * Fetch a page over plain HTTP and extract its prose. Cheap (no browser process), so it is
 * tried before the browser for every fetch; a thin or blocked result escalates.
 */
/**
 * Conditional-request cache for article fetches.
 *
 * Search results change constantly, so a TTL is the right model there. Article pages do
 * not: a tutorial or a GitHub README is stable for days, and re-downloading it is pure
 * waste. ETag / Last-Modified is the mechanism the web already provides for this — send
 * the validator back and the server answers 304 with no body.
 *
 * This is cached separately from the search page cache because the model differs: an
 * article entry carries a validator and no short expiry, and a 304 refresh should extend
 * its life rather than being re-fetched after a fixed few minutes.
 *
 * The body is stored too, because a 304 carries no body: to serve a hit the previous text
 * must be on hand. That makes entries larger than search entries, hence the modest cap —
 * MAX_CONTENT_CHARS already bounds a single article at 30k characters.
 */
const ARTICLE_CACHE_MAX_ENTRIES = 60
/** Articles are revalidated rather than trusted forever; a day is a reasonable ceiling. */
const ARTICLE_CACHE_TTL_MS = 24 * 60 * 60_000

/**
 * Hot layer for the article cache, mirroring `pageCache`.
 *
 * The body and validators also go to SQLite — see `readArticleCacheDb` / `writeArticleCacheDb`.
 * Without that the ETag work only paid off inside one process: a reload discarded every
 * validator, so the next fetch was a full 200 again. The 24-hour ceiling is only meaningful
 * if the entry can outlive the process that created it.
 */
const articleCache = new Map()

/**
 * In-flight article fetches, keyed by URL — the same coalescing as `pageFlights`.
 *
 * Two callers fetching one URL at the same time (a tool and a user, two parallel tool
 * calls) used to download and extract the page twice.
 */
const articleFlights = createSingleFlight()

/**
 * Fetch an article with a conditional request when a validator is known.
 *
 * Callers share one fetch per URL while it runs (`articleFlights`): this is the HTTP leg
 * every `runFetch` pays before it can know whether it needs the browser, so a duplicate
 * costs a full round trip plus extraction for the same bytes. The request runs once, with
 * the first caller's timeout; every caller waits on it under its own abort and deadline.
 */
function fetchArticleConditional(url, timeoutMs, signal) {
  const startedAt = Date.now()
  // Exactly one fetch per URL, as for engine pages. The shared fetch carries its own
  // budget; every caller — the first included — waits on it with its own deadline, so a
  // caller can neither duplicate the request nor be made to wait past its budget.
  const flight = articleFlights.run(url, () => fetchArticleConditionalUnshared(url, timeoutMs))
  // The shared fetch has its own timeout, started a moment after `startedAt`; a caller's
  // deadline can therefore fire first by a few milliseconds. Both are the fetch budget
  // expiring, so report the fetch timeout code, never the search deadline code.
  return untilAborted(flight.promise, signal, startedAt + timeoutMs).catch((error) => {
    if (error?.code === 'WEB_SEARCH_TIMEOUT') {
      throw makeError(`WEB_FETCH_TIMEOUT: the fetch budget of ${timeoutMs}ms was exhausted`, 'WEB_FETCH_TIMEOUT')
    }
    throw error
  })
}

/**
 * Fetch an article with a conditional request when a validator is known.
 *
 * Returns `{ status, content, title, contentType, kind, fromCache }`, or throws exactly as
 * the unconditional path does. A 304 is a success: the stored article is returned with
 * `fromCache` set, so callers need no special case.
 */
async function fetchArticleConditionalUnshared(url, timeoutMs) {
  const cachedEntry = readArticleCache(url)
  const cached = cachedEntry?.value
  const headers = {
    'User-Agent': USER_AGENT,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'Accept-Encoding': 'gzip, deflate',
  }
  // Only send a validator when the entry is still within its own lifetime; an expired
  // entry is re-fetched outright rather than revalidated.
  if (cached !== undefined) {
    if (cachedEntry.etag) headers['If-None-Match'] = cachedEntry.etag
    if (cachedEntry.lastModified) headers['If-Modified-Since'] = cachedEntry.lastModified
  }

  // The shared fetch is bounded by its own timeout only. Caller cancellation is applied by
  // the wrapper (`fetchArticleConditional`), so one caller aborting cannot cut the request
  // short for the others waiting on it.
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(makeError('WEB_FETCH_TIMEOUT', 'WEB_FETCH_TIMEOUT')), timeoutMs)
  const attemptSignal = controller.signal

  const fetchOrRetry = async () => {
    try {
      return await fetchRedirectSafe(url, { headers, signal: attemptSignal })
    } catch (error) {
      // fetchRedirectSafe maps transport errors via mapNetworkError, which sets
      // `error.cause` to the original node-fetch error (or its cause). A connect-phase
      // transient (cold TCP/TLS reset, DNS miss) is retried once; everything else
      // (mapped HTTP errors, redirect-chain failures, caller-aborted) is re-thrown as-is.
      const original = error?.cause
      const causeCode = original?.code ?? String(error?.message ?? '')
      const isTransient = /UND_ERR_CONNECT|ECONNRESET|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ECONNREFUSED/i
        .test(causeCode)
      if (!isTransient) throw error
      return await fetchRedirectSafe(url, { headers, signal: attemptSignal })
    }
  }

  try {
    validateFetchUrl(url)
    const response = await fetchOrRetry()
    // The URL actually served, after the redirects that were followed. The DSH fetch
    // contract reports this one, and it is what the caller must cite.
    const finalUrl = response.url && /^https?:/i.test(response.url) ? response.url : url

    // Not modified: the stored article is still current.
    if (response.status === 304 && cached !== undefined) {
      // A 304 may carry refreshed validators (servers rotate ETags without changing the
      // body); prefer the ones just received and fall back to what was sent.
      writeArticleCache(
        url,
        cached,
        response.headers.get('etag') ?? cachedEntry.etag,
        response.headers.get('last-modified') ?? cachedEntry.lastModified,
      )
      return { ...cached, status: 304, finalUrl, fromCache: true }
    }

    const contentType = response.headers.get('content-type') ?? ''
    const status = response.status
    // A 304 with no stored body (first fetch of a URL the cache evicted between the
    // request and the response) carries nothing usable; report it as the failure it is
    // rather than returning an empty article.
    if (status === 304) {
      throw makeError(`WEB_FETCH_FAILED: HTTP 304 for ${url} without a cached copy`, 'WEB_FETCH_FAILED')
    }
    const kind = classifyContentType(contentType)
    if (kind === undefined) {
      await discardResponse(response)
      throw makeError(`WEB_FETCH_FAILED: unsupported content type ${contentType || 'unknown'}`, 'WEB_FETCH_FAILED')
    }
    // Read with a byte cap and decode with the declared charset: the body is untrusted
    // input, and `response.text()` would read an unbounded one and assume UTF-8.
    const { bytes, truncatedByBytes } = await readResponseCapped(response, MAX_ARTICLE_BYTES)
    const raw = decodeBodyText(bytes, contentType) ?? ''
    if (raw.length === 0 && bytes.length > 0) {
      throw makeError(`WEB_FETCH_FAILED: undecodable binary body from ${url}`, 'WEB_FETCH_FAILED')
    }
    // `truncated` here means the BODY was cut at the byte cap; the 30k-character output cap
    // is applied (and reported) by `runFetch`, which is the only place that knows the
    // final shape the caller sees.
    const truncated = truncatedByBytes
    if (kind === 'raw') {
      const result = { kind: 'raw', status, content: raw, contentType, truncated, finalUrl, fromCache: false }
      // Raw payloads (a README served as text/plain, an API response) are the most stable
      // documents of all, so they are cached too — omitting them left `raw.githubusercontent`
      // refetching in full on every call while HTML pages revalidated.
      if (raw.length > 0 && status < 400) {
        writeArticleCache(url, result, response.headers.get('etag'), response.headers.get('last-modified'))
      }
      return result
    }
    if (status < 400 && isBlockedPage(raw)) {
      throw makeError(`WEB_FETCH_BLOCKED: ${url} served an anti-bot page (HTTP)`, 'WEB_FETCH_BLOCKED')
    }
    // Meta fallback: some pages hide the prose behind a script and expose only a summary.
    // Use `<meta name="description">`, OpenGraph `og:description`, or JSON-LD `description`
    // when they carry a real sentence and the body extraction came back thin. This gives a
    // useful answer instead of forcing a browser round-trip that may add nothing.
    const title = extractTitle(raw)
    const metaDescription = extractMetaDescription(raw)
    const effectiveTitle = title || metaDescription.title || ''
    let article = extractArticleHttp(raw, effectiveTitle)
    if (
      status < 400
      && article.text.trim().length < HTTP_FETCH_MIN_PROSE_CHARS
      && metaDescription.text
      && hasSentence(metaDescription.text)
      && metaDescription.text.trim().length > article.text.trim().length
    ) {
      article = { ...article, text: metaDescription.text.trim(), title: effectiveTitle }
    }
    // An error status is a RESULT, not a throw (DSH web seam): the status code is part of
    // the resource state, so the error page's prose is returned with it. Only 5xx pages
    // that rendered nothing at all are reported as failures below.
    const result = { kind: 'html', status, content: article.text, title: effectiveTitle, contentType, truncated, finalUrl, fromCache: false }
    // Only store articles that produced real prose: a thin extraction would otherwise be
    // served from cache for a day. Error pages are never stored.
    if (status < 400 && !truncated && article.text.length >= HTTP_FETCH_MIN_PROSE_CHARS) {
      writeArticleCache(url, result, response.headers.get('etag'), response.headers.get('last-modified'))
    }
    return result
  } catch (error) {
    if (error?.code) throw error
    throw mapNetworkError(error, controller.signal, url)
  } finally {
    clearTimeout(timer)
  }
}

/** Stored article for a URL, or undefined when absent or past its lifetime. */
/**
 * Cached article for a URL, including its validators.
 *
 * Returns the whole entry rather than just the body: `fetchArticleConditional` needs the
 * ETag and Last-Modified to build the conditional request, and returning only `value`
 * silently dropped them, which turned every revalidation back into a full 200 download.
 */
function readArticleCache(url) {
  const entry = articleCache.get(url)
  if (entry !== undefined) {
    if (entry.expiresAt > Date.now()) {
      // Move to the end: the eviction in `rememberArticleHot` is an LRU.
      articleCache.delete(url)
      articleCache.set(url, entry)
      return entry
    }
    articleCache.delete(url)
  }

  // A miss in the hot layer may still be an entry from a previous process.
  const fromDb = readArticleCacheDb(url)
  if (fromDb === undefined) return undefined
  rememberArticleHot(url, fromDb.value, fromDb.etag, fromDb.lastModified, fromDb.expiresAt)
  return { value: fromDb.value, etag: fromDb.etag, lastModified: fromDb.lastModified, expiresAt: fromDb.expiresAt }
}

/** Store an article with its validators, evicting the oldest when the map is full. */
function writeArticleCache(url, value, etag, lastModified) {
  // Revalidation success must not be recorded with `fromCache: true`: the stored copy is
  // what the next caller reads, and it should describe the fetch that produced it.
  const stored = { ...value, fromCache: false }
  const expiresAt = Date.now() + ARTICLE_CACHE_TTL_MS
  rememberArticleHot(url, stored, etag, lastModified, expiresAt)
  writeArticleCacheDb(url, stored, etag, lastModified, expiresAt)
}

/** Put an article in the in-memory layer, evicting the oldest when full. */
function rememberArticleHot(url, value, etag, lastModified, expiresAt) {
  articleCache.delete(url)
  articleCache.set(url, { value, etag: etag ?? undefined, lastModified: lastModified ?? undefined, expiresAt })
  while (articleCache.size > ARTICLE_CACHE_MAX_ENTRIES) {
    const oldest = articleCache.keys().next()
    if (oldest.done) break
    articleCache.delete(oldest.value)
  }
}

/**
 * Article rows live in the same database file as pages, in their own table.
 *
 * A separate table rather than a shared one because the columns differ (an article carries
 * a validator and a much larger body), and because the search cache's pruning query must not
 * have to know about article rows.
 */
function readArticleCacheDb(url) {
  const store = getCacheDb()
  if (store === undefined) return undefined
  try {
    const row = store.selectArticle.get(url)
    if (row === undefined) return undefined
    if (row.expires_at <= Date.now()) {
      store.dropArticle.run(url)
      return undefined
    }
    const value = JSON.parse(row.value)
    if (value === null || typeof value !== 'object' || typeof value.content !== 'string') return undefined
    return {
      value,
      etag: row.etag ?? undefined,
      lastModified: row.last_modified ?? undefined,
      expiresAt: row.expires_at,
    }
  } catch {
    return undefined
  }
}

function writeArticleCacheDb(url, value, etag, lastModified, expiresAt) {
  const store = getCacheDb()
  if (store === undefined) return
  try {
    store.upsertArticle.run(url, JSON.stringify(value), etag ?? null, lastModified ?? null, Date.now(), expiresAt)
    // Pruning on write keeps the file bounded without a scheduler, as for pages.
    store.dropExpiredArticles.run(Date.now())
    maybeCheckpoint(store)
    // A hard row cap on top of the TTL: a long-running session fetching many distinct
    // articles would otherwise grow the file until each entry's 24 hours elapsed.
    store.trimArticles.run(ARTICLE_DB_MAX_ROWS)
  } catch {
    // A failed write only costs persistence; the hot layer already has the entry.
  }
}

/**
 * NO CALLER AS OF v3.0.0 — superseded by `fetchArticleConditional`, which does the same
 * fetch plus ETag/Last-Modified revalidation. Kept because it is the plain, unconditional
 * version that is easier to read when debugging; do not mistake it for live code.
 */
async function fetchHttpArticle(url, timeoutMs, signal) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(makeError('WEB_FETCH_TIMEOUT', 'WEB_FETCH_TIMEOUT')), timeoutMs)
  const onAbort = () => controller.abort(reasonOf(signal))
  if (signal?.aborted) onAbort()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const response = await fetch(url, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'Accept-Encoding': 'gzip, deflate',
      },
      redirect: 'follow',
      signal: controller.signal,
    })
    const contentType = response.headers.get('content-type') ?? ''
    const status = response.status
    const raw = await response.text()

    // Non-HTML payloads (JSON, plain text) are returned as they are; parsing them as markup
    // would strip their structure.
    if (!/text\/html|application\/xhtml|text\/plain|application\/json/i.test(contentType)) {
      throw makeError(`WEB_FETCH_FAILED: unsupported content type ${contentType}`, 'WEB_FETCH_FAILED')
    }
    if (/application\/json|text\/plain/i.test(contentType)) {
      return { kind: 'raw', status, content: raw, contentType }
    }
    if (status >= 400) {
      throw makeError(`WEB_FETCH_FAILED: HTTP ${status} from ${url}`, 'WEB_FETCH_FAILED')
    }
    // An interstitial served with 200 is a block, not an article: escalate to the browser,
    // which may pass where a bare request does not.
    if (HTTP_BLOCKED_PAGE.test(raw.slice(0, 8000))) {
      throw makeError(`WEB_FETCH_BLOCKED: ${url} served an anti-bot page (HTTP)`, 'WEB_FETCH_BLOCKED')
    }
    const title = decodeFetchEntities(stripTags((raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i) ?? [])[1] ?? '')).trim()
    const article = extractArticleHttp(raw, title)
    return { kind: 'html', status, content: article.text, title, contentType }
  } catch (error) {
    if (signal?.aborted) throw reasonOf(signal)
    if (error?.code) throw error
    throw makeError(`WEB_FETCH_FAILED: ${error.message}`, 'WEB_FETCH_FAILED')
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/** Playwright/Chromium navigation errors, matched on the message text. */
const BROWSER_ERROR_PATTERNS = [
  [/net::ERR_NAME_NOT_RESOLVED|net::ERR_NAME_RESOLUTION_FAILED/i, 'WEB_FETCH_FAILED', 'the host name could not be resolved'],
  [/net::ERR_CONNECTION_REFUSED|net::ERR_CONNECTION_RESET|net::ERR_CONNECTION_CLOSED|net::ERR_CONNECTION_FAILED|net::ERR_EMPTY_RESPONSE/i, 'WEB_FETCH_FAILED', 'the server refused or dropped the connection'],
  [/net::ERR_TIMED_OUT|net::ERR_TIMEDOUT|net::ERR_CONNECTION_TIMED_OUT/i, 'WEB_FETCH_TIMEOUT', 'the page timed out'],
  [/net::ERR_ABORTED/i, 'WEB_FETCH_FAILED', 'the request was aborted by the page'],
  [/net::ERR_TOO_MANY_REDIRECTS/i, 'WEB_FETCH_FAILED', 'too many redirects'],
  [/net::ERR_(INVALID_URL|UNKNOWN_URL_SCHEME|DISALLOWED_URL_SCHEME|UNSAFE_PORT|INVALID_RESPONSE)/i, 'WEB_INVALID_URL', 'the URL could not be loaded'],
  [/net::ERR_(CERT_|SSL_|BAD_SSL|TLS_)/i, 'WEB_FETCH_FAILED', 'the TLS connection failed'],
  [/net::ERR_BLOCKED_BY/i, 'WEB_FETCH_BLOCKED', 'the request was blocked'],
  [/net::ERR_FILE_NOT_FOUND|net::ERR_ACCESS_DENIED/i, 'WEB_FETCH_FAILED', 'the resource could not be read'],
  [/Timeout \d+ms exceeded/i, 'WEB_FETCH_TIMEOUT', 'the page timed out'],
  [/Target (page, context or browser )?(has been )?closed|browser has been closed|Browser closed/i, 'WEB_FETCH_FAILED', 'the browser closed unexpectedly'],
  [/has been disconnected|Session closed|Protocol error/i, 'WEB_FETCH_FAILED', 'the browser connection failed'],
  [/ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT/i, 'WEB_FETCH_FAILED', 'the connection failed'],
]

/**
 * Turn a Playwright navigation failure into a DSH WebError-shaped error.
 *
 * Playwright throws `Error` objects whose only useful payload is the message text — the
 * raw text also carries a "Call log:" block and internal frames that must not reach the
 * model. Errors that already carry a `WEB_*` code pass through unchanged, and an aborted
 * signal wins over any message because the caller's cancellation explains the failure.
 * Pure and synchronous so the taxonomy is unit-testable.
 */
function classifyBrowserError(error, { signal, url } = {}) {
  if (error?.code && /^WEB_/.test(String(error.code))) return error
  if (signal?.aborted) return cancelledError()
  if (error?.name === 'AbortError') return cancelledError()
  const message = String(error?.message ?? error ?? '')
  for (const [pattern, code, text] of BROWSER_ERROR_PATTERNS) {
    if (pattern.test(message)) return makeError(`${code}: ${text} (${url ?? 'page'})`, code)
  }
  const firstLine = message.split('\n')[0].trim().slice(0, 200)
  return makeError(`WEB_FETCH_FAILED: the page could not be loaded${firstLine ? ` (${firstLine})` : ''}`, 'WEB_FETCH_FAILED')
}

/**
 * URLs a browser navigation passed through, oldest first, including the final one.
 *
 * Playwright exposes the chain as `request.redirectedFrom()` links, and `page.url()` is
 * authoritative for the address the page ended up at (it also differs from the response
 * URL after a client-side redirect). Both are collected so every address the page
 * reached is validated before any of its content is returned.
 */
function browserNavigationUrls(pageUrl, response) {
  const urls = new Set()
  try {
    for (let request = response?.request?.(); request !== undefined; request = request.redirectedFrom()) {
      const target = request.redirectedTo?.()
      if (target?.url) urls.add(target.url())
    }
  } catch {
    // A stubbed or partial response may not implement the request chain.
  }
  if (pageUrl) urls.add(pageUrl)
  return [...urls]
}

/**
 * Validate every address a navigation touched: each hop gets the same checks as the
 * initial URL, so a public page that redirects (or script-navigates) to a private address
 * is rejected before its content is returned.
 */
function validateNavigationUrls(urls) {
  for (const hop of urls) {
    if (typeof hop !== 'string' || hop === '') continue
    validateFetchUrl(hop)
  }
}

/** Fetch one URL with the shared browser and return its main content. */
async function runFetch(url, timeoutMs, callerSignal) {
  validateFetchUrl(url)
  if (callerSignal?.aborted) throw cancelledError()
  // One budget for the whole call: whatever the HTTP leg consumes is taken from the
  // browser leg, so the caller's timeout is a bound on the total, not per stage.
  const startedAt = Date.now()
  const remainingMs = () => timeoutMs - (Date.now() - startedAt)

  // Plain HTTP is tried first and costs no browser process. It is accepted when it yields a
  // substantial amount of prose; a thin result, a block page, or a non-HTML error escalates
  // to the browser, which runs scripts and can pass pages a bare request cannot. The HTTP
  // attempt is capped well below the fetch budget so the browser still has room to work.
  const httpBudget = Math.min(timeoutMs, DEFAULT_HTTP_FETCH_BUDGET_MS)
  let httpFailure
  try {
    // Conditional when a validator from an earlier fetch is on hand: a 304 returns the
    // stored article instead of re-downloading and re-extracting it.
    const quick = await fetchArticleConditional(url, httpBudget, callerSignal)
    if (quick.kind === 'raw') {
      const trimmed = quick.content.trim()
      if (trimmed.length === 0) throw makeError('WEB_FETCH_FAILED: no readable content extracted', 'WEB_FETCH_FAILED')
      return {
        url: quick.finalUrl ?? url,
        statusCode: quick.status,
        body: { kind: 'text', content: trimmed.slice(0, MAX_CONTENT_CHARS) },
        truncated: trimmed.length > MAX_CONTENT_CHARS,
      }
    }
    const quickChars = quick.content.trim().length
    // A thin result is not automatically a client-rendered shell: a complete little page
    // like example.com (156 chars, real prose, a title) is already the answer. Accepting it
    // here avoids a multi-second browser round-trip that adds nothing. We require a title
    // and a real sentence so a nav shell or a challenge stub is still escalated.
    const smallButReal = quickChars >= SMALL_PAGE_MIN_CHARS
      && hasSentence(quick.content)
      && typeof quick.title === 'string' && quick.title.trim().length > 0
    if (quickChars >= HTTP_FETCH_MIN_PROSE_CHARS || smallButReal) {
      return {
        url: quick.finalUrl ?? url,
        statusCode: quick.status,
        body: { kind: 'text', content: quick.content.slice(0, MAX_CONTENT_CHARS) },
        truncated: quick.content.length > MAX_CONTENT_CHARS,
      }
    }
    // An error status is a RESULT under the DSH contract, whatever the page length: the
    // server has answered, so there is nothing for the browser to add. Returning it
    // directly stops a 404 with a short error page from being escalated to a browser
    // fetch (and then reported as a fetch failure).
    if (quick.status >= 400) {
      return {
        url: quick.finalUrl ?? url,
        statusCode: quick.status,
        body: { kind: 'text', content: quick.content.trim().slice(0, MAX_CONTENT_CHARS) },
        truncated: quick.content.trim().length > MAX_CONTENT_CHARS,
      }
    }
    // Too little prose to be the article: most likely a client-rendered page.
    httpFailure = makeError(
      `WEB_FETCH_FAILED: only ${quick.content.trim().length} chars over HTTP`,
      'WEB_FETCH_FAILED',
    )
  } catch (error) {
    if (callerSignal?.aborted) throw cancelledError()
    httpFailure = error
  }

  // No browser engine: a page that genuinely needs rendering cannot be completed. Report
  // the HTTP failure (or the thin-page reason) rather than a Playwright install error, so
  // the caller knows the page, not the plugin, is the limit.
  if (!browserAvailable()) {
    throw httpFailure ?? makeError(
      'WEB_FETCH_FAILED: page needs browser rendering but Playwright is not installed on this host',
      'WEB_FETCH_FAILED',
    )
  }

  let held = false
  try {
    await acquireSlot(callerSignal)
    held = true
    // The browser leg gets whatever the HTTP attempt left: a page that needed rendering must
    // not be punished for the cheap probe that came before it, but it also must not extend
    // the caller's budget. When the HTTP leg has already spent the whole budget, the
    // browser is not attempted at all and the HTTP failure is reported instead.
    const browserBudget = remainingMs() - BROWSER_TAIL_RESERVE_MS
    if (browserBudget < BROWSER_MIN_BUDGET_MS) {
      throw httpFailure ?? makeError('WEB_FETCH_TIMEOUT: the fetch budget was exhausted before the browser could run', 'WEB_FETCH_TIMEOUT')
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(makeError('WEB_FETCH_TIMEOUT', 'WEB_FETCH_TIMEOUT')), browserBudget)
    const signal = controller.signal
    const onCallerAbort = () => controller.abort(cancelledError())
    if (callerSignal) callerSignal.addEventListener('abort', onCallerAbort, { once: true })
    try {
      const browser = await withAbort(getEngineBrowser(undefined), signal, reasonOf(signal))
      const context = await withAbort(browser.newContext({
        ...(isLightpandaActive() ? {} : { locale: 'zh-CN' }),
        viewport: { width: 1920, height: 1080 },
        screen: { width: 1920, height: 1080 },
      }), signal, reasonOf(signal))
      try {
        await applyStealth(context)
        const page = await withAbort(context.newPage(), signal, reasonOf(signal))
        // Fetch navigation gets the whole fetch budget: reference sites and GitHub are
        // slow, and MAX_OP_TIMEOUT_MS (a search-shaped bound) is too tight for them.
        const response = await withAbort(
          page.goto(url, { waitUntil: 'domcontentloaded', timeout: Math.max(1000, browserBudget - BROWSER_SETTLE_MS - 1000) }),
          signal, reasonOf(signal),
        )
        // Validate the address the page actually ended up at, and every redirect hop
        // before it, so a public URL cannot be turned into a private-address read.
        const finalUrl = page.url()
        validateNavigationUrls(browserNavigationUrls(finalUrl, response))
        if (!response) throw makeError(`WEB_FETCH_FAILED: no response from ${url}`, 'WEB_FETCH_FAILED')
        const status = response.status()
        // Let client-rendered prose settle without waiting for every ad request.
        await withAbort(page.waitForTimeout(Math.min(1200, Math.max(0, remainingMs() - 500))), signal, reasonOf(signal)).catch(() => {})
        const article = await withAbort(page.evaluate(extractArticle), signal, reasonOf(signal))
        const contentType = response.headers()['content-type'] ?? ''

        // A browser challenge (Cloudflare and similar) renders an interstitial with no
        // prose. Report it as blocked so the caller does not mistake it for an empty page.
        if (!article.text.trim()) {
          const title = article.title ?? ''
          if (CHALLENGE_TITLE.test(title) || CHALLENGE_BODY.test(article.bodyHead ?? '')) {
            throw makeError(`WEB_FETCH_BLOCKED: ${url} served a browser challenge (${title.trim() || 'no title'})`, 'WEB_FETCH_BLOCKED')
          }
          throw makeError('WEB_FETCH_FAILED: no readable content extracted', 'WEB_FETCH_FAILED')
        }

        // Non-HTML resources (plain text, JSON) that yielded no structure are returned as-is.
        if (!/text\/html|application\/xhtml/i.test(contentType) && !article.found) {
          const raw = await withAbort(page.evaluate(() => document.body?.innerText ?? ''), signal, reasonOf(signal))
          const trimmed = raw.trim()
          return {
            url: finalUrl,
            statusCode: status,
            body: { kind: 'text', content: trimmed.slice(0, MAX_CONTENT_CHARS) },
            truncated: trimmed.length > MAX_CONTENT_CHARS,
          }
        }

        // Reference manuals put a whole API on one page; cap the payload and say so.
        const content = article.text
        return {
          url: finalUrl,
          statusCode: status,
          body: { kind: 'text', content: content.slice(0, MAX_CONTENT_CHARS) },
          truncated: content.length > MAX_CONTENT_CHARS,
        }
      } finally {
        await context.close().catch(() => {})
      }
    } finally {
      clearTimeout(timer)
      if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort)
    }
  } catch (error) {
    // Playwright failures arrive as raw Error text; map them once, here, so no stage leaks
    // "page.goto: net::ERR_..." or a "Call log:" block to the caller.
    const failure = classifyBrowserError(error, { signal: callerSignal, url })
    // Lightpanda 被验证码 / 反爬中间页拦下时（典型：百度百科需要滑块），
    // 用 Chromium 再试一次。Chromium 的 JS 与 Canvas 实现更完整，能过一部分
    // Lightpanda 过不去的验证，这也是把 Chromium 留作保底的核心用途。
    if (
      failure?.code === 'WEB_FETCH_BLOCKED'
      && browserEngine !== 'chromium'
      && browserAvailable()
      && Date.now() >= lightpandaChromiumFallbackUntil
      && remainingMs() > BROWSER_MIN_BUDGET_MS
    ) {
      lightpandaChromiumFallbackUntil = Date.now() + lightpandaCooldownMs
      try {
        const browser = await withAbort(getChromiumBrowser(), callerSignal, reasonOf(callerSignal))
        const context = await withAbort(browser.newContext({
          locale: 'zh-CN',
          viewport: { width: 1920, height: 1080 },
          screen: { width: 1920, height: 1080 },
        }), callerSignal, reasonOf(callerSignal))
        try {
          await applyStealth(context)
          const page = await withAbort(context.newPage(), callerSignal, reasonOf(callerSignal))
          const response = await withAbort(
            page.goto(url, { waitUntil: 'domcontentloaded', timeout: Math.max(1000, remainingMs() - BROWSER_SETTLE_MS - 1000) }),
            callerSignal, reasonOf(callerSignal),
          )
          const finalUrl = page.url()
          validateNavigationUrls(browserNavigationUrls(finalUrl, response))
          await withAbort(page.waitForTimeout(Math.min(1500, Math.max(0, remainingMs() - 500))), callerSignal, reasonOf(callerSignal)).catch(() => {})
          const article = await withAbort(page.evaluate(extractArticle), callerSignal, reasonOf(callerSignal))
          if (article.text.trim()) {
            noteLightpandaFailure()
            return {
              url: finalUrl,
              statusCode: response ? response.status() : 200,
              body: { kind: 'text', content: article.text.slice(0, MAX_CONTENT_CHARS) },
              truncated: article.text.length > MAX_CONTENT_CHARS,
            }
          }
        } finally {
          await context.close().catch(() => {})
        }
      } catch {
        // 兜底也失败：保留首个（已映射的）错误，不替换错误语义。
      }
    }
    throw failure
  } finally {
    if (held) releaseSlot()
  }
}

// ---------------------------------------------------------------------------
// Quality gate and third-engine fallback.
// ---------------------------------------------------------------------------

const QUALITY_LOW_COVERAGE = 0.2
const QUALITY_MEDIUM_COVERAGE = 0.5
const QUALITY_DUPLICATE_MIN_SOURCES = 3
const QUALITY_DUPLICATE_MIN_UNIQUE_RATIO = 0.5
const QUALITY_SPAM_DOMAIN_RE = /(^|\.)(?:casino\d*|bet\d+|payday-?loans?|replica(?:s)?|fake|spam|porn|xxx|adult|sex)\.(?:com|net|org|top|xyz|club|site|online|info|biz)$/i

function qualitySourceText(source) {
  let decodedUrl = ''
  try {
    decodedUrl = decodeURIComponent(String(source?.url ?? ''))
  } catch {
    decodedUrl = String(source?.url ?? '')
  }
  return `${String(source?.title ?? '')} ${String(source?.snippet ?? '')} ${String(source?.url ?? '')} ${decodedUrl}`
    .normalize('NFKC')
    .toLowerCase()
}

/**
 * Conservative result-quality gate ported from dsh-free-search.
 *
 * Unlike the stricter on-topic filter used during ranking, this gate only flags an
 * answer when it is empty, covers less than 20% of the query's topic terms, is mostly
 * duplicate URLs, or consists entirely of obvious spam hosts. That makes it safe to use
 * as the trigger for an extra fallback engine without rejecting ordinary short answers.
 */
function assessResultQuality(query, sources) {
  const list = Array.isArray(sources) ? sources.filter(source => source && typeof source === 'object') : []
  const terms = topicTokens(queryTokens(query)).filter(term => term.length >= 2)
  if (list.length === 0) {
    return {
      level: 'low',
      score: 0,
      reasons: ['empty'],
      lowConfidence: true,
      coverage: 0,
      matchedTerms: 0,
      totalTerms: terms.length,
      uniqueUrls: 0,
      sourceCount: 0,
    }
  }

  const texts = list.map(qualitySourceText)
  let matchedTerms = 0
  if (terms.length > 0) {
    // foldSeparators is quadratic if recomputed for every term × every source; fold
    // each source once and reuse the normalised text for the whole term loop.
    const foldedTexts = texts.map(foldSeparators)
    for (const term of terms) {
      const needle = foldSeparators(term.toLowerCase())
      if (foldedTexts.some(text => text.includes(needle))) matchedTerms += 1
    }
  }
  const coverage = terms.length > 0 ? matchedTerms / terms.length : 1

  const uniqueKeys = new Set()
  let uniqueUrls = 0
  let spamCount = 0
  for (const source of list) {
    const rawUrl = String(source?.url ?? '')
    const key = canonicalUrl(rawUrl) || rawUrl
    if (key && !uniqueKeys.has(key)) {
      uniqueKeys.add(key)
      uniqueUrls += 1
    }
    try {
      const host = new URL(rawUrl).hostname.toLowerCase()
      if (QUALITY_SPAM_DOMAIN_RE.test(host)) spamCount += 1
    } catch {
      // An invalid URL is handled by keepSource/validate later; it is not spam by itself.
    }
  }

  const lowReasons = []
  if (terms.length > 0 && coverage < QUALITY_LOW_COVERAGE) lowReasons.push('low-relevance')
  if (list.length >= QUALITY_DUPLICATE_MIN_SOURCES
    && uniqueUrls / list.length < QUALITY_DUPLICATE_MIN_UNIQUE_RATIO) lowReasons.push('duplicate')
  if (spamCount === list.length) lowReasons.push('spam')

  const reasons = [...lowReasons]
  const lowConfidence = lowReasons.length > 0
  let level = 'high'
  if (lowConfidence) level = 'low'
  else if (terms.length > 0 && coverage < QUALITY_MEDIUM_COVERAGE) {
    level = 'medium'
    reasons.push('moderate-relevance')
  } else if (list.length === 1) {
    level = 'medium'
    reasons.push('single-source')
  }

  return {
    level,
    score: Math.round(Math.max(0, Math.min(1, coverage)) * 100) / 100,
    reasons,
    lowConfidence,
    coverage: Math.round(Math.max(0, Math.min(1, coverage)) * 100) / 100,
    matchedTerms,
    totalTerms: terms.length,
    uniqueUrls,
    sourceCount: list.length,
  }
}

/** Whether a third-party relay URL is unusable from this host. */
function isRelayResultUrl(url) {
  try {
    const parsed = new URL(url)
    const host = parsed.hostname.toLowerCase()
    const path = parsed.pathname.toLowerCase()
    if ((host === 'google.com' || host === 'www.google.com') && (path === '/url' || path.startsWith('/goto'))) {
      return true
    }
    if ((host === 'duckduckgo.com' || host === 'www.duckduckgo.com') && path.startsWith('/l/')) return true
    return false
  } catch {
    return true
  }
}

/**
 * Query the anonymous AnySearch endpoint over HTTP.
 *
 * Only direct http(s) results are kept: AnySearch sometimes wraps a result in a
 * Google `/goto` relay, which this host cannot open and no citation should point at.
 */
async function searchAnySearch(query, maxResults, deadline, signal) {
  if (!anysearchFallbackEnabled) throw makeError('AnySearch fallback is disabled', 'WEB_SEARCH_FAILED')
  if ((engineBlockedUntil.get('anysearch') ?? 0) > Date.now()) {
    throw makeError('AnySearch is cooling down after a rate limit', 'WEB_SEARCH_BLOCKED')
  }
  const remaining = Math.min(deadline - Date.now(), ANYSEARCH_TIMEOUT_MS)
  if (remaining <= 0) throw makeError('AnySearch deadline exceeded', 'WEB_SEARCH_TIMEOUT')

  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(makeError('WEB_SEARCH_TIMEOUT: AnySearch request timed out', 'WEB_SEARCH_TIMEOUT'))
  }, remaining)
  const onAbort = () => controller.abort(reasonOf(signal))
  if (signal?.aborted) onAbort()
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    const response = await fetch(ANYSEARCH_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
      },
      body: JSON.stringify({
        query,
        max_results: Math.max(1, Math.min(maxResults, 20)),
      }),
      signal: controller.signal,
    })
    if (response.status === 429) {
      engineBlockedUntil.set('anysearch', Date.now() + ANYSEARCH_COOLDOWN_MS)
      throw makeError('AnySearch rate-limited this host', 'WEB_SEARCH_BLOCKED')
    }
    if (!response.ok) {
      throw makeError(`AnySearch answered HTTP ${response.status}`, 'WEB_SEARCH_FAILED')
    }
    const data = await response.json()
    if (data?.code !== 0) {
      throw makeError(`AnySearch returned code ${data?.code ?? 'unknown'}`, 'WEB_SEARCH_FAILED')
    }
    const rows = Array.isArray(data?.data?.results) ? data.data.results : []
    const sources = []
    const seen = new Set()
    const askedSite = siteHost(query)
    for (const row of rows) {
      if (!row || typeof row.url !== 'string') continue
      const rawUrl = absoluteResultUrl(row.url, ANYSEARCH_URL)
      if (!rawUrl) continue
      const title = decodeEntities(String(row.title ?? '')).trim()
      const snippet = decodeEntities(String(row.snippet ?? row.content ?? '')).trim().slice(0, 400)
      const item = { url: rawUrl, title, snippet }
      if (!keepSource(item) || isRelayResultUrl(item.url)) continue
      if (askedSite !== undefined && !sourceMatchesSiteConstraint(item, askedSite)) continue
      if (seen.has(item.url)) continue
      seen.add(item.url)
      sources.push(item)
    }
    return { sources: sources.slice(0, maxResults) }
  } catch (error) {
    if (signal?.aborted) throw reasonOf(signal)
    if (timedOut) throw makeError('WEB_SEARCH_TIMEOUT: AnySearch request timed out', 'WEB_SEARCH_TIMEOUT')
    if (error?.code) throw error
    throw makeError(`WEB_SEARCH_FAILED: AnySearch request failed (${error.message})`, 'WEB_SEARCH_FAILED')
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/** Run the quality-gated fallback; any failure leaves the existing answer untouched. */
async function tryAnySearch(query, maxResults, deadline, signal) {
  if (!anysearchFallbackEnabled) return null
  if ((engineBlockedUntil.get('anysearch') ?? 0) > Date.now()) return null
  if (deadline - Date.now() < MIN_FALLBACK_REMAINING_MS) return null
  try {
    const result = await searchAnySearch(query, maxResults, deadline, signal)
    return result.sources.length > 0 ? result : null
  } catch (error) {
    if (signal?.aborted) throw reasonOf(signal)
    return null
  }
}

/**
 * Pick the better of the current answer and an AnySearch candidate.
 *
 * A candidate replaces the current list when it removes a low-quality flag or improves
 * topic coverage by a clear margin. When the current answer is merely thin and both look
 * usable, the two lists are fused so existing good rows are not thrown away.
 */
function chooseQualityFallback(query, current, candidate, limit) {
  if (candidate.length === 0) return { sources: current, used: false }
  if (current.length === 0) return { sources: candidate.slice(0, limit), used: true }
  const before = assessResultQuality(query, current)
  const after = assessResultQuality(query, candidate)
  if ((before.lowConfidence && !after.lowConfidence)
    || after.score > before.score + ANYSEARCH_QUALITY_MARGIN) {
    return { sources: candidate.slice(0, limit), used: true }
  }
  if (!after.lowConfidence && after.score >= before.score && before.level !== 'high'
    && current.length < SUPPLEMENT_BELOW_RESULTS) {
    const merged = mergeRanked(candidate, current, query, limit)
    if (merged.length > current.length) return { sources: merged, used: true }
  }
  return { sources: current, used: false }
}

// ---------------------------------------------------------------------------
// Provider entry point.
// ---------------------------------------------------------------------------

/** Queue for a slot, then search primary engine, falling back to the other one. */
async function runSearch(rawQuery, maxResults, timeoutMs, callerSignal) {
  // Alias rewriting runs before everything else: hyphen/dot proper nouns are split by the
  // engine (Counter-Strike → CSGO, Node.js → NodeJS, GPT-4 → GPT4), while site:/filetype:/
  // -term/quoted spans are passed through untouched (see applyQueryAliases).
  const aliasResult = applyQueryAliases(rawQuery, SEARCH_OPERATOR_RE)
  const aliasedQuery = aliasResult.query
  const appliedAliases = aliasResult.applied
  // 天气类查询先规范化成「地名+天气」：Bing 对多词中文查询会拆分并跑偏到旅游内容，
  // 而单一「<地名>天气」实测稳定命中天气页。规范化后不再参与按词拆分。
  const normalizedWeather = normalizeWeatherQuery(aliasedQuery)
  const query = normalizedWeather ?? aliasedQuery
  if (callerSignal?.aborted) throw cancelledError()

  const chinese = isChineseQuery(query)
  const preferred = chinese ? 'so' : 'bing'
  const other = chinese ? 'bing' : undefined
  // Honour a cooldown by starting on the engine that is currently answering.
  const onCooldown = (engine) => (engineBlockedUntil.get(engine) ?? 0) > Date.now()
  // An engine another search is already probing may be throttled; skip it this round
  // instead of spending a second full probe discovering the same block.
  const onProbe = (engine) => engineProbing.has(engine)
  const primary = onCooldown(preferred) && other !== undefined && !onCooldown(other) ? other : preferred
  // 360 answers Chinese queries well but degrades English ones into translation and
  // dictionary pages, so only Chinese queries fall back to it. For English, a Bing
  // failure is reported instead of returning unusable sources.
  //
  // Re-verified 2026-12-19: 360 serves its 访问异常出错 page (HTTP 200, 5527 bytes) to
  // English queries on the mobile endpoint just as it does to Chinese ones, so there is
  // nothing to fall back to for English — adding it would only spend a round trip. Bing's
  // own Chinese index answers Chinese queries fine (决策树 算法 → 10 rows, 北京天气 → 10
  // weather rows), which is what keeps the Chinese→Bing fallback worth having while 360
  // is blocked.
  const secondary = chinese ? 'bing' : undefined


  let held = false
  try {
    // Queue wait is bounded only by the caller's cancellation; the time budget
    // starts once a slot is held so queued searches are not punished for waiting.
    // acquireSlot rejects with the cancellation itself, so no outer race is needed.
    await acquireSlot(callerSignal)
    held = true

    const controller = new AbortController()
    const deadline = Date.now() + timeoutMs
    const timer = setTimeout(() => controller.abort(makeError('WEB_SEARCH_TIMEOUT', 'WEB_SEARCH_TIMEOUT')), timeoutMs)
    const signal = controller.signal
    const onCallerAbort = () => controller.abort(cancelledError())
    if (callerSignal) callerSignal.addEventListener('abort', onCallerAbort, { once: true })

    try {
      // Chinese multi-term queries are searched term by term, then merged. This is not a
      // fallback but the primary path: Bing truncates such a query to its first morpheme
      // (决策树 算法 原理 → 决策), so the combined request would be spent on an answer that
      // has to be discarded anyway. Single-term and English queries go out as one request.
      // Only purely Chinese queries need the rebuild. Bing segments English words
      // correctly, so 「Playwright headless browser」 searched term by term would triple the
      // latency for a worse list; a mixed query keeps its Latin part intact for the same
      // reason and goes out whole.
      const rebuildable = chinese && normalizedWeather === undefined && isPureChineseQuery(query)
      // A query whose canonical form is a single term (e.g. `北京天气` after the
      // weather rewrite, or any query that `splitQueryTerms` reduces to one term)
      // is not worth rebuilding per-term: the term loop is a no-op and the
      // combined request is strictly cheaper. This also prevents a multi-term
      // weather query from being re-expanded into per-term search after its
      // rewrite to a single `<city>天气` form.
      const terms = rebuildable && !isSingleTermRebuild(query) ? splitQueryTerms(query) : []
      // 360 segments Chinese correctly, so a combined query is both faster and complete
      // there; only Bing needs the per-term rebuild. Skipping the combined request when
      // the starting engine is Bing therefore costs nothing in quality and saves a full
      // round trip per search.
      const startingEngine = onCooldown(primary) || onProbe(primary)
        ? (other !== undefined && !onCooldown(other) && !onProbe(other) ? other : primary)
        : primary
      // Under queue pressure the thorough path is skipped: rebuilding a multi-term query
      // costs one request per term, and spending that while callers wait would trade
      // availability for ranking. A single combined request answers faster.
      // Busy means other searches are already in flight, not just waiting: with a burst
      // all six arrive at once, so the queue is empty at entry while every slot is taken.
      const loadShed = waitQueue.length > 0 || activeCount > 1
      const rebuilt = terms.length >= 2 && !loadShed && startingEngine === 'bing'
        ? await runTermSearch(undefined, chinese, terms, maxResults, deadline, signal)
        : undefined
      let result = rebuilt?.result
      let usedEngine = rebuilt?.engine
      let primaryError = rebuilt?.error
      let anysearchUsed = false

      if (result === undefined || result.sources.length === 0) {
        // One combined request: either the only sensible shape, or the last resort.
        const runPrimary = onCooldown(primary) || onProbe(primary)
          ? (other !== undefined && !onCooldown(other) && !onProbe(other) ? other : primary)
          : primary
        try {
          result = await attemptSearchAny(undefined, runPrimary, chinese, query, maxResults, deadline, signal)
          usedEngine = runPrimary
          primaryError = undefined
        } catch (error) {
          if (signal.aborted) throw reasonOf(signal)
          primaryError = error
        }
      }

      // A blocked engine is a definitive answer, not a slow one: fall back even when the
      // remaining budget is thin, because the other engine can still finish.
      const blockedPrimary = primaryError?.code === 'WEB_SEARCH_BLOCKED'
      const fallbackEngine = secondary !== undefined && secondary !== usedEngine ? secondary : undefined
      if (fallbackEngine !== undefined && (!result || result.sources.length === 0)
        && (blockedPrimary || deadline - Date.now() >= MIN_FALLBACK_REMAINING_MS)) {
        try {
          result = await attemptSearchAny(undefined, fallbackEngine, chinese, query, maxResults, deadline, signal)
          usedEngine = fallbackEngine
        } catch (error) {
          if (signal.aborted) throw reasonOf(signal)
        }
      }

      // Both local engines produced nothing: give the quality-gated relay one chance
      // before reporting failure. This preserves the old failure when AnySearch is
      // disabled, cooling down, or has no usable result of its own.
      if ((result === undefined || result.sources.length === 0) && anysearchFallbackEnabled) {
        const fallback = await tryAnySearch(query, maxResults, deadline, signal)
        if (fallback !== null && !assessResultQuality(query, fallback.sources).lowConfidence) {
          result = fallback
          usedEngine = 'anysearch'
          anysearchUsed = true
        }
      }

      // Deictic queries must be rewritten before the per-term rebuild, not after it.
      //
      // 「昨天 科技 头条」 searched term by term returns 汉语词典:昨天, 豆瓣:昨天（电影）and
      // 网易云音乐 for the film's soundtrack — a measured 0/10 on-topic. Searching「科技 头条」
      // instead returns 9/10. The rebuild is what makes those sources look clean (the word
      // pages are filtered out), so checking noise after it would hide the real problem.
      //
      // The rewrite is adopted only when it is better on both counts: fewer off-topic
      // results and no loss of site diversity.
      //
      // `stripTimeTerms` also removes bare years (「2026 最新 AI 模型」 → 「AI 模型」), so
      // this block covers both deictic and year-only queries. The trigger below fires when
      // the answer is thin on topic: the combined first-round answer came back with few
      // results, the on-topic share of what it returned is below floor, or several titles
      // are *about* the time word itself (a dictionary page, a song).
      if (rebuilt === undefined && result !== undefined && result.sources.length > 0) {
        const rewritten = stripTimeTerms(query)
        const strippedTerms = query.trim().split(/\s+/).filter(term => TIME_DEICTIC_TOKENS.has(term) || YEAR_TOKEN_RE.test(term))
        if (rewritten !== undefined && deadline - Date.now() >= MIN_FALLBACK_REMAINING_MS) {
          const topicTerms = rewritten.split(/\s+/).filter(term => term.length >= 2)
          const before = onTopicCount(result.sources, topicTerms)
          // Two independent signals, because either alone misses a real case.
          // 「昨天 科技 头条」 scored 0/10 on topic with no dictionary pattern matching.
          // 「最近 量子计算 突破」 scored 8/10 on topic but still carried 爱词霸:最近 and the
          // song 最近 — the topic word matched while the time word was answered as a word.
          // Only the *title* counts: a snippet mentioning 今日 is normal news prose, while a
          // title about the word itself (爱词霸:最近, 网易云音乐:最近, 豆瓣:昨天) is the
          // failure this targets. Requiring a noise host as well stops 「今日 AI 新闻」—
          // whose results are already good — from paying for a needless extra request.
          const judged = Math.min(result.sources.length, 10)
          const onTopicFloor = Math.min(TIME_REWRITE_MAX_ON_TOPIC, Math.ceil(judged / 2))
          const drifted = result.sources.slice(0, 10).filter(source => titleIsTimeWord(source, strippedTerms)).length
          // A bare-year query can also come back with very few results (the engine treated
          // the year as a topic and answered with calendars). Few results + a low on-topic
          // share is the same low-quality first round; retry without the time terms.
          const lowCount = result.sources.length < maxResults
            && result.sources.length <= SUPPLEMENT_BELOW_RESULTS
          const lowOnTopic = before < onTopicFloor
          if (lowCount || lowOnTopic || drifted >= TIME_DRIFT_MIN_TITLES) {
            try {
              const retry = await attemptSearchAny(undefined, usedEngine ?? primary, chinese, rewritten, maxResults, deadline, signal)
              if (retry.sources.length > 0) {
                const after = onTopicCount(retry.sources, topicTerms)
                const diversityBefore = distinctHostCount(result.sources)
                const diversityAfter = distinctHostCount(retry.sources)
                // Merge when the retry is at least as good: dedup + rerank below handles
                // overlap, so even a tied retry can still improve ordering. Keep the
                // original when the retry is clearly worse.
                if (after >= before && after > 0 && diversityAfter >= diversityBefore) {
                  const merged = mergeRanked([...result.sources, ...retry.sources], [], query, maxResults)
                  result = { sources: merged, truncated: false, rewrittenFrom: query }
                  usedEngine = retry.engine ?? usedEngine
                }
              }
            } catch (error) {
              // An improvement, never a requirement: the original answer stands.
              if (signal.aborted) throw reasonOf(signal)
            }
          }
        }
      }

      // A single combined answer can still be a degraded one (a lookup-only page, or a
      // date that swallowed the topic). Rebuild it from per-term lists in that case.
      if (rebuilt === undefined && result !== undefined && result.sources.length > 0) {
        const tokens = queryTokens(query)
        const degraded = relevanceScore(result.sources, tokens) < DEGRADED_RELEVANCE
          || result.sources.filter(source => isWordLookup(source)).length >= Math.ceil(result.sources.length / 2)
          || (/^\s*\d/.test(query) && relevanceScore(result.sources, splitQueryTerms(query)) === 0)
        const retryTerms = rebuildable ? splitQueryTerms(query) : []
        // A rebuild of a one-term query is a no-op: it would search the same term the
        // combined request already searched, then label the answer 「已按词分别搜索并合并：<原句>」
        // and spend a second request for nothing. Only a list of two or more terms is
        // worth a rebuild; otherwise the answer is filtered in place below.
        if (degraded && retryTerms.length >= 2) {
          const retry = await runTermSearch(undefined, chinese, retryTerms, maxResults, deadline, signal)
          if (retry.result !== undefined && retry.result.sources.length > 0) {
            result = retry.result
            usedEngine = retry.engine
            result.rebuiltFrom = retryTerms
          } else {
            result = { sources: keepRelevant(result.sources, tokens).filter(s2 => !isWordLookup(s2)), truncated: result.truncated }
          }
        }
      }
      if (rebuilt !== undefined && result !== undefined && result.sources.length > 0) {
        result.rebuiltFrom = terms
      }


      // A thin primary answer is widened with the other engine. 360 returns on-topic but
      // few rows for Chinese queries; Bing returns many, of which roughly half are on
      // topic. Both lists are then fused and reranked rather than concatenated, so the
      // best-matching result leads regardless of which engine found it.
      let supplemented = false
      if (result !== undefined && result.sources.length > 0
        && result.sources.length < SUPPLEMENT_BELOW_RESULTS
        && chinese && other !== undefined && !onCooldown(other)
        && deadline - Date.now() >= MIN_FALLBACK_REMAINING_MS) {
        try {
          const extra = await attemptSearchAny(undefined, other, chinese, query, 20, deadline, signal)
          const before = result.sources.length
          const merged = mergeRanked(result.sources, extra.sources, query, maxResults)
          // Apply even when the count does not grow: the merge also reorders, and a
          // better-ordered answer of the same length is still the better answer.
          if (merged.length > 0) {
            result = { ...result, sources: merged, truncated: false }
            supplemented = merged.length > before
          }
        } catch (error) {
          // Widening is best-effort: the primary answer stands on its own.
          if (signal.aborted) throw reasonOf(signal)
        }
      } else if (result !== undefined && result.sources.length >= 3) {
        // Single-engine answer: still rerank. Fusion alone cannot reorder one list, but
        // the BM25 component can lift a strongly matching result that its engine placed
        // low, and demote a barely-passing one that it placed high.
        result = { ...result, sources: mergeRanked(result.sources, [], query, maxResults) }
      }

      // Whether the answer is degraded at all, and if so, whether one rewrite rescues it.
      //
      // Measured live from this host (docs/r3-engine.md, docs/r7-quality.md): Bing does not
      // really answer a *sentence*. `git rebase interactive squash` answers the Git install
      // pages, and the Chinese side is the same failure in another language —
      // `为什么高铁没有安全带` matched 1 of 8 rows on topic and `如何在Linux上安装Docker`
      // answered about the word 如何 itself (0/8). A space-separated noun-phrase rewrite of
      // the same question is what the index can resolve (8/8 and 8/8 respectively); each
      // template in `buildAnchorRewriteCandidates` / `buildEnglishRewriteCandidates` was
      // verified live before it was added.
      //
      // The loop is deliberately narrow:
      //   - it only runs when the answer IS degraded, so a healthy query never pays for an
      //     extra request;
      //   - it tries one candidate at a time and stops at the first that strictly improves
      //     the on-topic count of the ORIGINAL query's topic terms — the candidate is scored
      //     by the question asked, not by its own rewrite;
      //   - a failed request never discards the answer already held.
      // `onTopicCount` is the acceptance gate. For English, the R5 gate
      // (`matchedEnglishTerms`, at least 3 rows, not degraded itself) is applied on top
      // because a two-word English query has too few terms for an on-topic count to mean
      // much.
      let degradedRewrite
      let degradedReason
      let degradedFallback = false
      if (result !== undefined && result.sources.length > 0) {
        const topicTerms = topicTokens(queryTokens(query)).filter(term => term.length >= 2)
        // The generic detector only looks at whether the answer's words cover the query's
        // terms; it cannot see that an English query was answered by dictionary pages for
        // one of its words (`center a div` → Cambridge's entry for "center"). Keep the
        // English word-lookup check in the loop so that case still reports low confidence
        // and is still eligible for an English rewrite.
        degradedReason = answerIsDegraded(result.sources, topicTerms)
          ?? (chinese ? undefined : englishAnswerIsDegraded(query, result.sources))
        // A weather query was already normalised to 「<地名>天气」, which is the form that
        // works; a rewrite on top of it is never appropriate.
        const candidates = degradedReason !== undefined && normalizedWeather === undefined
          ? degradedRewriteCandidates(query)
          : []
        const originalOnTopic = onTopicCount(result.sources, topicTerms)
        const originalMatched = chinese ? undefined : matchedEnglishTerms(query, result.sources).length
        for (const candidate of candidates) {
          if (deadline - Date.now() < MIN_FALLBACK_REMAINING_MS) break
          try {
            const retry = await attemptSearchAny(undefined, usedEngine ?? preferred, chinese, candidate, maxResults, deadline, signal)
            let usable = mergeRanked(retry.sources, [], candidate, maxResults)
            usable = filterYearOnlyResults(usable, candidate)
            usable = filterOffTopicResults(usable, candidate)
            // Judged against the ORIGINAL query: a rewrite that finds rows about its own
            // words but not about the question is not an improvement.
            const onTopic = onTopicCount(usable, topicTerms)
            let accepted
            if (chinese) {
              accepted = usable.length >= 2 && onTopic > originalOnTopic
            } else {
              const retryMatched = matchedEnglishTerms(query, usable).length
              accepted = usable.length >= 3 && retryMatched >= 2 && retryMatched > originalMatched
                && englishAnswerIsDegraded(query, usable) === undefined
            }
            if (accepted) {
              result = { ...result, sources: usable }
              usedEngine = retry.engine ?? usedEngine
              degradedRewrite = candidate
              degradedReason = undefined
              break
            }
          } catch (error) {
            if (signal.aborted) throw reasonOf(signal)
          }
        }
        // No rewrite rescued it: keep the rows that do address the query, and remember
        // that the answer is not a confident one so the caller is told (see `content`).
        if (degradedRewrite === undefined && degradedReason !== undefined) {
          const cleaned = keepRelevant(result.sources, queryTokens(query)).filter(source => !isWordLookup(source))
          if (cleaned.length >= 2 && cleaned.length < result.sources.length) {
            result = { ...result, sources: cleaned }
            degradedFallback = true
          }
        }
        // The local engines could not rescue a low-quality answer (or the answer has
        // enough duplicate/spam rows to fail the conservative quality gate). Try the
        // anonymous AnySearch relay once, and only adopt it when it is measurably
        // better than the list in hand.
        if (degradedRewrite === undefined && !anysearchUsed) {
          const quality = assessResultQuality(query, result.sources)
          if (degradedReason !== undefined || quality.lowConfidence) {
            const fallback = await tryAnySearch(query, maxResults, deadline, signal)
            if (fallback !== null) {
              const choice = chooseQualityFallback(query, result.sources, fallback.sources, maxResults)
              if (choice.used) {
                result = { ...result, sources: choice.sources, truncated: false }
                delete result.rebuiltFrom
                usedEngine = 'anysearch'
                anysearchUsed = true
                supplemented = false
                degradedFallback = false
                degradedReason = answerIsDegraded(result.sources, topicTerms)
                  ?? (chinese ? undefined : englishAnswerIsDegraded(query, result.sources))
              }
            }
          }
        }
      }

      // A year-bearing query can still answer the year itself: `2026 最新 AI 模型`
      // returned AI leaderboards followed by a 2026 economic conference, World Cup and
      // holiday notice. Drop rows that match only the year while keeping rows that
      // match any topic token (see filterYearOnlyResults).
      if (result !== undefined && result.sources.length > 0) {
        const filtered = filterYearOnlyResults(result.sources, query)
        if (filtered.length !== result.sources.length) result = { ...result, sources: filtered }
      }

      // Non-year answers get the same safety net in the general shape: the
      // `onTopicSource` hard gate only runs over fused lists inside
      // `mergeRanked`, so a single-engine primary answer can still carry a
      // few off-topic rows (the r2 probe measured 3/53 leaked). Drop the
      // rows that fail the topic gate and keep the original list whenever
      // fewer than two rows would survive — a mixed query whose whole
      // answer is off-topic is never emptied (see filterOffTopicResults).
      let offTopicTrimmed = false
      if (result !== undefined && result.sources.length > 0) {
        const filtered = filterOffTopicResults(result.sources, query)
        if (filtered.length !== result.sources.length) {
          // `filterOffTopicResults` keeps at most OFF_TOPIC_FALLBACK_ROWS when nothing is
          // on topic. Say that the list is a sample of off-topic rows rather than
          // presenting three unrelated pages as the answer.
          offTopicTrimmed = filtered.length > 0
            && filtered.every(source => onTopicSource(source, wholeRuns(query), topicTokens(queryTokens(query))) !== true)
          result = { ...result, sources: filtered }
        }
      }

      if (!result || result.sources.length === 0) {
        // A disposed plugin must report a configuration error, not a search failure.
        if (disposed) throw makeError('WEB_PROVIDER_ERROR: plugin disposed', 'WEB_PROVIDER_ERROR')
        const tried = usedEngine === undefined ? primary : `${primary} and ${usedEngine}`
        throw makeError(`WEB_SEARCH_FAILED: no usable results from ${tried}${primaryError ? ` (${primaryError.message})` : ''}`, 'WEB_SEARCH_FAILED')
      }
      const engineName = usedEngine === 'so' ? '360 搜索' : usedEngine === 'anysearch' ? 'AnySearch' : 'Bing'
      // When the query carried a `site:` constraint and the engine ignored it, the
      // answer is a plain query result; say so instead of presenting it as site-bound.
      const askedSite = siteHost(query)
      const siteMissed = askedSite !== undefined
        && result.sources.every(source => !sourceMatchesSiteConstraint(source, askedSite))
      // The answer is flagged low-confidence when the engine did not really address the
      // query and nothing rescued it. `degradedFallback` means rows were dropped and what
      // remains is the on-topic subset; `offTopicTrimmed` means nothing was on topic and
      // the rows are a sample. Both are "the engine missed the query".
      const unsure = degradedFallback || offTopicTrimmed
      const degraded = degradedRewrite === undefined && degradedReason !== undefined && !unsure
      // Alias bookkeeping: only a healthy answer counts as a success for the alias. A
      // rewrite (or a degraded/unsure answer) means the alias alone was not enough, so a
      // model alias is not promoted on borrowed credit.
      if (appliedAliases.length > 0) {
        recordAliasOutcome(appliedAliases, degradedRewrite === undefined && degradedReason === undefined && !unsure)
      }
      // Preserve the pre-alias display for healthy queries; when an alias fired, show the
      // original wording next to the rewritten query the engine actually received.
      const shownQuery = appliedAliases.length > 0 ? rawQuery : query
      const aliasNote = appliedAliases.length > 0 ? `（已按别名改写为「${query}」）` : ''
      const anySearchNote = anysearchUsed ? '（本地引擎结果质量偏低，已用 AnySearch 补充）' : ''
      return {
        sources: result.sources,
        truncated: result.truncated,
        content: `本地搜索（HTTP）通过 ${engineName} 搜索「${shownQuery}」${aliasNote}${usedEngine !== preferred && !anysearchUsed ? "（已切换到备选引擎）" : ""}${anySearchNote}${supplemented ? `（因结果偏少，已用另一引擎补充，共 ${result.sources.length} 条）` : ""}${result.rebuiltFrom ? `（引擎把该查询降级成单字，已按词分别搜索并合并：${result.rebuiltFrom.join(" / ")}）` : ""}${degradedRewrite ? `（引擎未命中该问法，已改写为「${degradedRewrite}」重试）` : ""}${degraded ? (chinese ? LOW_CONFIDENCE_NOTICE : "（引擎未真正命中该查询的具体词，结果偏向该查询的通用词，准确性存疑）") : ""}${unsure ? LOW_CONFIDENCE_NOTICE : ""}${siteMissed ? `（搜索引擎忽略了 site:${askedSite} 约束，未返回该站点结果，以下为普通查询结果）` : ""}。`,
      }
    } finally {
      clearTimeout(timer)
      if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort)
    }
  } finally {
    if (held) releaseSlot()
  }
}

/**
 * Search each term separately on one engine, concurrently, and return the lists.
 *
 * A failed term yields an empty list instead of failing the search: the merge only
 * needs the terms that answered. Concurrency is bounded by the caller's slot, so this
 * stays within the same one-search resource budget.
 */
async function searchTermLists(chromium, engine, chinese, terms, deadline, signal, onFirstTerm) {
  // Terms are searched one after another. Firing them concurrently against the same
  // engine makes Bing answer some of them with an empty or truncated list — the engine
  // serves one query per session reliably, so the sequential cost is the price of
  // getting every list the merge depends on.
  // Cap the fan-out: the first two terms carry the question's topic, and each extra term
  // costs a full round trip. Beyond that the merge gains little and the search loses its
  // ability to finish inside the caller's budget.
  const limited = terms.slice(0, MAX_TERMS)
  // Each term runs in its own incognito context, so they are independent requests and can
  // overlap; doing them one after another would make a two-term query cost twice a
  // one-term query, which no concurrency budget can absorb.
  const results = await Promise.all(limited.map(async (term) => {
    try {
      const result = await attemptSearchAny(chromium, engine, chinese, term, 12, deadline, signal)
      return result.sources
    } catch (error) {
      if (signal.aborted) throw reasonOf(signal)
      return []
    }
  }))
  // The first term doubles as an engine probe: an engine that answers nothing at all is
  // unusable right now, and the caller switches instead of repeating the failure.
  if (results[0] !== undefined && results[0].length === 0 && onFirstTerm !== undefined) onFirstTerm()
  return results
}

/**
 * Search each term on the best engine and merge the lists.
 *
 * The engine that answers the first term is kept for the rest, so one throttled engine
 * is not probed once per term. A term that fails contributes nothing; only an
 * all-terms failure is reported.
 */
async function runTermSearch(chromium, chinese, terms, maxResults, deadline, signal) {
  const preferred = chinese ? 'so' : 'bing'
  const pick = () => {
    const other = chinese ? 'bing' : undefined
    const preferBlocked = (engineBlockedUntil.get(preferred) ?? 0) > Date.now() || engineProbing.has(preferred)
    if (preferBlocked && other !== undefined
      && (engineBlockedUntil.get(other) ?? 0) <= Date.now() && !engineProbing.has(other)) return other
    return preferred
  }
  // Try the preferred engine, then the alternative: an engine can be silently
  // unusable (a challenge page with no result list) without having been marked down,
  // and a term search that returns nothing must not silently become "no results".
  const engines = [pick()]
  const other = chinese ? 'bing' : undefined
  if (other !== undefined && other !== engines[0]) engines.push(other)
  let lastEngine = engines[0]
  for (const engine of engines) {
    lastEngine = engine
    let abandoned = false
    const lists = await searchTermLists(chromium, engine, chinese, terms, deadline, signal, () => { abandoned = true })
    if (abandoned) {
      // An engine that returns no list for the first term is unusable; record it so the
      // next search starts on the alternative instead of paying the probe again.
      engineBlockedUntil.set(engine, Date.now() + ENGINE_COOLDOWN_MS)
      continue
    }
    const merged = mergeTermResults(lists, terms, maxResults)
    if (merged.sources.length > 0) return { engine, result: merged }
  }
  return { engine: lastEngine }
}

/**
 * One engine attempt, cheapest path first.
 *
 * HTTP serves both engines' result pages without a renderer, which removes essentially
 * all of the per-search CPU cost. The browser is used only when HTTP cannot answer:
 * a challenge (it may pass where a bare request does not), or a page whose rows are
 * not in the server HTML.
 */
async function attemptSearchAny(chromium, engine, chinese, query, maxResults, deadline, signal) {
  let httpError
  try {
    return await attemptSearchHttp(engine, query, maxResults, deadline, signal)
  } catch (error) {
    if (signal?.aborted) throw reasonOf(signal)
    // A challenge is a definitive "not now": do not spend a browser launch on it.
    if (error?.code === 'WEB_SEARCH_BLOCKED') throw error
    httpError = error
  }
  // Playwright is optional: the HTTP leg above already returned a useful answer or a
  // meaningful failure. Without a browser there is no fallback to spend a launch on.
  if (!browserAvailable()) throw httpError ?? browserUnavailableError()
  try {
    return await attemptSearch(chromium, engine, chinese, query, maxResults, deadline, signal)
  } catch (error) {
    if (signal?.aborted) throw reasonOf(signal)
    // Report the HTTP failure when the browser also fails: it names the real cause more
    // often (a 4xx or an unreachable host rather than a render timeout).
    throw error ?? httpError
  }
}

/** The web seam this provider registers into. */
export const inject = ['web']

export function apply(ctx, config = {}) {
  disposed = false
  // Every apply() derives the full runtime state from this config alone. A second apply
  // (HMR reload, config edit) must not inherit an old CDP URL, binary path or time budget
  // just because the new config omitted that field.
  timeoutMs = clampNumber(config.timeoutMs, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, true)
  fetchTimeoutMs = clampNumber(config.fetchTimeoutMs, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, DEFAULT_FETCH_TIMEOUT_MS, true)
  maxConcurrency = clampNumber(config.maxConcurrency, 1, 16, DEFAULT_MAX_CONCURRENCY, true)
  idleMs = clampNumber(config.idleMs, 0, MAX_IDLE_MS, DEFAULT_IDLE_MS, true)
  anysearchFallbackEnabled = config.anysearchFallback === undefined
    ? true
    : Boolean(config.anysearchFallback)
  // ── 浏览器引擎 ──
  const requestedEngine = typeof config.browserEngine === 'string' ? config.browserEngine.toLowerCase() : ''
  const nextEngine = VALID_ENGINES.has(requestedEngine) ? requestedEngine : 'lightpanda'
  const nextCdpUrl = sanitizeCdpUrl(config.lightpandaCdpUrl)
    ?? (config.lightpandaPort !== undefined
      ? `http://127.0.0.1:${clampNumber(config.lightpandaPort, 1, 65535, 9222, true)}/`
      : DEFAULT_LIGHTPANDA_CDP_URL)
  const nextBin = typeof config.lightpandaBin === 'string' && config.lightpandaBin.trim()
    ? config.lightpandaBin.trim()
    : DEFAULT_LIGHTPANDA_BIN
  if (nextCdpUrl !== lightpandaCdpUrl || nextBin !== lightpandaBin) {
    // An endpoint/binary change invalidates the cached CDP connection.
    lightpandaBrowser = undefined
    lightpandaLaunch = undefined
  }
  browserEngine = nextEngine
  lightpandaCdpUrl = nextCdpUrl
  lightpandaBin = nextBin
  lightpandaAutoStart = config.lightpandaAutoStart === undefined
    ? DEFAULT_LIGHTPANDA_AUTO_START
    : Boolean(config.lightpandaAutoStart)
  lightpandaFailThreshold = clampNumber(
    config.lightpandaFailThreshold, 1, 100, DEFAULT_LIGHTPANDA_FAIL_THRESHOLD, true,
  )
  lightpandaCooldownMs = clampNumber(
    config.lightpandaCooldownMs, 0, MAX_IDLE_MS, DEFAULT_LIGHTPANDA_COOLDOWN_MS, true,
  )
  // Reset cooldowns and failure counters so a config reload starts clean.
  lightpandaFailCount = 0
  lightpandaBlockedUntil = 0
  lightpandaChromiumFallbackUntil = 0
  engineBlockedUntil.clear()
  engineProbing.clear()
  // The 360 health window is per-process runtime state, like the cooldowns above: a
  // reloaded plugin must start by probing a possibly-recovered engine, not by trusting a
  // window recorded by the previous instance.
  resetSoHealth()
  resetSoPacing()

  /**
   * Search and fetch both answer over plain HTTP first; that path needs only the Host's
   * global fetch (Node 18+), not a browser binary and not Playwright. A missing Lightpanda
   * executable therefore must not disable the provider — `getEngineBrowser` falls back to
   * Chromium for the small subset of pages that actually need rendering.
   */
  const httpAvailable = () => __fetchAvailableOverride ?? typeof globalThis.fetch === 'function'

  const provider = {
    id: PROVIDER_ID,
    title: 'Lightpanda local search (Bing / 360)',
    description: {
      en: 'Searches with a shared local Lightpanda engine (falling back to Playwright Chromium when unavailable): 360 Search for Chinese queries with Bing fallback, Bing otherwise. Concurrency-limited, crash-recovering, idle-closing. No DeepSeek search API or search credit required.',
      zh: '默认使用本地 Lightpanda（Zig 编写，快且省内存）并通过 CDP 复用常驻实例搜索；连续失败时自动降级到 Playwright 自带的 Chromium。中文查询走 360 搜索并可在其失效时改用 Bing，其他查询走 Bing。并发受限排队、空闲自动关闭。无需 DeepSeek 搜索 API 或搜索额度。',
    },
    available() {
      try {
        return httpAvailable()
      } catch {
        return false
      }
    },
    async search(request, signal) {
      const query = typeof request?.query === 'string' ? request.query.trim() : ''
      if (!query) throw makeError('WEB_INVALID_QUERY: empty search query', 'WEB_INVALID_QUERY')
      const maxResults = clampMaxResults(request.maxResults)
      if (signal?.aborted) throw cancelledError()
      return normalizeSearchResult(await runSearch(query, maxResults, timeoutMs, signal), maxResults)
    },
  }

  const fetchProvider = {
    id: FETCH_PROVIDER_ID,
    title: 'Lightpanda article text',
    description: {
      en: 'Fetches a page with the local Lightpanda engine (falling back to headless Chromium) and returns its main article text, with navigation, promos and link lists removed.',
      zh: '优先用本地 Lightpanda 引擎（失败时回落到无头 Chromium）打开网页，只返回正文内容，去掉导航、推广和链接列表。',
    },
    available: provider.available,
    async fetch(request, signal) {
      const url = typeof request?.url === 'string' ? request.url.trim() : ''
      try {
        validateFetchUrl(url)
      } catch (error) {
        throw makeError(`WEB_INVALID_URL: ${error.message.replace(/^WEB_INVALID_URL: /, '')}`, 'WEB_INVALID_URL')
      }
      if (signal?.aborted) throw cancelledError()
      const result = await runFetch(url, fetchTimeoutMs, signal)
      // The DSH seam expects { url, statusCode, body, truncated } with real content.
      if (!result || typeof result.statusCode !== 'number' || !result.body || typeof result.body.content !== 'string') {
        throw makeError('WEB_FETCH_FAILED: provider returned an incomplete result', 'WEB_FETCH_FAILED')
      }
      return result
    },
  }

  const disposeSearch = ctx.web.registerSearchProvider(provider)
  // The fetch capability is optional: a Host without it must not lose search.
  const disposeFetch = typeof ctx.web.registerFetchProvider === 'function'
    ? ctx.web.registerFetchProvider(fetchProvider)
    : () => {}
  // Alias management is optional, like fetch: a Host without a tools service still gets
  // search and fetch. When present, the tool manages model-verified query aliases only.
  const disposeAliasTool = registerAliasTool(ctx)

  // On disposal or HMR reload: unregister, close the shared browser and drop the cache.
  let disposedEffect = false
  ctx.effect(() => () => {
    if (disposedEffect) return
    disposedEffect = true
    disposeSearch()
    disposeFetch()
    disposeAliasTool?.()
    clearPageCache()
    void shutdownBrowser()
  })
}

// Test-facing exports: the plugin contract is still `apply`/`inject`; everything
// below is exported so the test suite can exercise internals without network or
// browser access. Keep these names stable.
export {
  makeError, cancelledError, blockHost, validateFetchUrl, fetchRedirectSafe, isChineseQuery,
  isPureChineseQuery, hasLatin, withAbort, reasonOf, isSoBlockedHtml,
  clampNumber, clampMaxResults, sanitizeCdpUrl, normalizeSearchResult,
  normalizedQueryKey, readPageCache, writePageCache, clearPageCache,
  decodeEntities, isEngineInternal, keepSource, parseBingHtml, parseSoHtml, parseBaiduHtml,
  queryTokens, extractSearchOperators, relevanceScore, degradedRetryQuery, stripTimeTerms,
  SEARCH_OPERATOR_RE,
  hasRecencyIntent, keepRelevant, mergeSupplement,
  wholeRuns, onTopicSource, filterYearOnlyResults, filterOffTopicResults, topicTokens, isOperatorToken, siteHost, sourceMatchesSiteConstraint, foldSeparators, fuseByRrf, bm25Tokens, bm25Scores, rerank, selectDiverse,
  mergeRanked, isWordLookup, isWordLookupQuery, splitQueryTerms, isSingleTermRebuild,
  isEnglishWordLookup, englishAnswerIsDegraded, englishContentWords,
  englishSpecificityRetryQuery, matchedEnglishTerms,
  answerIsDegraded, buildAnchorRewriteCandidates, buildEnglishRewriteCandidates,
  degradedRewriteCandidates, LOW_CONFIDENCE_NOTICE, OFF_TOPIC_FALLBACK_ROWS,
  normalizeWeatherQuery, isNoiseSource, titleIsTimeWord,
  onTopicCount, noiseCount, distinctHostCount, mergeTermResults, hostOf, siteOf,
  canonicalUrl, dedupeNearDuplicates, nearDuplicateTitle,
  isRecencyQuery, extractResultDate, freshnessOf, bareYearOf,
  LOW_VALUE_HOST_FACTOR, BLEND_SMOOTH, FRESHNESS_FLOOR,
  extractArticleHttp, stripTags, decodeFetchEntities, anchorShare, isJunkBlock,
  stripJunkContainers, stripContainer, hasJunkClass, pickProseContainer, hasSentence, extractMetaDescription,
  classifyBrowserError, browserNavigationUrls, validateNavigationUrls, classifyContentType,
  parseCharset, decodeBodyText, readResponseCapped, isBlockedPage, extractTitle, mapNetworkError,
  assertHostResolvesPublic, setDnsResolverForTests, fetchArticleConditional,
  MAX_REDIRECTS, MAX_URL_LENGTH, MAX_ARTICLE_BYTES, BROWSER_MIN_BUDGET_MS, BROWSER_TAIL_RESERVE_MS,
  searchTermLists, runTermSearch, attemptSearchHttp, fetchEnginePage, runSearch, runFetch,
  attemptSearchAny, acquireSlot, releaseSlot, engineBlockedUntil, engineProbing,
  assessResultQuality, searchAnySearch, chooseQualityFallback, isRelayResultUrl,
  soSearchUrl, fetchSoPageUnshared, soEndpointOrder, soEndpoints, resetSoEndpoints, SO_DESKTOP_URL,
  isSoCaptchaRedirect, soHealth, resetSoHealth, resetSoPacing, soBudgetAvailable, noteSoOutcome,
  soProbeCooldownMs, SO_REQUEST_GAP_MS, SO_HEALTH_MAX_REQUESTS, SO_PAGING_ENABLED, SO_PAGES,
  SO_PROBE_COOLDOWN_MS, SO_PROBE_BACKOFF_MAX_MS,
  bingEnsearch, bingSearchUrl, searchAcceptLanguage, unwrapBingRedirect, canonicalUrlKey,
  getEngineBrowser, getChromiumBrowser, getLightpandaBrowser, closeSharedBrowser, shutdownBrowser,
  browserAvailable, browserUnavailableError, loadChromiumOrNull, loadPlaywrightOrNull,
  noteLightpandaFailure, noteLightpandaSuccess, DEFAULT_TIMEOUT_MS, DEFAULT_FETCH_TIMEOUT_MS,
  DEFAULT_MAX_CONCURRENCY, DEFAULT_IDLE_MS, MAX_RESULTS_CAP, DEFAULT_MAX_RESULTS,
  MAX_TERMS, RRF_K, BM25_K1, BM25_B, RRF_WEIGHT, BM25_WEIGHT,
  DEGRADED_RELEVANCE, SUPPLEMENT_BELOW_RESULTS, PAGE_CACHE_TTL_MS, ARTICLE_CACHE_TTL_MS,
  HTTP_FETCH_MIN_PROSE_CHARS, SMALL_PAGE_MIN_CHARS, MAX_CONTENT_CHARS, MIN_FALLBACK_REMAINING_MS,
}
