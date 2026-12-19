import './setup-cache.mjs'
/**
 * Unit tests for the R3 English-engine scope: Bing index selection with an explicit
 * override, cache-key isolation between the two Bing indexes, English word-lookup
 * detection, and the degraded-answer signal. All offline — no network, no browser.
 *
 * The live measurements that motivated these are in docs/r3-engine.md; these tests pin
 * the decision logic so a later ranking/query change cannot silently break it.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  bingEnsearch, bingSearchUrl, isChineseQuery,
  isEnglishWordLookup, englishContentWords, englishAnswerIsDegraded,
} from '../index.js'

/* ------------------------------------------------------------------ *
 * Index selection and its explicit override
 * ------------------------------------------------------------------ */

test('bingEnsearch keeps its language rule when no override is given', () => {
  assert.equal(bingEnsearch('决策树 算法'), '0')
  assert.equal(bingEnsearch('machine learning tutorial'), '0') // ≤ 3 words
  assert.equal(bingEnsearch('node.js sqlite DatabaseSync example'), '1') // 4+ words
  // A mixed query stays on the Chinese index even with a Latin majority of words.
  assert.equal(bingEnsearch('决策树 python sklearn'), '0')
})

test('bingEnsearch honours an explicit index override for both values', () => {
  assert.equal(bingEnsearch('machine learning tutorial', '1'), '1')
  assert.equal(bingEnsearch('node.js sqlite DatabaseSync example', '0'), '0')
  assert.equal(bingEnsearch('决策树 算法', '1'), '1')
})

test('bingEnsearch ignores an invalid override and falls back to the rule', () => {
  for (const bogus of [undefined, null, '', '2', 'x', true, false]) {
    assert.equal(bingEnsearch('node.js sqlite DatabaseSync example', bogus), '1')
    assert.equal(bingEnsearch('决策树 算法', bogus), '0')
  }
})

test('bingSearchUrl carries the index override into the URL', () => {
  const url = bingSearchUrl('node.js sqlite DatabaseSync example', 1, '0')
  assert.match(url, /ensearch=0/)
  const url2 = bingSearchUrl('machine learning tutorial', 1, '1')
  assert.match(url2, /ensearch=1/)
  // Paging still works with an override.
  assert.match(bingSearchUrl('machine learning tutorial', 2, '1'), /first=11/)
  // Without an override the URL matches the rule-based selection.
  assert.match(bingSearchUrl('node.js sqlite DatabaseSync example'), /ensearch=1/)
  assert.match(bingSearchUrl('machine learning tutorial'), /ensearch=0/)
})

/* ------------------------------------------------------------------ *
 * English content words
 * ------------------------------------------------------------------ */

test('englishContentWords drops stopwords and keeps identifiers whole', () => {
  assert.deepEqual(englishContentWords('how to implement decision tree in python'),
    ['implement', 'decision', 'tree', 'python'])
  // A dotted/hyphenated identifier is one word, not three.
  assert.deepEqual(englishContentWords('node.js sqlite DatabaseSync'), ['node.js', 'sqlite', 'databasesync'])
  assert.deepEqual(englishContentWords('rust borrow checker explained'), ['rust', 'borrow', 'checker', 'explained'])
})

test('englishContentWords masks search operators and de-duplicates', () => {
  assert.deepEqual(englishContentWords('site:github.com react hooks'), ['react', 'hooks'])
  assert.deepEqual(englishContentWords('react react hooks'), ['react', 'hooks'])
  // One-letter words and stopwords alone yield nothing.
  assert.deepEqual(englishContentWords('a of the'), [])
  assert.deepEqual(englishContentWords(''), [])
})

/* ------------------------------------------------------------------ *
 * English word-lookup detection
 * ------------------------------------------------------------------ */

test('isEnglishWordLookup flags dictionary hosts and definition titles', () => {
  assert.equal(isEnglishWordLookup({ title: 'MACHINE Definition & Meaning', url: 'https://www.merriam-webster.com/dictionary/machine' }), true)
  assert.equal(isEnglishWordLookup({ title: 'machine - Cambridge Dictionary', url: 'https://dictionary.cambridge.org/dictionary/english/machine' }), true)
  assert.equal(isEnglishWordLookup({ title: 'machine（英文单词）_百度百科', url: 'https://baike.baidu.com/item/machine' }), true)
  assert.equal(isEnglishWordLookup({ title: 'implement 翻译', url: 'https://www.iciba.com/word?w=implement' }), true)
})

