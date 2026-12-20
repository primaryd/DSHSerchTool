/**
 * Offline contract tests for the round-6 fresh query fixture.
 *
 * The R6 set is deliberately independent from R4 (no shared queries) and is
 * meant to be a reusable, generalisation-oriented A/B probe: schema validity,
 * category coverage, unique ids/queries, disjoint gold/forbid hosts, and
 * non-filler topic terms. No network, no cache DB.
 */
import './setup-cache.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  QUALITY_QUERIES_R6, CATEGORY_ORDER_R6,
} from './fixtures/quality-queries-r6.mjs'
import { QUALITY_QUERIES_R4 } from './fixtures/quality-queries-r4.mjs'

const HOST_RE = /^[a-z0-9.-]+\.[a-z]{2,}$/
const hostMatches = (host, suffix) => host === suffix || host.endsWith(`.${suffix}`)

test('r6 fixture: size and category coverage', () => {
  assert.equal(QUALITY_QUERIES_R6.length, 31)
  const counts = {}
  for (const entry of QUALITY_QUERIES_R6) counts[entry.category] = (counts[entry.category] ?? 0) + 1
  assert.deepEqual(Object.keys(counts).sort(), [...CATEGORY_ORDER_R6].sort())
  for (const cat of CATEGORY_ORDER_R6) assert.ok(counts[cat] >= 2, `${cat} has ${counts[cat]} queries`)
  assert.equal(Object.values(counts).reduce((a, b) => a + b, 0), QUALITY_QUERIES_R6.length)
})

test('r6 fixture: ids/query strings are unique; queries are disjoint from r4', () => {
  const ids = QUALITY_QUERIES_R6.map((e) => e.id)
  const queries = QUALITY_QUERIES_R6.map((e) => e.query)
  assert.equal(new Set(ids).size, ids.length)
  assert.equal(new Set(queries).size, queries.length)
  const r4Queries = new Set(QUALITY_QUERIES_R4.map((e) => e.query))
  for (const q of queries) assert.ok(!r4Queries.has(q), `query ${q} duplicates r4`)
})

test('r6 fixture: schema fields are present and well-typed', () => {
  for (const entry of QUALITY_QUERIES_R6) {
    assert.equal(typeof entry.id, 'string')
    assert.equal(typeof entry.query, 'string')
    assert.ok(CATEGORY_ORDER_R6.includes(entry.category))
    assert.ok(['zh', 'en', 'mixed'].includes(entry.language))
    assert.ok(Array.isArray(entry.topicTerms) && entry.topicTerms.length > 0, `${entry.id} topicTerms`)
    assert.ok(Array.isArray(entry.goldHosts), `${entry.id} goldHosts`)
    assert.ok(Array.isArray(entry.forbidHosts), `${entry.id} forbidHosts`)
    for (const term of entry.topicTerms) {
      assert.equal(typeof term, 'string')
      assert.ok(term.trim().length >= 2, `${entry.id} has too-short topic term ${term}`)
    }
    for (const host of [...entry.goldHosts, ...entry.forbidHosts]) {
      assert.match(host, HOST_RE, `${entry.id} bad host ${host}`)
      assert.equal(host, host.toLowerCase())
    }
    if (entry.year != null) assert.ok(Number.isInteger(entry.year) && entry.year >= 2020)
  }
})

test('r6 fixture: goldHosts and forbidHosts never overlap (suffix-wise)', () => {
  for (const entry of QUALITY_QUERIES_R6) {
    for (const g of entry.goldHosts) {
      for (const f of entry.forbidHosts) {
        assert.ok(!hostMatches(g, f) && !hostMatches(f, g), `${entry.id}: ${g} overlaps ${f}`)
      }
    }
  }
})

test('r6 fixture: sentence patterns and domains are represented', () => {
  const queries = QUALITY_QUERIES_R6.map((e) => e.query)
  assert.ok(queries.some((q) => /为什么/.test(q)), 'why-questions')
  assert.ok(queries.some((q) => /如何|怎么|怎样/.test(q)), 'how-to questions')
  assert.ok(queries.some((q) => /区别|vs/.test(q)), 'comparison questions')
  assert.ok(queries.some((q) => /^\d{4}/.test(q)), 'year-led recency queries')
  assert.ok(queries.some((q) => /^site:/.test(q)), 'site: operators')
  assert.ok(queries.some((q) => /^how |^what /.test(q)), 'English queries')
  assert.ok(queries.some((q) => /[A-Za-z]/.test(q) && /[\u4e00-\u9fff]/.test(q)), 'mixed zh/en')
})
