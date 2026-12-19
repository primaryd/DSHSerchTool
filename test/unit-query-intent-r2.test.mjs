/**
 * Round-2 query-intent regressions.
 *
 * Deterministic, offline tests for weather intent, deictic/year handling,
 * search-operator preservation, word-lookup detection and noise filters.
 * Every behaviour added in `index.js` for this workstream is covered here.
 */
import './setup-cache.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeWeatherQuery, stripTimeTerms, hasRecencyIntent, queryTokens,
  splitQueryTerms, isSingleTermRebuild, extractSearchOperators, isWordLookupQuery,
  isWordLookup, isNoiseSource, keepRelevant, relevanceScore, hasLatin,
  onTopicCount, noiseCount, distinctHostCount, titleIsTimeWord, filterYearOnlyResults,
} from '../index.js'

// ---------------------------------------------------------------------------
// Weather intent matrix
// ---------------------------------------------------------------------------

test('weather: genuine city + weather queries normalise to "<city>天气"', () => {
  const positives = [
    ['北京天气', '北京天气'],
    ['北京 天气', '北京天气'],
    ['天气 北京', '北京天气'],
    ['上海 明天 温度', '上海天气'],
    ['杭州 空气质量', '杭州天气'],
    ['长沙明日天气', '长沙天气'],
    ['明天北京会下雨吗', '北京天气'],
    ['上海今天气温多少', '上海天气'],
    ['上海天气 分析', '上海天气'],
    ['北京天气 穿什么', '北京天气'],
    ['北京 雷阵雨', '北京天气'],
    ['上海 降温', '上海天气'],
  ]
  for (const [query, expected] of positives) assert.equal(normalizeWeatherQuery(query), expected, query)
})

test('weather: forecast questions without a city are left alone', () => {
  for (const query of ['明天会下雨吗', '今天天气怎么样', '天气预报', '最近气温如何']) {
    assert.equal(normalizeWeatherQuery(query), undefined, query)
  }
})

test('weather: media titles and works containing weather words are NOT rewritten', () => {
  for (const query of [
    '天气之子 电影', '天气之子', '台风 战机', '台风 电影', '寒潮 电影',
    '雷阵雨 台词', '天气预报 电影', '下雪 小说', '紫外线 歌曲',
  ]) {
    assert.equal(normalizeWeatherQuery(query), undefined, query)
  }
})

test('weather: research / instrument / regulatory queries are NOT rewritten', () => {
  for (const query of [
    '空气质量 标准', '温度传感器 原理', '紫外线 灯', '紫外线 杀菌',
    '台风 路径', '气温 曲线', '天气预报 谁发明的', '雾霾 成因', '降雨 原理',
  ]) {
    assert.equal(normalizeWeatherQuery(query), undefined, query)
  }
})

test('weather: non-weather topics including weather-adjacent words are untouched', () => {
  for (const query of [
    '决策树 算法', 'Node.js sqlite DatabaseSync example', 'python asyncio timeout',
    'machine learning tutorial', 'Rust async trait 2025',
  ]) {
    assert.equal(normalizeWeatherQuery(query), undefined, query)
  }
})

// ---------------------------------------------------------------------------
// Deictic / year handling
// ---------------------------------------------------------------------------

test('deictic: time terms are stripped only with a substantive topic', () => {
  assert.equal(stripTimeTerms('昨天 科技 头条'), '科技 头条')
  assert.equal(stripTimeTerms('最近 量子计算 突破'), '量子计算 突破')
  assert.equal(stripTimeTerms('最新 消息 新规 施行'), '消息 新规 施行')
  assert.equal(stripTimeTerms('科技 头条'), undefined)
  assert.equal(stripTimeTerms('latest React release'), undefined)
})

test('deictic: stopword-only and fused-name queries are never rewritten', () => {
  assert.equal(stripTimeTerms('今天 新闻'), undefined, '新闻 alone is not a topic')
  assert.equal(stripTimeTerms('今天 消息'), undefined)
  assert.equal(stripTimeTerms('天气之子'), undefined, 'single fused token has no removable term')
  assert.equal(stripTimeTerms('最新'), undefined, 'all-time query has no topic')
})

