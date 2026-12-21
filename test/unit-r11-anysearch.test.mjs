import './setup-cache.mjs'
/**
 * R11: quality-gated AnySearch fallback.
 *
 * The fallback must be conservative: it is allowed to rescue an empty or clearly
 * off-topic answer, but it must never turn an empty failure into low-quality rows.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { stubFetch } from './helpers.mjs'
import {
  assessResultQuality, chooseQualityFallback, isRelayResultUrl,
  runSearch, searchAnySearch,
} from '../index.js'

const row = (url, title, snippet = '') => ({ url, title, snippet })

function bingHtml(rows) {
  const items = rows.map((item, i) => (
    `<li class="b_algo"><h2><a href="${item.url ?? `https://example.org/${i}`}">${item.title}</a></h2>`
    + `<p>${item.snippet ?? ''}</p></li>`
  ))
  return `<ol id="b_results">${items.join('')}</ol>`
}

test('quality gate flags empty, off-topic, duplicate and spam-only answers', () => {
  assert.equal(assessResultQuality('alpha beta', []).lowConfidence, true)
  assert.equal(assessResultQuality('alpha beta', [
    row('https://example.com/a', 'Kimi Work', 'AI office'),
    row('https://example.com/b', 'Qwen', 'model'),
  ]).lowConfidence, true)

  assert.equal(assessResultQuality('alpha beta', [
    row('https://example.com/a', 'Alpha Beta guide', 'alpha beta'),
    row('https://example.com/b', 'Beta alpha notes', 'alpha beta'),
  ]).lowConfidence, false)

  const duplicate = assessResultQuality('alpha beta', [
    row('https://example.com/a', 'Alpha beta', 'alpha beta'),
    row('https://example.com/a', 'Alpha beta again', 'alpha beta'),
    row('https://example.com/a', 'Alpha beta third', 'alpha beta'),
  ])
  assert.ok(duplicate.reasons.includes('duplicate'))
  assert.equal(duplicate.lowConfidence, true)

  const spam = assessResultQuality('alpha beta', [
    row('https://casino.com/alpha-beta', 'Alpha beta', 'alpha beta'),
    row('https://bet77.net/alpha-beta', 'Alpha beta', 'alpha beta'),
  ])
  assert.ok(spam.reasons.includes('spam'))
  assert.equal(spam.lowConfidence, true)
})

test('relay URLs are rejected, direct URLs are kept', () => {
  assert.equal(isRelayResultUrl('https://www.google.com/goto?url=https%3A%2F%2Fexample.com'), true)
  assert.equal(isRelayResultUrl('https://www.google.com/url?q=https%3A%2F%2Fexample.com'), true)
  assert.equal(isRelayResultUrl('https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com'), true)
  assert.equal(isRelayResultUrl('https://github.com/DDDMUC/dsh-free-search'), false)
})

test('searchAnySearch parses rows, filters relay links, and sends the expected body', async () => {
  const stub = stubFetch(async (url, init) => {
    assert.equal(url, 'https://api.anysearch.com/v1/search')
    const body = JSON.parse(init.body)
    assert.deepEqual(body, { query: 'alpha beta', max_results: 5 })
    return new Response(JSON.stringify({
      code: 0,
      data: {
        results: [
          { url: 'https://example.com/a', title: 'Alpha &amp; Beta', snippet: 'Useful' },
          { url: 'https://www.google.com/goto?url=https%3A%2F%2Fexample.com%2Fb', title: 'Relay' },
          { url: 'https://example.com/a', title: 'Duplicate' },
          { url: 'https://example.com/c', title: 'Alpha Beta Two', snippet: 'Also useful' },
        ],
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  try {
    const result = await searchAnySearch('alpha beta', 5, Date.now() + 5000, undefined)
    assert.deepEqual(result.sources.map(source => source.url), [
      'https://example.com/a',
      'https://example.com/c',
    ])
    assert.equal(result.sources[0].title, 'Alpha & Beta')
  } finally {
    stub.restore()
  }
})

test('runSearch rescues an off-topic Bing answer with AnySearch', async () => {
  let anySearchCalls = 0
  const stub = stubFetch(async (url) => {
    const host = new URL(url).hostname
    if (host === 'api.anysearch.com') {
      anySearchCalls += 1
      return new Response(JSON.stringify({
        code: 0,
        data: {
          results: [
            {
              url: 'https://github.com/DDDMUC/dsh-free-search',
              title: 'DDDMUC/dsh-free-search',
              snippet: 'GitHub project',
            },
            {
              url: 'https://skillhub.cn/plugins/DDDMUC/dsh-free-search',
              title: 'DDDMUC/dsh-free-search',
              snippet: 'GitHub plugin',
            },
          ],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    // Bing answers every rewrite with unrelated AI-company pages.
    return new Response(bingHtml([
      row('https://example.com/kimi', 'Kimi Work', 'AI office'),
      row('https://example.com/qwen', 'Qwen', 'model'),
    ]), { status: 200, headers: { 'content-type': 'text/html' } })
  })
  try {
    const result = await runSearch('DDDMUC dsh-free-search github', 5, 8000)
    assert.equal(anySearchCalls, 1)
    assert.ok(result.sources.some(source => source.url === 'https://github.com/DDDMUC/dsh-free-search'))
    assert.match(result.content, /AnySearch/)
  } finally {
    stub.restore()
  }
})

test('searchAnySearch honors a site: constraint', async () => {
  const stub = stubFetch(async () => new Response(JSON.stringify({
    code: 0,
    data: {
      results: [
        { url: 'https://github.com/DDDMUC/dsh-free-search', title: 'Repository' },
        { url: 'https://example.com/dsh-free-search', title: 'Mirror page' },
      ],
    },
  }), { status: 200, headers: { 'content-type': 'application/json' } }))
  try {
    const result = await searchAnySearch('site:github.com dsh-free-search', 5, Date.now() + 5000, undefined)
    assert.deepEqual(result.sources.map(source => source.url), [
      'https://github.com/DDDMUC/dsh-free-search',
    ])
  } finally {
    stub.restore()
  }
})

test('chooseQualityFallback replaces a low-quality answer, but keeps a healthy one', () => {
  const query = 'alpha beta'
  const healthy = [
    row('https://example.com/a', 'Alpha Beta guide', 'alpha beta'),
    row('https://example.com/b', 'Beta Alpha notes', 'alpha beta'),
  ]
  const better = [
    row('https://example.org/x', 'Alpha Beta official', 'alpha beta'),
    row('https://example.org/y', 'Alpha Beta docs', 'alpha beta'),
  ]
  assert.equal(chooseQualityFallback(query, healthy, healthy, 5).used, false)
  assert.equal(chooseQualityFallback(query, [], better, 5).used, true)
  assert.equal(chooseQualityFallback(query, [
    row('https://example.com/junk', 'Kimi Work', 'AI'),
  ], better, 5).used, true)
})
