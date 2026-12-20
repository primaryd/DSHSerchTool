import './setup-cache.mjs'
/**
 * R5 quality follow-up: three fixes driven by the R4 47-query evaluation and live probes.
 *
 * 1. English specificity-collapse retry — Bing answers the common first word of an English
 *    technical query (`python asyncio timeout` → python.org install pages). Dropping that
 *    word restores the specific answer; the retry is adopted only when it matched more of
 *    the original terms and is not degraded itself.
 * 2. `site:` constraint fallback — an engine that ignores `site:` returns off-domain rows;
 *    enforcing the constraint then kept one accidental match and dropped the rest.
 * 3. One-character Han runs (和 / 与 / 的) are not topic evidence — counting `和` as a topic
 *    token let a single Chinese page pass the half-token gate for `Python 和 Java 区别`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { stubFetch } from './helpers.mjs'
import {
  queryTokens, mergeRanked, englishSpecificityRetryQuery, matchedEnglishTerms, runSearch,
} from '../index.js'

/** A minimal Bing-shaped result page the parser understands. */
function bingHtml(rows) {
  const items = rows.map((row, i) => (
    `<li class="b_algo"><h2><a href="${row.url ?? `https://example.org/${i}`}">${row.title}</a></h2>`
    + `<p>${row.snippet ?? ''}</p></li>`
  ))
  return `<ol id="b_results">${items.join('')}</ol>`
}

test('queryTokens ignores one-character Han connectors as topic evidence', () => {
  assert.deepEqual(queryTokens('Python 和 Java 区别'), ['区别', 'python', 'java'])
  assert.deepEqual(queryTokens('猫'), [])
  assert.deepEqual(queryTokens('决策树 算法'), ['决策树', '算法'])
})

test('englishSpecificityRetryQuery drops the leading content word only when safe', () => {
  assert.equal(englishSpecificityRetryQuery('python asyncio timeout'), 'asyncio timeout')
  assert.equal(englishSpecificityRetryQuery('git rebase interactive squash'), 'rebase interactive squash')
  assert.equal(englishSpecificityRetryQuery('react useEffect cleanup function'), 'useEffect cleanup function')
  // The candidate is allowed; runSearch rejects it because the retry does not match more terms.
  assert.equal(englishSpecificityRetryQuery('rust borrow checker lifetime'), 'borrow checker lifetime')
  assert.equal(englishSpecificityRetryQuery('OAuth 2.0 PKCE flow explained'), undefined)
  assert.equal(englishSpecificityRetryQuery('site:github.com tokio spawn'), undefined)
  assert.equal(englishSpecificityRetryQuery('"hello world" test query'), undefined)
  assert.equal(englishSpecificityRetryQuery('python tutorial'), undefined)
  assert.equal(englishSpecificityRetryQuery('决策树 算法 原理'), undefined)
})

test('matchedEnglishTerms counts original content words present in the answer', () => {
  const rows = [
    { url: 'https://www.python.org/', title: 'Welcome to Python.org', snippet: 'Python is a language' },
    { url: 'https://docs.python.org/3/library/asyncio-task.html', title: 'asyncio timeout guide', snippet: 'python asyncio timeout explained' },
  ]
  assert.deepEqual(matchedEnglishTerms('python asyncio timeout', rows), ['python', 'asyncio', 'timeout'])
  assert.deepEqual(matchedEnglishTerms('python asyncio timeout', rows.slice(0, 1)), ['python'])
})

test('mergeRanked does not collapse a site: query to one row when the engine ignored the operator', () => {
  const rows = [
    { url: 'https://docs.rs/tokio/latest/tokio/', title: 'tokio - Rust', snippet: 'tokio spawn runtime' },
    { url: 'https://tokio.rs/tokio/tutorial/spawning', title: 'Spawning - Tokio', snippet: 'tokio spawn' },
    { url: 'https://zhuanlan.zhihu.com/p/1', title: 'Tokio spawn 用法', snippet: 'tokio spawn' },
    { url: 'https://blog.csdn.net/a/1', title: 'tokio spawn 教程', snippet: 'tokio spawn' },
  ]
  const merged = mergeRanked(rows, [], 'site:github.com tokio spawn', 4)
  assert.ok(merged.length >= 3, `expected >=3 rows, got ${merged.length}`)
  assert.equal(new Set(merged.map(s => s.url)).size, merged.length)
})

