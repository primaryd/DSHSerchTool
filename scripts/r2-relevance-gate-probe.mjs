/**
 * R2 relevance-gate probe: measures how the new on-topic gate
 * (`onTopicSource` / `wholeRuns`) and the deictic rewrite (`stripTimeTerms`)
 * classify a hand-labelled set of representative Chinese/English queries against
 * sample candidate results.
 *
 * Each case is a query plus a set of candidate rows with a ground-truth label:
 *   true  = genuinely on-topic (the gate SHOULD keep it)
 *   false = off-topic / word-lookup / off-query (the gate SHOULD drop it)
 *
 * For each case the probe reports:
 *   keepCorrect  — candidates the gate keeps and that are on-topic
 *   dropCorrect  — candidates the gate drops and that are off-topic
 *   keepWrong    — false negatives (on-topic but dropped = recall loss)
 *   dropWrong    — false positives (off-topic but kept = quality leak)
 *
 * It runs the SAME logic against baseline and current so the recall/quality trade-off
 * is comparable. Run:
 *   node scripts/r2-relevance-gate-probe.mjs [path-to-index.js]   (default ../index.js)
 */
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const MODULE = process.argv[2] || '../index.js'
const moduleUrl = pathToFileURL(MODULE.startsWith('/') ? MODULE : resolve(process.cwd(), MODULE)).href
const mod = await import(moduleUrl)

