import './setup-cache.mjs'
/**
 * Question/request frames such as 如何 / 怎么 / 什么 describe the user's intent,
 * not the subject. Keeping them as topic evidence let pages that merely repeat
 * "如何在……" pass the relevance gate (for example a Docker query returning a
 * Sohu article about earning a million yuan).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  filterOffTopicResults, queryTokens, topicTokens, wholeRuns, onTopicSource,
} from '../index.js'

const row = (url, title, snippet = '') => ({ url, title, snippet })

test('Chinese question frames are not topic tokens or whole runs', () => {
  const query = '如何在Linux上安装Docker'
  const tokens = queryTokens(query)
  assert.equal(tokens.includes('如何在'), false)
  assert.ok(tokens.includes('linux'))
  assert.ok(tokens.includes('docker'))
  assert.ok(tokens.includes('上安装'))
  assert.deepEqual(wholeRuns(query), ['上安装'])
})

test('a result matching only a question frame is off-topic', () => {
  const query = '如何在Linux上安装Docker'
  const runs = wholeRuns(query)
  const tokens = topicTokens(queryTokens(query))
  const sohu = row(
    'https://www.sohu.com/a/1',
    '普通人如何一年内赚到 100 万？',
    '普通人如何在一年内赚够一百万',
  )
  assert.equal(onTopicSource(sohu, runs, tokens), false)
})

test('filterOffTopicResults removes the Sohu row from a Docker query', () => {
  const query = '如何在Linux上安装Docker'
  const good = [
    row('https://cloud.tencent.com/1', '如何在 Linux 上安装 Docker', 'Linux Docker 安装步骤'),
    row('https://www.bilibili.com/1', 'Linux Docker 安装教程', 'Docker 安装'),
    row('https://www.cnblogs.com/1', 'Ubuntu 上安装 Docker 步骤', 'Linux Docker'),
  ]
  const sohu = row(
    'https://www.sohu.com/a/1',
    '普通人如何一年内赚到 100 万？',
    '普通人如何在一年内赚够一百万',
  )
  const kept = filterOffTopicResults([...good, sohu], query)
  assert.deepEqual(kept.map(s => s.url), good.map(s => s.url))
})

test('question words inside a brand or a long subject keep the subject', () => {
  const brand = queryTokens('什么值得买 双十一 攻略')
  assert.equal(brand.includes('什么值得买'), false)
  assert.ok(brand.includes('值得买'))
  assert.ok(brand.includes('双十一'))

  const rail = queryTokens('为什么高铁没有安全带')
  assert.ok(rail.includes('高铁'))
  assert.ok(rail.includes('安全'))
  assert.equal(rail.includes('为什么'), false)
  assert.deepEqual(wholeRuns('为什么高铁没有安全带'), ['高铁没有安全带'])
})
