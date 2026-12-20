import './setup-cache.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHarness, stubFetch } from './helpers.mjs'
import { validateFetchUrl, isChineseQuery, isPureChineseQuery, queryTokens } from '../index.js'

test('apply registers the search/fetch providers and only the alias-management tool', async () => {
  const harness = createHarness()
  try {
    assert.ok(harness.providers.search, 'search provider registered')
    assert.equal(harness.providers.search.id, 'lightpanda-search')
    assert.equal(harness.providers.fetch.id, 'lightpanda-article')
    assert.equal(harness.tools.length, 1)
    assert.equal(harness.tools[0].name, 'search_alias', 'search is replaced through the web seam; the tool only manages query aliases')
    assert.equal(harness.providers.search.available(), true)
  } finally {
    await harness.dispose()
  }
})

test('search rejects an empty query with WEB_INVALID_QUERY', async () => {
  const harness = createHarness()
  try {
    await assert.rejects(
      async () => harness.providers.search.search({ query: '   ' }),
      (error) => error.code === 'WEB_INVALID_QUERY',
    )
  } finally {
    await harness.dispose()
  }
})

test('fetch rejects private and loopback URLs', async () => {
  const harness = createHarness()
  try {
    await assert.rejects(
      async () => harness.providers.fetch.fetch({ url: 'http://127.0.0.1:3081/' }),
      (error) => error.code === 'WEB_INVALID_URL',
    )
    await assert.rejects(
      async () => harness.providers.fetch.fetch({ url: 'file:///etc/passwd' }),
      (error) => error.code === 'WEB_INVALID_URL',
    )
    assert.throws(() => validateFetchUrl('http://169.254.169.254/latest/meta-data/'), /private or local/i)
  } finally {
    await harness.dispose()
  }
})

test('basic query helpers behave as expected', () => {
  assert.equal(isChineseQuery('决策树 算法'), true)
  assert.equal(isChineseQuery('decision tree'), false)
  assert.equal(isPureChineseQuery('决策树 算法'), true)
  assert.equal(isPureChineseQuery('决策树 algorithm'), false)
  assert.deepEqual(queryTokens('决策树 算法'), ['决策树', '算法'])
  assert.deepEqual(queryTokens('decision tree'), ['decision', 'tree'])
})

test('search over the HTTP path parses a mocked Bing page', async () => {
  const harness = createHarness()
  const stub = stubFetch((url) => {
    if (url.includes('bing.com')) {
      return `<ol id="b_results"><li class="b_algo"><h2><a href="https://example.org/a">Example A</a></h2><p>First snippet</p></li><li class="b_algo"><h2><a href="https://example.org/b">Example B</a></h2><p>Second snippet</p></li></ol>`
    }
    throw new Error(`unexpected fetch ${url}`)
  })
  try {
    const result = await harness.providers.search.search({ query: 'example query', maxResults: 2 })
    assert.equal(result.sources.length, 2)
    assert.equal(result.sources[0].url, 'https://example.org/a')
    assert.equal(result.sources[0].title, 'Example A')
    assert.match(result.sources[0].snippet ?? '', /First snippet/)
    assert.match(result.content, /Bing/)
  } finally {
    stub.restore()
    await harness.dispose()
  }
})