// Candidate sets, one per query. The `label` field is the ground truth for the gate.
//   label=true  → the result genuinely addresses the query
//   label=false → off-topic (word lookup, wrong entity, wrong intent)
const CASES = [
  {
    query: '决策树 算法 原理',
    candidates: [
      { url: 'https://blog.csdn.net/a1', title: '决策树算法原理详解 从入门到实战', snippet: '决策树 算法 原理 与实现', label: true },
      { url: 'https://www.jianshu.com/p/tree', title: '决策树算法原理', snippet: '一文讲清决策树的算法原理与构造过程', label: true },
      { url: 'https://baike.baidu.com/item/决策树', title: '决策树', snippet: '决策树 算法 原理 百度百科', label: true },
      { url: 'https://random.example.com/p', title: '随机森林 算法', snippet: '随机森林 集成学习', label: false },
      { url: 'https://weather.example.com/today', title: '天气预报', snippet: '今天天气', label: false },
    ],
  },
  {
    query: '如何用 Python 实现决策树',
    candidates: [
      { url: 'https://www.tup.tsinghua.edu.cn/x', title: '决策树 Python 实现教程', snippet: '用 Python 实现决策树', label: true },
      { url: 'https://www.runoob.com/ml/tree', title: '机器学习决策树 Python', snippet: '如何用 Python 实现决策树', label: true },
      { url: 'https://www.hanyuguoxue.com/xx', title: '如何（rú hé）- 如何的意思与解释', snippet: '汉语国学', label: false },
      { url: 'https://baike.baidu.com/item/如何', title: '如何（2012年张悬演唱歌曲）_百度百科', snippet: '歌曲', label: false },
      { url: 'https://www.zhihu.com/q/how', title: '张悬《如何》歌词解析？', snippet: '歌词', label: false },
    ],
  },
  {
    query: '2026 最新 AI 模型',
    candidates: [
      { url: 'https://www.benchleader.com/x', title: 'AI 大模型排名（2026年12月）：最新模型排行榜', snippet: '2026 AI 模型', label: true },
      { url: 'https://artificialanalysis.ai/', title: 'AI Model Leaderboard', snippet: 'Latest AI models 2026', label: true },
      { url: 'https://www.youdao.com/w/2026', title: '2026 - 有道词典', snippet: '2026 的英文翻译', label: false },
    ],
  },
  {
    query: '空气质量 标准',
    candidates: [
      { url: 'https://www.cnemc.cn/aq', title: '环境空气质量标准 GB 3095-2012', snippet: '空气质量 标准 国家环保部', label: true },
      { url: 'https://www.iqair.cn/', title: '实时空气质量地图', snippet: 'AQI 空气质量', label: true },
      { url: 'https://www.aqistudy.cn/', title: 'PM2.5实时查询｜空气质量指数AQI历史数据', snippet: '空气质量 指数', label: true },
    ],
  },
  {
    query: 'Node.js sqlite DatabaseSync',
    candidates: [
      { url: 'https://nodejs.org/api/sqlite.html', title: 'Node.js sqlite DatabaseSync API', snippet: 'DatabaseSync class and sqlite database support in Node.js', label: true },
      { url: 'https://dev.to/x/node-sqlite', title: 'Using sqlite with Node.js', snippet: 'DatabaseSync makes sqlite easy in Node.js', label: true },
      { url: 'https://baike.baidu.com/item/node', title: 'Node.js', snippet: 'Node.js 百度百科', label: false },
    ],
  },
  {
    query: 'site:zhihu.com 决策树',
    candidates: [
      { url: 'https://zhuanlan.zhihu.com/p/a', title: '决策树算法详解', snippet: '决策树 原理 知乎', label: true },
      { url: 'https://www.zhihu.com/question/c', title: '如何理解决策树？', snippet: '决策树 算法 知乎问答', label: true },
      // Off-topic for the gate: a CSDN page, but `site:zhihu.com 决策树` asks for
      // zhihu-hosted pages and this row is hosted on csdn.net. It still says
      // 决策树, so it passes the topic gate — a host-constraint miss that only
      // `filterOffTopicResults`'s `isWordLookup`/URL check catches (see r3 report).
      // Label kept `false` for the gate probe (it IS off-topic for this query's
      // host constraint) but noted as a known residual: gate precision here is a
      // floor, not a bug in `onTopicSource`.
      { url: 'https://www.csdn.net/x', title: '决策树算法', snippet: '决策树', label: false },
    ],
  },
  {
    query: 'machine learning tutorial',
    candidates: [
      { url: 'https://www.coursera.org/learn/ml', title: 'Machine Learning Tutorial', snippet: 'machine learning tutorial course', label: true },
      { url: 'https://scikit-learn.org/stable/tutorial', title: 'Machine Learning Tutorial', snippet: 'machine learning tutorial with scikit-learn', label: true },
      { url: 'https://weather.example.com/ml', title: 'Weather Today', snippet: 'weather forecast', label: false },
    ],
  },
  {
    query: '昨天 科技 头条',
    candidates: [
      { url: 'https://news.example.com/tech', title: '科技头条：今日要闻', snippet: '科技 头条 新闻', label: true },
      { url: 'https://news.example.com/ai', title: 'AI 行业最新动态', snippet: '科技新闻 头条', label: true },
      { url: 'https://www.youdao.com/w/昨天', title: '昨天 - 有道词典', snippet: '昨天的英文', label: false },
      { url: 'https://music.163.com/song/昨天', title: '昨天 - 网易云音乐', snippet: '歌曲', label: false },
    ],
  },
  {
    query: '最近 量子计算 突破',
    candidates: [
      { url: 'https://www.qbitai.com/x', title: '量子计算突破：新型纠错码', snippet: '量子计算 突破', label: true },
      { url: 'https://www.nature.com/x', title: 'Quantum computing breakthrough', snippet: '量子计算 突破 quantum computing', label: true },
      { url: 'https://www.youdao.com/w/最近', title: '最近 - 爱词霸词典', snippet: '最近的意思', label: false },
    ],
  },
  {
    query: 'React hooks useState',
    candidates: [
      { url: 'https://react.dev/reference/react/useState', title: 'useState – React', snippet: 'React hook for state management', label: true },
      { url: 'https://blog.example.com/hooks', title: 'React Hooks 入门：useState 用法', snippet: 'React hooks useState 教程', label: true },
      { url: 'https://www.baidu.com/item/react', title: 'React 框架', snippet: 'React 百度百科', label: false },
    ],
  },
  {
    query: 'vector database benchmark',
    candidates: [
      { url: 'https://ann-benchmarks.com/', title: 'ANN Benchmarks', snippet: 'vector database benchmark', label: true },
      { url: 'https://milvus.io/docs/bench', title: 'Milvus Vector Database Benchmark', snippet: 'vector database benchmark results', label: true },
      { url: 'https://example.com/vector-math', title: 'Vector Math Primer', snippet: 'linear algebra', label: false },
    ],
  },
  {
    query: '天气预报 北京',
    candidates: [
      { url: 'https://weather.example.com/beijing', title: '北京天气预报', snippet: '北京 天气 温度', label: true },
      { url: 'https://www.iqair.cn/beijing', title: '北京空气质量', snippet: '北京 天气 空气', label: true },
      { url: 'https://movie.example.com/forecast', title: '电影《天气预报》', snippet: '电影剧情', label: false },
    ],
  },
  {
    query: 'typescript async await',
    candidates: [
      { url: 'https://www.typescriptlang.org/docs/handbook/2/functions.html', title: 'TypeScript: Handbook - Async/await', snippet: 'typescript async await', label: true },
      { url: 'https://developer.mozilla.org/x', title: 'async function', snippet: 'typescript async await examples', label: true },
      { url: 'https://www.baidu.com/item/typescript', title: 'TypeScript', snippet: 'TypeScript 百度百科', label: false },
    ],
  },
  {
    query: 'GLM-5 模型',
    candidates: [
      { url: 'https://zhipuai.cn/glm5', title: 'GLM-5 模型发布', snippet: 'GLM-5 智谱 模型', label: true },
      { url: 'https://github.com/THUDM/GLM-5', title: 'THUDM/GLM-5', snippet: 'GLM-5 model repository', label: true },
      { url: 'https://www.youdao.com/w/glm', title: 'GLM - 有道词典', snippet: 'GLM 的意思', label: false },
    ],
  },
  {
    query: '今日 AI 新闻',
    candidates: [
      { url: 'https://news.example.com/ai', title: 'AI 新闻：今日头条', snippet: 'AI 新闻 今日', label: true },
      { url: 'https://www.36kr.com/ai', title: '人工智能最新资讯', snippet: 'AI 新闻', label: true },
      { url: 'https://www.youdao.com/w/今日', title: '今日 - 有道词典', snippet: '今日 英文', label: false },
    ],
  },
  {
    query: 'random forest vs decision tree',
    candidates: [
      { url: 'https://www.ibm.com/random-forest', title: 'Random Forest vs Decision Tree', snippet: 'random forest vs decision tree', label: true },
      { url: 'https://scikit-learn.org/x', title: 'Decision Tree vs Random Forest', snippet: 'random forest decision tree', label: true },
      { url: 'https://weather.example.com/today', title: 'Weather Today', snippet: 'forecast', label: false },
    ],
  },
]