test('deictic: standalone calendar years are recency markers, not topics', () => {
  assert.equal(stripTimeTerms('2026 最新 AI 模型'), 'AI 模型')
  assert.equal(stripTimeTerms('2025 科技 趋势'), '科技 趋势')
  assert.equal(stripTimeTerms('GPT-5 发布 2026'), 'GPT-5 发布')
  assert.equal(hasRecencyIntent('2026 最新 AI 模型'), true)
  assert.equal(hasRecencyIntent('昨天 科技 头条'), true)
  assert.equal(hasRecencyIntent('决策树 算法'), false)
  // Versions and dates are not standalone-year tokens.
  assert.equal(stripTimeTerms('v2.6 发布 说明'), undefined)
})

// ---------------------------------------------------------------------------
// Search operators
// ---------------------------------------------------------------------------

test('operators: site:, filetype:, quoted phrases and -term stay whole', () => {
  assert.deepEqual(extractSearchOperators('site:example.com foo').sites, ['site:example.com'])
  assert.deepEqual(extractSearchOperators('filetype:pdf 决策树 教程').filetypes, ['filetype:pdf'])
  assert.deepEqual(extractSearchOperators('"hello world" test').phrases, ['"hello world"'])
  assert.deepEqual(extractSearchOperators('-term foo').excluded, ['-term'])
})

test('operators: queryTokens keeps operator tokens, not split fragments', () => {
  const site = queryTokens('site:example.com foo')
  assert.ok(site.includes('site:example.com'))
  assert.ok(!site.includes('site'))
  const filetype = queryTokens('filetype:pdf 决策树 教程')
  assert.ok(filetype.includes('filetype:pdf'))
  assert.ok(filetype.includes('决策树'))
  const phrase = queryTokens('"hello world" test')
  assert.ok(phrase.includes('hello world'))
  assert.ok(!phrase.includes('hello'))
  assert.ok(queryTokens('-term foo').includes('-term'))
  // Operators do not degrade technical identifiers.
  assert.ok(queryTokens('C++ 入门').includes('c++'))
  assert.ok(queryTokens('node.js 教程').includes('node.js'))
  assert.ok(queryTokens('Node.js sqlite DatabaseSync example').includes('sqlite'))
  assert.ok(queryTokens('Node.js sqlite DatabaseSync example').includes('databasesync'))
})

test('operators: splitQueryTerms preserves operators so site queries are not lookups', () => {
  assert.deepEqual(splitQueryTerms('site:example.com foo'), ['site:example.com', 'foo'])
  assert.deepEqual(splitQueryTerms('filetype:pdf 决策树 教程'), ['filetype:pdf', '决策树', '教程'])
  assert.deepEqual(splitQueryTerms('"hello world" test'), ['hello world', 'test'])
  assert.equal(isSingleTermRebuild('site:example.com 决策树 教程'), false)
  assert.equal(isSingleTermRebuild('site:example.com'), true)
  assert.equal(isWordLookupQuery('site:example.com 决策树'), false)
  assert.equal(isNoiseSource({ url: 'https://example.com/x', title: 'site:example.com 决策树' }), false)
})

test('operators: keepRelevant and relevanceScore match operator payloads', () => {
  const source = { url: 'https://nodejs.org/api', title: 'node.js API docs', snippet: 'nodejs.org reference' }
  const kept = keepRelevant([source, { url: 'https://x', title: 'unrelated', snippet: '' }], ['site:nodejs.org'])
  assert.equal(kept.length, 1)
  assert.equal(kept[0].url, source.url)
  assert.ok(relevanceScore([source], queryTokens('site:nodejs.org api docs')) > 0)
})

// ---------------------------------------------------------------------------
// Word-lookup intent
// ---------------------------------------------------------------------------

test('word lookup: definition cues with a topic are recognised', () => {
  for (const query of ['apple 意思', '决策树 是什么', 'LLM 全称', 'async 是什么意思', '量子力学 定义']) {
    assert.equal(isWordLookupQuery(query), true, query)
  }
})

test('word lookup: normal queries and compound words are not dictionary queries', () => {
  for (const query of [
    '意思表示 民法典', 'LLM 应用', '今天天气怎么样', '决策树 算法 原理',
    '苹果 发布 新机', 'site:example.com 决策树',
  ]) {
    assert.equal(isWordLookupQuery(query), false, query)
  }
})

