/**
 * Deterministic ranking fixture for the r2 rank-fusion evaluation.
 *
 * Each query has a list of candidates as an engine might return them (with `engine`
 * and `rank` for provenance), and graded relevance labels:
 *   3 = directly answers the query, 2 = useful, 1 = marginally related, 0 = off topic.
 * `group` marks logical duplicates across engines or spellings; `lowValue` marks
 * aggregator/dictionary hosts that should be demoted but not removed outright;
 * `fresh` marks an explicit future-dated page for recency tests.
 *
 * These are hand-labelled, fixed inputs — no network access, no randomness. Both
 * the baseline and the branch are evaluated against the exact same fixture.
 */
export const fixture = [
  {
    id: 'tree-algo',
    query: '决策树 算法 原理',
    candidates: [
      { url: 'https://blog.csdn.net/a1', title: '决策树算法原理详解 从入门到实战', snippet: '决策树 算法 原理 与实现', engine: 'bing', rank: 1, label: 2, group: 'csdn-guide', lowValue: true },
      { url: 'https://blog.csdn.net/a1?utm_source=x', title: '决策树算法原理详解 从入门到实战 - CSDN博客', snippet: '决策树 算法 原理 与实现', engine: 'so', rank: 1, label: 2, group: 'csdn-guide', lowValue: true },
      { url: 'https://www.jianshu.com/p/tree', title: '决策树算法原理', snippet: '一文讲清决策树的算法原理与构造过程', engine: 'bing', rank: 2, label: 3, group: 'jianshu-tree' },
      { url: 'https://zhuanlan.zhihu.com/p/tree2', title: '决策树算法原理与实现', snippet: '决策树 算法 原理 示例代码', engine: 'bing', rank: 3, label: 3, group: 'zhihu-tree' },
      { url: 'https://baike.baidu.com/item/决策树', title: '决策树', snippet: '决策树 算法 原理 百度百科', engine: 'so', rank: 2, label: 1, group: 'baike-tree', lowValue: true },
      { url: 'https://www.geeksforgeeks.org/decision-tree', title: 'Decision Tree Algorithm', snippet: 'decision tree algorithm tutorial', engine: 'bing', rank: 4, label: 2, group: 'gfg-tree' },
      { url: 'https://random.example.com/p', title: '随机森林 算法', snippet: '随机森林 集成学习', engine: 'bing', rank: 5, label: 0, group: 'rf' },
      { url: 'https://weather.example.com/today', title: '天气预报', snippet: '今天天气', engine: 'so', rank: 6, label: 0, group: 'weather' },
    ],
  },
  {
    id: 'node-sqlite',
    query: 'Node.js sqlite DatabaseSync',
    candidates: [
      { url: 'https://nodejs.org/api/sqlite.html', title: 'Node.js sqlite DatabaseSync API', snippet: 'DatabaseSync class and sqlite database support in Node.js', engine: 'bing', rank: 1, label: 3, group: 'node-sqlite-doc' },
      { url: 'https://www.geeksforgeeks.org/nodejs-sqlite', title: 'Node.js SQLite DatabaseSync 教程', snippet: 'DatabaseSync example with Node.js and sqlite', engine: 'so', rank: 1, label: 2, group: 'gfg-sqlite' },
      { url: 'https://nodejs.org/api/fs.html', title: 'Node.js File System', snippet: 'Node.js fs module documentation', engine: 'bing', rank: 2, label: 1, group: 'node-fs' },
      { url: 'https://dev.to/x/node-sqlite', title: 'Using sqlite with Node.js', snippet: 'DatabaseSync makes sqlite easy in Node.js', engine: 'bing', rank: 3, label: 2, group: 'dev-sqlite' },
      { url: 'https://js-lang.example.com/intro', title: 'JavaScript 入门', snippet: 'Node.js 是什么', engine: 'so', rank: 2, label: 0, group: 'js-intro' },
      { url: 'https://baike.baidu.com/item/node', title: 'Node.js', snippet: 'Node.js 百度百科', engine: 'bing', rank: 4, label: 0, group: 'baike-node', lowValue: true },
    ],
  },
  {
    id: 'ml-tutorial',
    query: 'machine learning tutorial',
    candidates: [
      { url: 'https://www.coursera.org/learn/ml', title: 'Machine Learning Tutorial', snippet: 'machine learning tutorial course', engine: 'bing', rank: 1, label: 3, group: 'coursera' },
      { url: 'https://scikit-learn.org/stable/tutorial', title: 'Machine Learning Tutorial', snippet: 'machine learning tutorial with scikit-learn', engine: 'so', rank: 1, label: 3, group: 'sklearn' },
      { url: 'https://blog.csdn.net/ml1', title: 'Machine Learning Tutorial', snippet: 'machine learning tutorial notes', engine: 'bing', rank: 2, label: 2, group: 'csdn-ml', lowValue: true },
      { url: 'https://www.youtube.com/watch?v=ml', title: 'Machine Learning Full Course', snippet: 'complete machine learning tutorial', engine: 'bing', rank: 3, label: 2, group: 'yt-ml' },
      { url: 'https://weather.example.com/ml', title: 'Weather Today', snippet: 'weather forecast', engine: 'so', rank: 2, label: 0, group: 'weather' },
    ],
  },
  {
    id: 'site-zhihu',
    query: 'site:zhihu.com 决策树',
    candidates: [
      { url: 'https://zhuanlan.zhihu.com/p/a', title: '决策树算法详解', snippet: '决策树 原理 知乎', engine: 'bing', rank: 1, label: 3, group: 'zhihu-a' },
      { url: 'https://zhuanlan.zhihu.com/p/b', title: '决策树入门', snippet: '决策树 教程 知乎', engine: 'bing', rank: 2, label: 2, group: 'zhihu-b' },
      { url: 'https://www.zhihu.com/question/c', title: '如何理解决策树？', snippet: '决策树 算法 知乎问答', engine: 'so', rank: 1, label: 2, group: 'zhihu-c' },
      { url: 'https://www.zhihu.com/question/d', title: '决策树与随机森林的区别', snippet: '决策树 随机森林', engine: 'bing', rank: 3, label: 2, group: 'zhihu-d' },
      { url: 'https://www.csdn.net/x', title: '决策树算法', snippet: '决策树', engine: 'so', rank: 2, label: 0, group: 'csdn-off' },
    ],
  },
  {
    id: 'recency-ai',
    query: '2026 最新 AI 模型',
    candidates: [
      { url: 'https://ai.example.com/2026-models', title: '2026 最新 AI 模型 发布', snippet: '2026年最新 AI 大模型 发布', engine: 'bing', rank: 1, label: 3, group: 'ai-2026', fresh: true },
      { url: 'https://tech.example.com/latest-ai', title: '最新 AI 模型 汇总', snippet: '2026 最新 AI 模型 汇总', engine: 'so', rank: 1, label: 3, group: 'ai-latest', fresh: true },
      { url: 'https://news.example.com/ai-2025', title: '2025 AI 模型 回顾', snippet: '2025年 AI 模型 盘点', engine: 'bing', rank: 2, label: 2, group: 'ai-2025', fresh: true },
      { url: 'https://calendar.example.com/2026', title: '2026年放假安排', snippet: '2026 年 节假日 日历', engine: 'bing', rank: 3, label: 0, group: 'calendar' },
      { url: 'https://songs.example.com/2026', title: '2026 最新歌曲', snippet: '2026 最新 歌曲 排行榜', engine: 'so', rank: 2, label: 0, group: 'songs' },
      { url: 'https://baike.baidu.com/item/ai', title: '人工智能', snippet: 'AI 模型 百度百科', engine: 'bing', rank: 4, label: 0, group: 'baike-ai', lowValue: true },
    ],
  },
  {
    id: 'no-recency-ai',
    query: 'AI 模型 原理',
    candidates: [
      { url: 'https://arxiv.org/abs/ai', title: 'AI 模型 原理 综述', snippet: 'AI 模型 原理 论文', engine: 'bing', rank: 1, label: 3, group: 'arxiv-ai' },
      { url: 'https://2026-calendar.example.com/x', title: '2026年最新 日历', snippet: '2026 最新 日历 查询', engine: 'so', rank: 1, label: 0, group: 'cal-2026', fresh: true },
      { url: 'https://blog.csdn.net/ai1', title: 'AI 模型 原理 详解', snippet: 'AI 模型 原理 博客', engine: 'bing', rank: 2, label: 2, group: 'csdn-ai', lowValue: true },
    ],
  },
  {
    id: 'weather-beijing',
    query: '北京天气',
    candidates: [
      { url: 'https://weather.example.com/beijing', title: '北京天气 今天', snippet: '北京天气预报', engine: 'bing', rank: 1, label: 3, group: 'wx-bj' },
      { url: 'https://tianqi.example.com/bj', title: '北京天气 实时', snippet: '北京 天气 预报', engine: 'so', rank: 1, label: 2, group: 'tq-bj' },
      { url: 'https://news.example.com/other', title: '上海天气', snippet: '上海天气预报', engine: 'bing', rank: 2, label: 0, group: 'wx-sh' },
    ],
  },
  {
    id: 'title-lookup',
    query: 'Decision Tree Algorithm',
    candidates: [
      { url: 'https://en.wikipedia.org/wiki/Decision_tree', title: 'Decision Tree Algorithm', snippet: 'decision tree algorithm', engine: 'bing', rank: 1, label: 2, group: 'wiki-tree', lowValue: true },
      { url: 'https://www.geeksforgeeks.org/decision-tree', title: 'Decision Tree Algorithm', snippet: 'decision tree algorithm tutorial', engine: 'so', rank: 1, label: 3, group: 'gfg-tree' },
      { url: 'https://www.jianshu.com/p/tree-en', title: 'Decision Tree Algorithm', snippet: 'decision tree algorithm notes', engine: 'bing', rank: 2, label: 2, group: 'js-tree' },
      { url: 'https://weather.example.com/x', title: 'Weather Forecast', snippet: 'weather', engine: 'bing', rank: 3, label: 0, group: 'weather' },
    ],
  },
  {
    id: 'vector-db',
    query: '向量数据库 原理',
    candidates: [
      { url: 'https://vector.example.com/db', title: '向量数据库原理', snippet: '向量数据库 原理 与实现', engine: 'bing', rank: 1, label: 3, group: 'vec-db' },
      { url: 'https://math.example.com/vector', title: '向量数学', snippet: '向量 数学 基础', engine: 'so', rank: 1, label: 0, group: 'vec-math' },
      { url: 'https://blog.csdn.net/vdb', title: '向量数据库 原理 详解', snippet: '向量数据库 原理', engine: 'bing', rank: 2, label: 2, group: 'csdn-vec', lowValue: true },
      { url: 'https://cloud.example.com/vector-db', title: '向量数据库 原理 与选型', snippet: '向量数据库 原理 架构', engine: 'bing', rank: 3, label: 2, group: 'cloud-vec' },
    ],
  },
  {
    id: 'random-forest',
    query: '随机森林 算法',
    candidates: [
      { url: 'https://blog.csdn.net/rf1', title: '随机森林算法原理', snippet: '随机森林 算法 原理', engine: 'bing', rank: 1, label: 2, group: 'csdn-rf1', lowValue: true },
      { url: 'https://blog.csdn.net/rf2', title: '随机森林算法原理 从入门到实战', snippet: '随机森林 算法 原理', engine: 'so', rank: 1, label: 2, group: 'csdn-rf2', lowValue: true },
      { url: 'https://bbs.csdn.net/rf3', title: '随机森林算法原理（1）', snippet: '随机森林 算法', engine: 'bing', rank: 2, label: 1, group: 'csdn-rf3', lowValue: true },
      { url: 'https://www.jianshu.com/p/rf', title: '随机森林 算法 详解', snippet: '随机森林 算法 原理 与实现', engine: 'bing', rank: 3, label: 3, group: 'js-rf' },
      { url: 'https://geeksforgeeks.org/random-forest', title: 'Random Forest Algorithm', snippet: 'random forest algorithm', engine: 'so', rank: 2, label: 2, group: 'gfg-rf' },
      { url: 'https://weather.example.com/rf', title: '天气预报', snippet: '今天天气', engine: 'bing', rank: 4, label: 0, group: 'weather' },
    ],
  },
  {
    id: 'glm5-model',
    query: 'GLM-5 模型',
    candidates: [
      { url: 'https://ai.example.com/glm5', title: 'GLM-5 模型 发布', snippet: 'GLM-5 模型 能力 评测', engine: 'bing', rank: 1, label: 3, group: 'glm5' },
      { url: 'https://tech.example.com/glm-5', title: 'GLM5 模型 介绍', snippet: 'GLM-5 模型 参数', engine: 'so', rank: 1, label: 2, group: 'glm5-alt' },
      { url: 'https://blog.csdn.net/glm', title: 'GLM-5 模型 解读', snippet: 'GLM-5 模型 解读', engine: 'bing', rank: 2, label: 2, group: 'csdn-glm', lowValue: true },
      { url: 'https://other.example.com/glm4', title: 'GLM-4 模型', snippet: 'GLM-4 模型 介绍', engine: 'bing', rank: 3, label: 1, group: 'glm4' },
      { url: 'https://dict.example.com/glm', title: 'GLM（汉语词语）', snippet: 'GLM 词语 解释', engine: 'so', rank: 2, label: 0, group: 'dict-glm' },
    ],
  },
  {
    id: 'today-news',
    query: '今天 科技 新闻',
    candidates: [
      { url: 'https://news.example.com/today', title: '今天 科技 新闻 汇总', snippet: '2026年今天 科技 新闻', engine: 'bing', rank: 1, label: 3, group: 'news-today', fresh: true },
      { url: 'https://tech.example.com/news', title: '科技 新闻 早报', snippet: '今天 科技 新闻 早报', engine: 'so', rank: 1, label: 2, group: 'news-tech', fresh: true },
      { url: 'https://old.example.com/tech', title: '科技 新闻 2020', snippet: '2020年 科技 新闻', engine: 'bing', rank: 2, label: 1, group: 'news-old' },
      { url: 'https://weather.example.com/today', title: '今天天气', snippet: '今天 天气预报', engine: 'bing', rank: 3, label: 0, group: 'weather' },
    ],
  },
  {
    id: 'typescript-async',
    query: 'Async Iterator in TypeScript',
    candidates: [
      { url: 'https://typescriptlang.org/docs/async', title: 'Async Iterator in TypeScript', snippet: 'async iterator guide', engine: 'bing', rank: 1, label: 3, group: 'ts-official' },
      { url: 'https://blog.csdn.net/ts1', title: 'Async Iterator in TypeScript', snippet: 'async iterator in typescript guide', engine: 'so', rank: 1, label: 2, group: 'csdn-ts', lowValue: true },
      { url: 'https://blog.csdn.net/ts2', title: 'Async Iterators in TypeScript guide', snippet: 'async iterators in typescript guide', engine: 'bing', rank: 2, label: 1, group: 'csdn-ts2', lowValue: true },
      { url: 'https://dev.to/ts', title: 'Async Iterators in TypeScript', snippet: 'async iterators in typescript', engine: 'bing', rank: 3, label: 2, group: 'dev-ts' },
      { url: 'https://python.example.com/async', title: 'Async Iterator in Python', snippet: 'async iterator python', engine: 'so', rank: 2, label: 0, group: 'py-async' },
    ],
  },
  {
    id: 'sql-join',
    query: 'SQL join 教程',
    candidates: [
      { url: 'https://sql.example.com/join', title: 'SQL join 教程', snippet: 'SQL join 原理 与示例', engine: 'bing', rank: 1, label: 3, group: 'sql-join' },
      { url: 'https://blog.csdn.net/sql1', title: 'SQL join 教程 详解', snippet: 'SQL join 教程', engine: 'so', rank: 1, label: 2, group: 'csdn-sql', lowValue: true },
      { url: 'https://w3schools.com/sql/join', title: 'SQL JOIN', snippet: 'SQL join tutorial', engine: 'bing', rank: 2, label: 2, group: 'w3-join' },
      { url: 'https://js.example.com/join', title: 'JavaScript join 方法', snippet: 'JS 数组 join', engine: 'so', rank: 2, label: 0, group: 'js-join' },
      { url: 'https://dict.example.com/join', title: 'join（汉语词语）', snippet: 'join 词语解释', engine: 'bing', rank: 3, label: 0, group: 'dict-join' },
    ],
  },
  {
    id: 'weather-gate',
    query: '天气预报',
    candidates: [
      // Two independent weather services: distinct registrable domains (both used to sit
      // under example.com, which made the cross-engine same-site dedupe treat them as one
      // publisher and drop the second forecast).
      { url: 'https://weather.example/forecast', title: '天气预报', snippet: '天气预报 今天', engine: 'bing', rank: 1, label: 3, group: 'wx-fc' },
      { url: 'https://tianqi.example/forecast', title: '天气预报', snippet: '天气预报 查询', engine: 'so', rank: 1, label: 2, group: 'tq-fc' },
      { url: 'https://baike.baidu.com/item/天气预报', title: '天气预报', snippet: '天气预报 百度百科', engine: 'bing', rank: 2, label: 0, group: 'baike-wx', lowValue: true },
      { url: 'https://songs.example.com/x', title: '天气预报 歌曲', snippet: '天气预报 歌曲', engine: 'so', rank: 2, label: 0, group: 'song-wx' },
    ],
  },
  {
    id: 'react-hooks',
    query: 'React hooks 入门',
    candidates: [
      { url: 'https://react.dev/reference/hooks', title: 'React hooks 入门 指南', snippet: 'React hooks 入门 教程', engine: 'bing', rank: 1, label: 3, group: 'react-doc' },
      { url: 'https://blog.csdn.net/react1', title: 'React hooks 入门', snippet: 'React hooks 入门 教程', engine: 'so', rank: 1, label: 2, group: 'csdn-react', lowValue: true },
      { url: 'https://dev.to/react', title: 'React hooks 入门 实战', snippet: 'React hooks 入门 实战', engine: 'bing', rank: 2, label: 2, group: 'dev-react' },
      { url: 'https://vue.example.com/hooks', title: 'Vue hooks 入门', snippet: 'Vue 组合式 API', engine: 'so', rank: 2, label: 0, group: 'vue-hooks' },
      { url: 'https://dict.example.com/hook', title: 'hook（汉语词语）', snippet: 'hook 词语解释', engine: 'bing', rank: 3, label: 0, group: 'dict-hook' },
    ],
  },
]