function tokenize(mod, q) {
  // `queryTokens` is the live wiring (what runSearch feeds to the gate);
  // fall back to `bm25Tokens` only for older modules that lack it.
  const f = mod.queryTokens || mod.bm25Tokens
  return typeof f === 'function' ? f(q) : []
}

// The gate scores topic evidence only from non-operator tokens (operators constrain
// where to search, not what the subject is). When the module exposes `topicTokens`,
// apply it so the probe measures the live gate exactly as runSearch does. For
// `site:` queries the live path (filterOffTopicResults) also checks the URL host
// via `sourceMatchesSiteConstraint`; the gate probe's `onTopicSource` call
// measures only the text gate. A `site:` row that passes the text gate but fails
// the host check is a known residual (documented in the r3 report), not a bug in
// `onTopicSource`.
const topicFilter = mod.topicTokens ?? ((tokens) => tokens)
const hostFilter = (c, host) => !host || typeof mod.sourceMatchesSiteConstraint !== 'function' || mod.sourceMatchesSiteConstraint(c, host)

let totalKeepCorrect = 0, totalDropCorrect = 0, totalKeepWrong = 0, totalDropWrong = 0
const perCase = []

for (const { query, candidates } of CASES) {
  const runs = typeof mod.wholeRuns === 'function' ? mod.wholeRuns(query) : []
  // The live gate (onTopicSource) applies `topicTokens` internally: operator tokens
  // constrain WHERE to search, not WHAT the subject is, so they never count as topic
  // evidence. Measuring them would inflate the baseline (the r2 report's site-zhihu FP
  // is exactly this). When the module exposes `topicTokens`, apply it so the probe
  // measures the gate as runSearch wires it; older modules fall back to raw tokens.
  const tokens = topicFilter(tokenize(mod, query))
  // The live filterOffTopicResults path also enforces the URL host when the query
  // carries a `site:` operator; apply that host check here too so a CSDN row under
  // `site:zhihu.com 决策树` is correctly counted as off-topic for the live path.
  const host = typeof mod.siteHost === 'function' ? mod.siteHost(query) : undefined
  const rows = candidates.map(c => {
    const keep = (typeof mod.onTopicSource === 'function' ? mod.onTopicSource(c, runs, tokens) : true)
      && hostFilter(c, host)
    const correct = keep === c.label
    return { ...c, keep, correct }
  })
  const keepCorrect = rows.filter(r => r.keep && r.label).length
  const dropCorrect = rows.filter(r => !r.keep && !r.label).length
  const keepWrong = rows.filter(r => r.keep && !r.label).length   // false positive (off-topic kept)
  const dropWrong = rows.filter(r => !r.keep && r.label).length    // false negative (on-topic dropped)
  totalKeepCorrect += keepCorrect
  totalDropCorrect += dropCorrect
  totalKeepWrong += keepWrong
  totalDropWrong += dropWrong
  perCase.push({ query, runs, tokens, keepCorrect, dropCorrect, keepWrong, dropWrong, rows: rows.map(r => ({ title: r.title, label: r.label, keep: r.keep, correct: r.correct })) })
}

const onTopic = CASES.reduce((s, c) => s + c.candidates.filter(x => x.label).length, 0)
const offTopic = CASES.reduce((s, c) => s + c.candidates.filter(x => !x.label).length, 0)
const recall = onTopic ? totalKeepCorrect / onTopic : 0
const precision = (totalKeepCorrect + totalKeepWrong) ? totalKeepCorrect / (totalKeepCorrect + totalKeepWrong) : 0
const summary = {
  modulePath: MODULE,
  cases: CASES.length,
  onTopicCandidates: onTopic,
  offTopicCandidates: offTopic,
  keepCorrect: totalKeepCorrect,
  dropCorrect: totalDropCorrect,
  falsePositives_offTopicKept: totalKeepWrong,
  falseNegatives_onTopicDropped: totalDropWrong,
  recall_onTopic: Number(recall.toFixed(4)),
  precision_onKept: Number(precision.toFixed(4)),
}
console.log(JSON.stringify({ summary, perCase }, null, 2))
