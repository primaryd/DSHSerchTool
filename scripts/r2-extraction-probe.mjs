/**
 * R2 extraction live probe (not part of `node --test`; needs network + a browser for
 * pages whose HTTP body is thin). Run:
 *
 *   WEB_SEARCH_CACHE_DB=/tmp/r2-extraction-probe.db node scripts/r2-extraction-probe.mjs out.json
 *
 * For each target it records two things:
 *   - the REAL end-to-end `runFetch` result (chars, status, latency, failure code, truncation);
 *   - source/structure metrics from one raw HTTP fetch (title, source paragraph/heading counts)
 *     plus post-extraction metrics on the returned content (paragraph count, avg length,
 *     heading-like lines, boilerplate markers).
 *
 * The raw fetch and runFetch are separate requests; network variance is expected. The
 * numbers are for same-session before/after comparison, not an absolute quality score.
 */
process.env.WEB_SEARCH_CACHE_DB = process.env.WEB_SEARCH_CACHE_DB || '/tmp/r2-extraction-probe.db'
const OUT = process.argv[2] || '/tmp/r2-extraction-probe.json'

const { createHarness } = await import('../test/helpers.mjs')
const { runFetch, extractArticleHttp, extractTitle } = await import('../index.js')

const TARGETS = [
  { url: 'https://example.com/', tag: 'tiny' },
  { url: 'https://nodejs.org/api/fs.html', tag: 'docs' },
  { url: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/map', tag: 'docs' },
  { url: 'https://github.com/torvalds/linux', tag: 'repo-readme' },
  { url: 'https://raw.githubusercontent.com/torvalds/linux/master/README', tag: 'plain-text' },
  { url: 'https://www.ruanyifeng.com/blog/2014/05/restful_api.html', tag: 'cn-blog' },
  { url: 'https://www.ibm.com/developerworks/cn/linux/l-cn-gccoptim/', tag: 'cn-article' },
  { url: 'https://www.cnblogs.com/r00tuser/p/7255939.html', tag: 'cn-blog' },
  { url: 'https://www.liaoxuefeng.com/wiki/1016959663602400/1017063826246112', tag: 'cn-tutorial' },
  { url: 'https://www.36kr.com/', tag: 'challenge' },
  { url: 'https://react.dev/learn', tag: 'js-heavy' },
  { url: 'https://example.com/definitely-missing-xyz-123', tag: '404' },
]

const CONFIG = {
  timeoutMs: 20000,
  fetchTimeoutMs: 20000,
  maxConcurrency: 2,
  idleMs: 50,
  browserEngine: 'lightpanda',
  lightpandaCdpUrl: 'http://127.0.0.1:9222',
  lightpandaAutoStart: true,
  lightpandaBin: '/usr/local/bin/lightpanda',
  lightpandaFailThreshold: 3,
  lightpandaCooldownMs: 60000,
}

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36'

function analyzeText(text) {
  const paras = text.split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean)
  const lines = text.split('\n').map((s) => s.trim()).filter(Boolean)
  const lens = paras.map((p) => p.length)
  const avg = lens.length ? Math.round(lens.reduce((a, b) => a + b, 0) / lens.length) : 0
  // Heading-like lines: short, standalone, no sentence-ending punctuation, no link markup.
  const headings = lines.filter((l) => l.length <= 80 && l.length >= 2 && !/[.!?。！？；;]$/.test(l) && !/[{}<>|]/.test(l)).length
  const boilerplate = {
    nav: /\b(home|menu|navigation|sidebar|login|sign in|sign up|subscribe|newsletter)\b/i.test(text),
    cookie: /\b(cookie|隐私政策|用户协议|隐私设置)\b/i.test(text),
    share: /\b(share|分享到|转发|微博|wechat|twitter|facebook)\b/i.test(text),
    related: /\b(related|推荐阅读|相关文章|猜你喜欢|热门推荐)\b/i.test(text),
    copyright: /\b(all rights reserved|版权所有|©|copyright)\b/i.test(text),
  }
  const boilerplateHits = Object.values(boilerplate).filter(Boolean).length
  return { paragraphs: paras.length, avgParagraphChars: avg, headingLikeLines: headings, boilerplate, boilerplateHits }
}

function analyzeSource(html) {
  const paras = (html.match(/<p\b[^>]*>/gi) || []).length
  const headings = (html.match(/<h[1-6]\b[^>]*>/gi) || []).length
  const nav = (html.match(/<(nav|header|footer|aside)\b[^>]*>/gi) || []).length
  return { sourceParagraphs: paras, sourceHeadings: headings, sourceNavBlocks: nav, rawHtmlChars: html.length }
}

async function rawFetch(url) {
  const started = Date.now()
  const res = await fetch(url, {
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(12000),
  })
  const html = await res.text()
  return { html, status: res.status, ms: Date.now() - started, finalUrl: res.url || url }
}

const harness = createHarness(CONFIG)
const rows = []
try {
  for (const { url, tag } of TARGETS) {
    const row = { url, tag }
    // Source structure + title (best-effort; does not fail the whole probe).
    try {
      const raw = await rawFetch(url)
      row.source = { status: raw.status, ms: raw.ms, finalUrl: raw.finalUrl, ...analyzeSource(raw.html) }
      row.title = extractTitle(raw.html)
      const httpOnly = extractArticleHttp(raw.html, row.title)
      row.httpOnly = { chars: httpOnly.text.length, ...analyzeText(httpOnly.text) }
    } catch (e) {
      row.source = { error: String(e?.message ?? e) }
    }
    // Real end-to-end result.
    const started = Date.now()
    try {
      const result = await runFetch(url, CONFIG.fetchTimeoutMs)
      row.fetch = {
        ok: true,
        ms: Date.now() - started,
        status: result.statusCode,
        chars: result.body.content.length,
        truncated: result.truncated,
        finalUrl: result.url,
        ...analyzeText(result.body.content),
        head: result.body.content.slice(0, 120).replace(/\s+/g, ' '),
      }
    } catch (e) {
      row.fetch = {
        ok: false,
        ms: Date.now() - started,
        code: e?.code ?? null,
        message: String(e?.message ?? e).slice(0, 200),
      }
    }
    rows.push(row)
    console.log(JSON.stringify({ tag, url, chars: row.fetch.chars ?? 0, status: row.fetch.status ?? null, code: row.fetch.code ?? null, ms: row.fetch.ms }))
  }
} finally {
  await harness.dispose()
}

const { writeFileSync } = await import('node:fs')
writeFileSync(OUT, JSON.stringify({ createdAt: new Date().toISOString(), config: CONFIG, rows }, null, 2))
console.log('WROTE', OUT)