test('word lookup: result titles and dictionary hosts remain precise', () => {
  assert.equal(isWordLookup({ url: 'https://www.zdic.net/hans/新', title: '新（汉语汉字）' }), true)
  assert.equal(isWordLookup({ url: 'https://example.com', title: '决策树（机器学习术语）' }), false)
  assert.equal(isWordLookup({ url: 'https://baike.baidu.com/item/Go/1', title: 'Go（编程语言）' }), false)
})

// ---------------------------------------------------------------------------
// Noise filters and deictic title detection
// ---------------------------------------------------------------------------

test('noise filters: dictionary and calendar hosts flagged, content hosts not', () => {
  assert.equal(isNoiseSource({ url: 'https://zdic.net/x', title: 't' }), true)
  assert.equal(isNoiseSource({ url: 'https://wannianli.tianqi.com/x', title: 't' }), true)
  assert.equal(isNoiseSource({ url: 'https://example.com', title: 't' }), false)
  assert.equal(noiseCount([
    { url: 'https://zdic.net', title: 'a' }, { url: 'https://example.com', title: 'b' },
  ]), 1)
  assert.equal(distinctHostCount([
    { url: 'https://a.example/1' }, { url: 'https://a.example/2' }, { url: 'https://b.example/3' },
  ]), 2)
})

test('deictic titles: time-word-as-subject flagged, time in prose not', () => {
  assert.equal(titleIsTimeWord({ url: 'x', title: '昨天（汉语时间名词）' }, ['昨天']), true)
  assert.equal(titleIsTimeWord({ url: 'x', title: '梁静茹-昨天-高清MV' }, ['昨天']), true)
  assert.equal(titleIsTimeWord({ url: 'x', title: 'AI日报：今日AI新闻' }, ['今日']), false)
  assert.equal(onTopicCount([{ url: 'x', title: '科技头条', snippet: '' }], ['科技']), 1)
})

test('hasLatin: mixed CN/Latin detection', () => {
  assert.equal(hasLatin('Node.js 教程'), true)
  assert.equal(hasLatin('LLM 全称'), true)
  assert.equal(hasLatin('决策树 算法'), false)
})

test('year-bearing queries drop rows that match only the year', () => {
  const rows = [
    { url: 'https://benchleader.com', title: 'AI 大模型排名（2026年12月）：最新模型排行榜', snippet: '' },
    { url: 'https://zhihu.com/p/1', title: '国内外知名大模型及应用——模型/应用维度', snippet: '模型在视觉感知方面表现卓越' },
    { url: 'https://cac.gov.cn/1', title: '中央经济工作会议在北京举行', snippet: '总结2026年经济工作，部署2027年' },
    { url: 'https://baike.baidu.com/wc', title: '2026年国际足联世界杯_百度百科', snippet: '2026年美加墨世界杯' },
    { url: 'https://gov.cn/holiday', title: '国务院办公厅关于2026年部分节假日安排的通知', snippet: '2026年元旦、春节' },
  ]
  const kept = filterYearOnlyResults(rows, '2026 最新 AI 模型')
  assert.deepEqual(kept.map(r => r.url), ['https://benchleader.com', 'https://zhihu.com/p/1'])
})

test('year filter leaves non-year queries and genuine year-topic queries alone', () => {
  const rows = [{ url: 'a', title: '决策树', snippet: '' }, { url: 'b', title: '算法', snippet: '' }, { url: 'c', title: 'x', snippet: '' }]
  assert.equal(filterYearOnlyResults(rows, '决策树 算法'), rows)
  const holiday = [
    { url: 'a', title: '2026年部分节假日安排', snippet: '元旦 春节' },
    { url: 'b', title: '2026年放假安排来了', snippet: '元旦 春节 国庆' },
    { url: 'c', title: '2026年日历', snippet: '' },
  ]
  // The year-only calendar row is dropped; the two rows matching the topic stay, so
  // the filter is allowed to apply (>= 2 survivors).
  assert.deepEqual(filterYearOnlyResults(holiday, '2026年放假安排').map(r => r.url), ['a', 'b'])
  // When fewer than two rows would survive, the original list comes back instead of
  // emptying a legitimate year-topic query.
  const yearOnly = [
    { url: 'a', title: '2026年日历', snippet: '' },
    { url: 'b', title: '2026年历', snippet: '' },
    { url: 'c', title: '2026 年', snippet: '' },
  ]
  assert.equal(filterYearOnlyResults(yearOnly, '2026年放假安排').length, 3)
})
