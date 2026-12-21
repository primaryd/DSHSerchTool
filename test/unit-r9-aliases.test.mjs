import './setup-cache.mjs'
/**
 * R9 alias engine: hyphen/dot proper nouns are rewritten before the query reaches the
 * engine. `Counter-Strike` is split at the hyphen and answered as a dictionary or gaming
 * news page; `Node.js` and `GPT-4` have the same failure. The built-in seed table fixes
 * the common cases deterministically (web-search-craft's first rule), and the
 * `search_alias` tool lets a model add a rule it verified itself, with pending→active
 * promotion and failure-based auto-disable. Operator spans (`site:`, `filetype:`,
 * `-term`, quoted phrases) are never rewritten.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
let DatabaseSync
try { ({ DatabaseSync } = await import('node:sqlite')) } catch {}
import { createHarness, stubFetch } from './helpers.mjs'
import { SEARCH_OPERATOR_RE, LOW_CONFIDENCE_NOTICE, runSearch } from '../index.js'
import {
  applyQueryAliases, createAliasRule, setAliasRuleEnabled, loadAliasRules,
  recordAliasOutcome, SEED_ALIAS_RULES, ALIAS_DB_PATH, __resetAliasStoreForTests,
} from '../aliases.js'

/** A minimal Bing-shaped result page the parser understands. */
function bingHtml(rows) {
  const items = rows.map((row, i) => (
    `<li class="b_algo"><h2><a href="${row.url ?? `https://example.org/${i}`}">${row.title}</a></h2>`
    + `<p>${row.snippet ?? ''}</p></li>`
  ))
  return `<ol id="b_results">${items.join('')}</ol>`
}

