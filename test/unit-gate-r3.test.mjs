import './setup-cache.mjs'
/**
 * R3 relevance-gate tests: operator tokens never count as topic evidence, the
 * `site:` host constraint is enforced by `filterOffTopicResults`, and a run that
 * appears only inside a work title (`电影《天气预报》`) does not make a page on-topic.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  filterOffTopicResults, onTopicSource, wholeRuns, queryTokens, OFF_TOPIC_FALLBACK_ROWS,
  topicTokens, isOperatorToken, siteHost, sourceMatchesSiteConstraint, isWordLookup,
} from '../index.js'

const row = (url, title, snippet = '') => ({ url, title, snippet })

test('topicTokens drops site:/filetype: operators but keeps their payload as text-only', () => {
  const tokens = queryTokens('site:zhihu.com filetype:pdf 决策树 算法')
  const topic = topicTokens(tokens)
  assert.ok(tokens.some(isOperatorToken), 'raw tokens include the operator')
  assert.ok(topic.every(t => !isOperatorToken(t)), 'topic tokens exclude operator tokens')
  assert.ok(topic.some(t => t.includes('决策树')))
  assert.equal(isOperatorToken('决策树'), false)
})

test('site: constraint is enforced against the result host', () => {
  assert.equal(siteHost('site:zhihu.com 决策树'), 'zhihu.com')
  assert.equal(siteHost('决策树 算法'), undefined)
  const zhihu = row('https://zhuanlan.zhihu.com/p/1', '决策树算法', '决策树 算法 原理')
  const csdn = row('https://blog.csdn.net/a1', '决策树算法', '决策树 算法 原理')
  assert.equal(sourceMatchesSiteConstraint(zhihu, 'zhihu.com'), true)
  assert.equal(sourceMatchesSiteConstraint(csdn, 'zhihu.com'), false)
  assert.equal(sourceMatchesSiteConstraint(zhihu, undefined), true)
})

test('a run found only inside a work title does not count as topic evidence', () => {
  const runs = wholeRuns('天气预报')
  assert.ok(runs.length > 0)
  assert.equal(onTopicSource(row('https://movie.example/1', '电影《天气预报》', '一部关于气象台的电影'), runs, ['天气预报']), false)
  assert.equal(onTopicSource(row('https://weather.example/1', '北京天气预报', '今天天气'), runs, ['天气预报']), true)
})

test('filterOffTopicResults drops word-lookup/song rows when >=2 good rows remain', () => {
  const query = '决策树 算法'
  const good = [
    row('https://www.runoob.com/1', '决策树算法详解', '决策树 算法 原理'),
    row('https://zhuanlan.zhihu.com/p/1', '决策树算法原理', '决策树 算法 原理'),
    row('https://cloud.tencent.com/1', '决策树算法', '决策树 算法'),
  ]
  const bad = [
    row('https://baike.baidu.com/item/如何', '如何（2012年张悬演唱歌曲）_百度百科', '歌曲'),
    row('https://www.hanyuguoxue.com/1', '如何（rú hé）- 意思', '如何的意思'),
    row('https://www.zhihu.com/question/1', '张悬《如何》歌词解析？', '歌词'),
  ]
  const kept = filterOffTopicResults([...bad, ...good], query)
  assert.deepEqual(kept.map(s => s.url), good.map(s => s.url))
})

test('filterOffTopicResults keeps only a three-row sample when the whole answer is off-topic', () => {
  const query = '如何用 Python 实现决策树'
  const rows = [
    row('https://baike.baidu.com/item/如何', '如何（2012年张悬演唱歌曲）_百度百科'),
    row('https://www.hanyuguoxue.com/1', '如何（rú hé）- 意思'),
    row('https://www.zhihu.com/question/1', '张悬《如何》歌词解析？'),
    row('https://www.bilibili.com/1', 'bilibili'),
  ]
  // Every row is dropped by the gate. R7 stopped restoring the whole list: returning all
  // off-topic rows presents a wrong answer as a confident one. Keep the engine's head so
  // the caller sees what the engine actually returned, and let `runSearch` add the
  // low-confidence notice. (R3 behaviour: the original list was restored unchanged.)
  const kept = filterOffTopicResults(rows, query)
  assert.equal(kept.length, OFF_TOPIC_FALLBACK_ROWS)
  assert.deepEqual(kept.map(s => s.url), rows.slice(0, OFF_TOPIC_FALLBACK_ROWS).map(s => s.url))
})

test('filterOffTopicResults enforces site: host even when text is on-topic', () => {
  const query = 'site:zhihu.com 决策树'
  const zhihu = [
    row('https://zhuanlan.zhihu.com/p/1', '决策树算法详解', '决策树 算法'),
    row('https://www.zhihu.com/question/1', '如何理解决策树？', '决策树 算法'),
  ]
  const csdn = [row('https://blog.csdn.net/a1', '决策树算法', '决策树')]
  const kept = filterOffTopicResults([...zhihu, ...csdn], query)
  assert.deepEqual(kept.map(s => s.url), zhihu.map(s => s.url))
})

test('isWordLookup: baike song/word entries are lookups, encyclopedia topics are not', () => {
  assert.equal(isWordLookup(row('https://baike.baidu.com/item/如何', '如何（2012年张悬演唱歌曲）_百度百科')), true)
  assert.equal(isWordLookup(row('https://baike.baidu.com/item/如何', '如何（汉语词语）_百度百科')), true)
  assert.equal(isWordLookup(row('https://baike.baidu.com/item/Go', 'Go（编程语言）_百度百科')), false)
  assert.equal(isWordLookup(row('https://baike.baidu.com/item/决策树', '决策树（机器学习术语）_百度百科')), false)
  assert.equal(isWordLookup(row('https://www.hanyuguoxue.com/1', '如何（rú hé）- 意思')), true)
  assert.equal(isWordLookup(row('https://www.zhihu.com/question/1', '张悬《如何》歌词解析？')), false)
})