test('mergeRanked still enforces site: when at least two rows are on the constrained domain', () => {
  const rows = [
    { url: 'https://zhuanlan.zhihu.com/p/1', title: '决策树 算法 原理', snippet: '决策树 算法' },
    { url: 'https://zhuanlan.zhihu.com/p/2', title: '决策树 算法 实现', snippet: '决策树 算法' },
    { url: 'https://zhuanlan.zhihu.com/p/3', title: '决策树 算法 教程', snippet: '决策树 算法' },
    { url: 'https://blog.csdn.net/a/1', title: '决策树 算法 详解', snippet: '决策树 算法' },
  ]
  const merged = mergeRanked(rows, [], 'site:zhihu.com 决策树', 4)
  assert.equal(merged.length, 3)
  for (const source of merged) assert.ok(new URL(source.url).hostname.endsWith('zhihu.com'), source.url)
})

test('runSearch returns the engine list instead of one row when site: is ignored', async () => {
  const rows = [
    { url: 'https://docs.rs/tokio/latest/tokio/', title: 'tokio - Rust', snippet: 'tokio spawn runtime' },
    { url: 'https://tokio.rs/tokio/tutorial/spawning', title: 'Spawning - Tokio', snippet: 'tokio spawn' },
    { url: 'https://zhuanlan.zhihu.com/p/1', title: 'Tokio spawn 用法', snippet: 'tokio spawn' },
    { url: 'https://blog.csdn.net/a/1', title: 'tokio spawn 教程', snippet: 'tokio spawn' },
  ]
  const stub = stubFetch(async (url) => {
    const q = new URL(url).searchParams.get('q')
    return q === 'site:github.com tokio spawn' ? bingHtml(rows) : bingHtml([])
  })
  try {
    const result = await runSearch('site:github.com tokio spawn', 5, 3000)
    assert.ok(result.sources.length >= 3, `expected >=3 rows, got ${result.sources.length}`)
    assert.match(result.content, /通过 Bing/)
    assert.match(result.content, /忽略了 site:github\.com 约束/)
  } finally {
    stub.restore()
  }
})

test('runSearch retries an English specificity-collapse answer without its leading common word', async () => {
  const suffix = `r5eng${Date.now()}`
  const original = `python asyncio timeout ${suffix}`
  const retryQuery = `asyncio timeout ${suffix}`
  const originalRows = [
    { url: 'https://www.python.org/', title: 'Welcome to Python.org', snippet: 'Python is a programming language' },
    { url: 'https://www.python.org/downloads/', title: 'Download Python | Python.org', snippet: 'Download the latest Python' },
    { url: 'https://docs.python.org/3/', title: 'Python 3 documentation', snippet: 'Python docs' },
    { url: 'https://www.runoob.com/python/', title: 'Python 教程', snippet: 'Python 基础教程' },
  ]
  const retryRows = [
    { url: 'https://docs.python.org/3/library/asyncio-task.html', title: `asyncio timeout ${suffix}`, snippet: `python asyncio timeout ${suffix} guide` },
    { url: 'https://stackoverflow.com/questions/1', title: `asyncio timeout handling ${suffix}`, snippet: `python asyncio timeout ${suffix}` },
    { url: 'https://superfastpython.com/asyncio-timeout/', title: `asyncio timeout ${suffix}`, snippet: `python asyncio timeout ${suffix}` },
  ]
  const calls = []
  const stub = stubFetch(async (url) => {
    const q = new URL(url).searchParams.get('q')
    calls.push(q)
    if (q === original) return bingHtml(originalRows)
    if (q === retryQuery) return bingHtml(retryRows)
    return bingHtml([])
  })
  try {
    // The retry is only attempted when a meaningful slice of the caller's budget remains
    // (MIN_FALLBACK_REMAINING_MS), so give the stub a normal search budget.
    const result = await runSearch(original, 5, 8000)
    assert.deepEqual(calls, [original, retryQuery])
    assert.ok(result.sources.some(source => source.url.includes('asyncio-task')))
    assert.ok(!result.sources.some(source => source.url === 'https://www.python.org/'))
    assert.ok(result.content.includes(`改写为「${retryQuery}」重试`), result.content)
    assert.ok(!result.content.includes('准确性存疑'), result.content)
  } finally {
    stub.restore()
  }
})