test('isEnglishWordLookup leaves documentation and tutorials alone', () => {
  assert.equal(isEnglishWordLookup({ title: 'async function - JavaScript | MDN', url: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Statements/async_function' }), false)
  assert.equal(isEnglishWordLookup({ title: 'Machine Learning Tutorial - GeeksforGeeks', url: 'https://www.geeksforgeeks.org/machine-learning/' }), false)
  assert.equal(isEnglishWordLookup({ title: 'Built-in React Hooks – React', url: 'https://react.dev/reference/react' }), false)
  // A dictionary host is still a word lookup even with a plain title.
  assert.equal(isEnglishWordLookup({ title: 'machine', url: 'https://www.vocabulary.com/dictionary/machine' }), true)
  // An unciteable URL must not throw.
  assert.equal(isEnglishWordLookup({ title: 'plain article', url: 'not a url' }), false)
})

/* ------------------------------------------------------------------ *
 * Degraded-answer detection
 * ------------------------------------------------------------------ */

const row = (title, url, snippet = '') => ({ title, url, snippet })

test('englishAnswerIsDegraded flags a specificity collapse', () => {
  // Measured live: the Chinese index answers this with generic python.org rows that
  // never mention dnspython. Only 1 of 4 content words appears.
  const rows = [
    row('Download Python | Python.org', 'https://www.python.org/downloads/'),
    row('Python Tutorial - W3Schools', 'https://www.w3schools.com/python/'),
    row('Python 基础教程 | 菜鸟教程', 'https://www.runoob.com/python3/python3-tutorial.html'),
  ]
  assert.equal(englishAnswerIsDegraded('python dns resolver dnspython', rows), 'specificity-collapse')
})

test('englishAnswerIsDegraded flags word-definition noise', () => {
  const rows = [
    row('implement - Cambridge Dictionary', 'https://dictionary.cambridge.org/dictionary/english/implement'),
    row('implement 翻译', 'https://www.iciba.com/word?w=implement'),
    row('implement_百度百科（英文单词）', 'https://baike.baidu.com/item/implement'),
  ]
  assert.equal(englishAnswerIsDegraded('how to implement decision tree in python', rows), 'word-lookup')
})

test('englishAnswerIsDegraded accepts a genuinely on-topic answer', () => {
  const rows = [
    row('Machine Learning (ML) Tutorial - Online Tutorials Library', 'https://www.tutorialspoint.com/machine_learning/index.htm'),
    row('Machine Learning Tutorial - GeeksforGeeks', 'https://www.geeksforgeeks.org/machine-learning/'),
    row('Machine Learning with Python Tutorial - GeeksforGeeks', 'https://www.geeksforgeeks.org/machine-learning-with-python/'),
  ]
  assert.equal(englishAnswerIsDegraded('machine learning tutorial', rows), undefined)
  const react = [
    row('React Hooks Tutorial - GeeksforGeeks', 'https://www.geeksforgeeks.org/reactjs-hooks/'),
    row('Built-in React Hooks – React', 'https://react.dev/reference/react'),
  ]
  assert.equal(englishAnswerIsDegraded('react hooks tutorial', react), undefined)
})

test('englishAnswerIsDegraded needs three content words to judge specificity', () => {
  // A two-word query cannot tell "answered by one of two" from a focused answer, so it
  // is only judged on word-lookup noise. No dictionary rows here → not degraded.
  const rows = [
    row('Python.org download page', 'https://www.python.org/downloads/'),
    row('Getting started', 'https://example.com/start'),
  ]
  assert.equal(englishAnswerIsDegraded('python resolver', rows), undefined)
})

test('englishAnswerIsDegraded ignores Chinese queries and empty answers', () => {
  const rows = [row('决策（管理学术语）_百度百科', 'https://baike.baidu.com/item/决策')]
  assert.equal(isChineseQuery('决策树 算法'), true)
  assert.equal(englishAnswerIsDegraded('决策树 算法', rows), undefined)
  assert.equal(englishAnswerIsDegraded('machine learning tutorial', []), undefined)
  assert.equal(englishAnswerIsDegraded('machine learning tutorial', undefined), undefined)
})

test('englishAnswerIsDegraded ignores case differences when matching terms', () => {
  // Identifiers are lowercased before matching, so correctly-cased titles still count.
  const rows = [
    row('DatabaseSync - Node.js Documentation', 'https://nodejs.org/api/sqlite.html'),
    row('Node.js SQLite API', 'https://nodejs.org/api/'),
    row('Using node:sqlite in Node.js 22', 'https://blog.example.com/node-sqlite'),
  ]
  assert.equal(englishAnswerIsDegraded('node.js sqlite DatabaseSync', rows), undefined)
})