/** 360 answers with its rate-limit redirect, so runSearch falls back to Bing. */
function stubBingOnly(handler) {
  return stubFetch(async (url, init) => {
    const host = new URL(url).hostname
    if (host === 'm.so.com' || host.endsWith('.so.com')) {
      return new Response(null, {
        status: 302,
        headers: { location: 'http://qcaptcha.so.com/?ret=x' },
      })
    }
    if (host === 'api.anysearch.com') {
      return new Response(JSON.stringify({ code: 0, data: { results: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return handler(url, init)
  })
}

test('built-in alias table rewrites hyphen/dot proper nouns', () => {
  const cases = [
    ['Counter-Strike Major winners', 'CSGO Major winners'],
    ['Counter-Strike 2 赛事', 'CS2 赛事'],
    ['Node.js 安装教程', 'NodeJS 安装教程'],
    ['GPT-4 和 GPT-4o 对比', 'GPT4 和 GPT4o 对比'],
    ['Vue.js 入门', 'Vue3 入门'],
    ['CS:GO Major 冠军', 'CSGO Major 冠军'],
  ]
  for (const [input, expected] of cases) {
    const result = applyQueryAliases(input, SEARCH_OPERATOR_RE)
    assert.equal(result.query, expected, input)
    assert.ok(result.applied.length > 0, input)
  }
  assert.ok(SEED_ALIAS_RULES.some(rule => rule.from === 'Counter-Strike' && rule.to === 'CSGO'))
})

test('alias leaves operators, quoted phrases and partial words untouched', () => {
  const cases = [
    ['site:github.com Node.js tutorial', 'site:github.com NodeJS tutorial'],
    ['filetype:pdf GPT-4 paper', 'filetype:pdf GPT4 paper'],
    ['"Node.js tutorial" -Node.js', '"Node.js tutorial" -Node.js'],
    ['MyNode.jsBook', 'MyNode.jsBook'],
    ['GPT-4o', 'GPT4o'],
  ]
  for (const [input, expected] of cases) {
    const result = applyQueryAliases(input, SEARCH_OPERATOR_RE)
    assert.equal(result.query, expected, input)
  }
  const applied = applyQueryAliases('site:github.com Node.js tutorial', SEARCH_OPERATOR_RE).applied
  assert.deepEqual(applied.map(item => [item.from, item.to]), [['Node.js', 'NodeJS']])
})

test('model aliases validate, promote on success and auto-disable after failures', () => {
  __resetAliasStoreForTests()
  // Invalid shapes are rejected with a reason, not stored.
  assert.equal(createAliasRule({ from: 'AI', to: 'ArtificialIntelligence', evidence: 'this should be rejected' }).ok, false)
  assert.equal(createAliasRule({ from: 'Socket.IO', to: 'SocketIO', evidence: 'short' }).ok, false)
  assert.equal(createAliasRule({ from: 'CS:GO', to: 'csgo', evidence: 'same meaning but lowercase' }).ok, true, 'distinct case is allowed')
  // Seed rules are read-only: neither overwritten nor disabled.
  const seed = loadAliasRules().find(rule => rule.from === 'Counter-Strike' && rule.to === 'CSGO')
  assert.ok(seed)
  const overwrite = createAliasRule({ from: 'Counter-Strike', to: 'CS2', evidence: '原查询词典页；改 CS2 后切题' })
  assert.equal(overwrite.ok, false)
  assert.match(overwrite.message, /已有映射|种子/)
  assert.equal(setAliasRuleEnabled(seed.id, false).ok, false)

  // A new model rule starts pending, rewrites immediately, and is promoted on success.
  const added = createAliasRule({ from: 'Socket.IO', to: 'SocketIO', evidence: '原查询返回词典页；改 SocketIO 后 6/8 条切题' })
  assert.equal(added.ok, true, added.message)
  assert.equal(added.rule.status, 'pending')
  const before = applyQueryAliases('Socket.IO 教程', SEARCH_OPERATOR_RE)
  assert.equal(before.query, 'SocketIO 教程')
  recordAliasOutcome(before.applied, true)
  const promoted = loadAliasRules().find(rule => rule.from === 'Socket.IO')
  assert.equal(promoted.status, 'active')
  assert.equal(promoted.successes, 1)

  // Two failures for a pending rule disable it; re-enabling resets it to pending.
  const flaky = createAliasRule({ from: 'ASP.NET', to: 'ASPNet', evidence: '原查询返回词典页；改 ASPNet 后切题' })
  assert.equal(flaky.ok, true, flaky.message)
  const applied = applyQueryAliases('ASP.NET Core', SEARCH_OPERATOR_RE)
  assert.equal(applied.query, 'ASPNet Core')
  recordAliasOutcome(applied.applied, false)
  recordAliasOutcome(applied.applied, false)
  const disabled = loadAliasRules().find(rule => rule.from === 'ASP.NET')
  assert.equal(disabled.status, 'disabled')
  assert.equal(applyQueryAliases('ASP.NET Core', SEARCH_OPERATOR_RE).query, 'ASP.NET Core', 'disabled rules do not rewrite')
  assert.equal(setAliasRuleEnabled(disabled.id, true).ok, true)
  const reenabled = loadAliasRules().find(rule => rule.from === 'ASP.NET')
  assert.equal(reenabled.status, 'pending')
  assert.equal(reenabled.successes, 0)
  assert.equal(applyQueryAliases('ASP.NET Core', SEARCH_OPERATOR_RE).query, 'ASPNet Core')
})

test('alias cache notices rules committed by another database connection', { skip: DatabaseSync ? false : 'requires node:sqlite (Node 22.5+)' }, () => {
  __resetAliasStoreForTests()
  const stamp = Date.now()
  const from = `Ext.Proc-${stamp}`
  const to = `ExtProc${stamp}`
  applyQueryAliases('Node.js guide', SEARCH_OPERATOR_RE)
  const db = new DatabaseSync(ALIAS_DB_PATH)
  try {
    const now = new Date().toISOString()
    db.prepare(`
      INSERT INTO search_aliases
        (from_term, to_term, kind, priority, status, source, evidence, created_at, updated_at)
      VALUES (?, ?, 'alias', 80, 'active', 'model', ?, ?, ?)
    `).run(from, to, 'external connection test', now, now)
    const result = applyQueryAliases(`${from} guide`, SEARCH_OPERATOR_RE)
    assert.equal(result.query, `${to} guide`)
    assert.equal(loadAliasRules().find(rule => rule.from === from)?.to, to)
  } finally {
    db.prepare('DELETE FROM search_aliases WHERE from_term = ? AND to_term = ?').run(from, to)
    db.close()
    __resetAliasStoreForTests()
  }
})

test('search_alias tool is registered, validates input and manages aliases', async () => {
  __resetAliasStoreForTests()
  const harness = createHarness()
  try {
    assert.equal(harness.tools.length, 1)
    const tool = harness.tools[0]
    assert.equal(tool.name, 'search_alias')
    assert.deepEqual(tool.parameters.required, ['action'])
    assert.equal(tool.parameters.properties.action.type, 'string')
    assert.match(tool.description, /Counter-Strike/)

    const bad = await tool.execute({ action: 'add', from: 'AI', to: 'ArtificialIntelligence', evidence: 'not a proper noun' })
    assert.equal(bad.ok, false)
    const added = await tool.execute({
      action: 'add', from: 'gRPC-Web', to: 'gRPCWeb',
      evidence: '原查询返回词典页；改 gRPCWeb 后 5/8 条切题',
    })
    assert.equal(added.ok, true, added.message)
    assert.match(added.message, /pending/)

    const listed = await tool.execute({ action: 'list' })
    assert.equal(listed.ok, true)
    assert.ok(listed.rules.some(rule => rule.from === 'gRPC-Web' && rule.status === 'pending'))
    assert.match(tool.output.render({}, listed)[0].text, /gRPC-Web → gRPCWeb/)

    const disabled = await tool.execute({ action: 'disable', id: added.rule.id })
    assert.equal(disabled.ok, true, disabled.message)
    assert.equal(loadAliasRules().find(rule => rule.from === 'gRPC-Web').status, 'disabled')
    const enabled = await tool.execute({ action: 'enable', id: added.rule.id })
    assert.equal(enabled.ok, true, enabled.message)
    assert.equal(loadAliasRules().find(rule => rule.from === 'gRPC-Web').status, 'pending')

    const unknown = await tool.execute({ action: 'nope' })
    assert.equal(unknown.ok, false)
  } finally {
    await harness.dispose()
  }
})

test('runSearch rewrites the alias before requesting and reports it in content', async () => {
  const suffix = `r9a${Date.now()}`
  const raw = `Counter-Strike Major ${suffix}`
  const expected = `CSGO Major ${suffix}`
  const goodRows = Array.from({ length: 5 }, (_, i) => ({
    url: i % 2 === 0 ? `https://www.hltv.org/${i}` : `https://liquipedia.net/${i}`,
    title: `CSGO Major ${suffix} ${i}`,
    snippet: `Counter-Strike Major ${suffix} results`,
  }))
  const calls = []
  const stub = stubBingOnly(async (url) => {
    calls.push(new URL(url).searchParams.get('q'))
    return bingHtml(goodRows)
  })
  try {
    const result = await runSearch(raw, 5, 8000)
    assert.ok(calls.length >= 1)
    assert.ok(calls.every(q => q === expected), calls.join(' | '))
    assert.equal(result.sources.length, 5)
    assert.match(result.content, new RegExp(`已按别名改写为「${expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}」`))
    assert.ok(!result.content.includes(LOW_CONFIDENCE_NOTICE), result.content)
    const seed = loadAliasRules().find(rule => rule.from === 'Counter-Strike' && rule.to === 'CSGO')
    assert.ok(seed.successes >= 1, 'a healthy alias-assisted answer counts as a success')
  } finally {
    stub.restore()
  }
})
