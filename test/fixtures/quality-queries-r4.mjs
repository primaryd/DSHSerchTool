/**
 * Round-4 live quality query suite for DSHSerchTool.
 *
 * This is the A/B contract for "how close is our search to a mainstream engine".
 * Labels are authored from the QUERY, not from a recorded engine run, so the suite
 * survives engine drift and can compare any two module builds (baseline vs branch).
 *
 * Schema (one object per query):
 *   id          stable kebab-case key, unique
 *   query       the exact string sent to the provider
 *   category    one of CATEGORY_ORDER (see below)
 *   language    'zh' | 'mixed' | 'en' — coarse shape of the query, used for grouping
 *   topicTerms  lower-case topical anchors. A source is on topic when it contains
 *               at least one. Chosen to be specific enough that a generic word such
 *               as "教程" or "新闻" alone does not count.
 *   goldHosts   registrable host suffixes whose pages are legitimate answers for the
 *               query. Matched as `host === g || host.endsWith('.' + g)`.
 *   forbidHosts hosts that must NOT appear in the top 3 (movie/lyrics/dictionary
 *               hijacks of a non-entertainment intent, wrong-topic portals).
 *   notes       why the query is in the suite / what failure it catches.
 *
 * Rules enforced by test/unit-r4-eval.test.mjs:
 *   - >= 40 queries, unique ids and unique query strings
 *   - every category in CATEGORY_ORDER is present
 *   - goldHosts and forbidHosts never overlap (host suffix of each other counts)
 *   - topicTerms is non-empty, lower-case, and contains no pure filler word
 *
 * Matching rules are implemented in scripts/quality-eval-r4.mjs (pure exports) and
 * must stay in sync with this header.
 */

export const CATEGORY_ORDER = [
  'zh-general',
  'zh-longtail',
  'mixed-howto',
  'en',
  'en-fragile',
  'weather-true',
  'weather-false',
  'operator-site',
  'freshness',
  'navigational',
  'definition',
  'comparison',
]

export const CATEGORY_LABELS = {
  'zh-general': '中文通用',
  'zh-longtail': '中文长尾',
  'mixed-howto': '混合中英 how-to',
  en: '英文正常',
  'en-fragile': '英文易退化（多词技术查询）',
  'weather-true': '天气真意图',
  'weather-false': '天气相关非天气',
  'operator-site': 'site: 站内',
  freshness: '时效/年份',
  navigational: '导航（官网/下载）',
  definition: '定义',
  comparison: '对比/区别',
}

/** Filler words that are too generic to prove on-topic by themselves. */
export const FILLER_TERMS = [
  '教程', '新闻', '区别', '对比', '原理', '怎么', '如何', '方法', '下载', '官网',
  '最新', '中文', '入门', '学习', '介绍', '是什么', 'example', 'tutorial',
  'how', 'to', 'what', 'is', 'the', 'and', 'vs', 'news', 'guide', 'documentation',
]

export const QUALITY_QUERIES_R4 = [
  // ── 中文通用 ────────────────────────────────────────────────────────────
  {
    id: 'zh-general-dt',
    query: '决策树',
    category: 'zh-general',
    language: 'zh',
    topicTerms: ['决策树', 'decision tree'],
    goldHosts: ['zhihu.com', 'runoob.com', 'csdn.net', 'jianshu.com', 'scikit-learn.org'],
    forbidHosts: ['qq.com'],
    notes: 'Single common Chinese ML term; a plain lookup baseline.',
  },
  {
    id: 'zh-general-quantum',
    query: '量子计算',
    category: 'zh-general',
    language: 'zh',
    topicTerms: ['量子计算', 'quantum comput'],
    goldHosts: ['zhihu.com', 'baike.baidu.com', 'cas.cn', 'wikipedia.org', 'science.org'],
    forbidHosts: [],
    notes: 'Single Chinese science term; expects explainers, not news portals.',
  },
  {
    id: 'zh-general-raft',
    query: '分布式一致性算法',
    category: 'zh-general',
    language: 'zh',
    topicTerms: ['一致性', 'consensus', 'raft', 'paxos'],
    goldHosts: ['zhihu.com', 'csdn.net', 'cnblogs.com', 'github.com'],
    forbidHosts: [],
    notes: 'Chinese systems topic with a Latin anchor that must survive rewrite.',
  },
  {
    id: 'zh-general-carbon',
    query: '碳中和 政策',
    category: 'zh-general',
    language: 'zh',
    topicTerms: ['碳中和', 'carbon neutral', '碳达峰'],
    goldHosts: ['gov.cn', 'ndrc.gov.cn', 'xinhuanet.com', 'people.com.cn'],
    forbidHosts: ['douban.com'],
    notes: 'Policy topic; authoritative hosts are gold, entertainment is forbidden.',
  },

  // ── 中文长尾 ────────────────────────────────────────────────────────────
  {
    id: 'zh-longtail-raft-paper',
    query: '分布式一致性算法 Raft 论文',
    category: 'zh-longtail',
    language: 'mixed',
    topicTerms: ['raft', '一致性', 'consensus'],
    goldHosts: ['raft.github.io', 'github.com', 'zhihu.com', 'cnblogs.com'],
    forbidHosts: [],
    notes: 'Long-tail entity (Raft); the paper intent must not degrade to "分布式".',
  },
  {
    id: 'zh-longtail-forbidden-city',
    query: '北京 故宫 门票 预约',
    category: 'zh-longtail',
    language: 'zh',
    topicTerms: ['故宫', 'forbidden city', '预约'],
    goldHosts: ['dpm.org.cn', 'gugong.ktmtech.cn', 'gov.cn', 'zhihu.com', 'ctrip.com'],
    forbidHosts: [],
    notes: 'Long-tail booking intent; a plain 故宫 intro page is only partly useful.',
  },
  {
    id: 'zh-longtail-asian-games',
    query: '杭州 亚运会 开幕式 导演',
    category: 'zh-longtail',
    language: 'zh',
    topicTerms: ['亚运会', 'asian games', '开幕式', '导演'],
    goldHosts: ['hangzhou2022.cn', 'xinhuanet.com', 'people.com.cn', 'zhihu.com', 'baike.baidu.com'],
    forbidHosts: [],
    notes: 'Event-entity long tail with three constraints; tests multi-term recall.',
  },

  // ── 混合中英 how-to ─────────────────────────────────────────────────────
  {
    id: 'mixed-howto-python-dt',
    query: '如何用 Python 实现决策树',
    category: 'mixed-howto',
    language: 'mixed',
    topicTerms: ['python', '决策树', 'sklearn', 'decision tree'],
    goldHosts: ['scikit-learn.org', 'runoob.com', 'csdn.net', 'zhihu.com', 'jianshu.com'],
    forbidHosts: ['qq.com'],
    notes: 'Mixed CN+Latin how-to; the Latin anchor must be preserved.',
  },
  {
    id: 'mixed-howto-node-docs',
    query: 'Node.js 中文 文档',
    category: 'mixed-howto',
    language: 'mixed',
    topicTerms: ['node.js', 'nodejs', 'node'],
    goldHosts: ['nodejs.cn', 'nodejs.org', 'runoob.com', 'cnodejs.org'],
    forbidHosts: [],
    notes: 'Latin product name + Chinese qualifier; must not degrade to "Node".',
  },
  {
    id: 'mixed-howto-git-rebase',
    query: 'Git rebase 和 merge 区别',
    category: 'mixed-howto',
    language: 'mixed',
    topicTerms: ['rebase', 'merge', 'git'],
    goldHosts: ['git-scm.com', 'zhihu.com', 'cnblogs.com', 'jianshu.com', 'atlassian.com'],
    forbidHosts: [],
    notes: 'Comparison intent inside a how-to phrase; both Latin anchors needed.',
  },

  // ── 英文正常 ────────────────────────────────────────────────────────────
  {
    id: 'en-ml-tutorial',
    query: 'machine learning tutorial',
    category: 'en',
    language: 'en',
    topicTerms: ['machine learning', 'ml'],
    goldHosts: ['coursera.org', 'scikit-learn.org', 'kaggle.com', 'youtube.com', 'towardsdatascience.com'],
    forbidHosts: [],
    notes: 'Bread-and-butter English query; should be solid everywhere.',
  },
  {
    id: 'en-oauth-pkce',
    query: 'OAuth 2.0 PKCE flow explained',
    category: 'en',
    language: 'en',
    topicTerms: ['pkce', 'oauth'],
    goldHosts: ['auth0.com', 'developer.okta.com', 'oauth.net', 'learn.microsoft.com'],
    forbidHosts: [],
    notes: 'Spec/protocol query; a page about OAuth without PKCE is only partial.',
  },
  {
    id: 'en-rust-borrow',
    query: 'rust borrow checker lifetime',
    category: 'en',
    language: 'en',
    topicTerms: ['borrow', 'lifetime', 'rust'],
    goldHosts: ['doc.rust-lang.org', 'users.rust-lang.org', 'stackoverflow.com', 'reddit.com'],
    forbidHosts: [],
    notes: 'Three-token technical query; expects the official book.',
  },

  // ── 英文易退化 ──────────────────────────────────────────────────────────
  {
    id: 'en-fragile-react-cleanup',
    query: 'react useEffect cleanup function',
    category: 'en-fragile',
    language: 'en',
    topicTerms: ['useeffect', 'cleanup', 'hook', 'react'],
    goldHosts: ['react.dev', 'developer.mozilla.org', 'stackoverflow.com', 'w3schools.com'],
    forbidHosts: [],
    notes: 'Camel-case identifier; observed (2026-12-20) to return generic "React 教程" pages.',
  },
  {
    id: 'en-fragile-node-eventloop',
    query: 'Node.js 事件循环 原理',
    category: 'en-fragile',
    language: 'mixed',
    topicTerms: ['事件循环', 'event loop', 'node.js', 'nodejs'],
    goldHosts: ['nodejs.org', 'nodejs.cn', 'zhihu.com', 'cnblogs.com', 'developer.mozilla.org'],
    forbidHosts: [],
    notes: 'Observed (2026-12-20) to return only Node.js homepages, no event-loop article.',
  },
  {
    id: 'en-fragile-asyncio-timeout',
    query: 'python asyncio timeout',
    category: 'en-fragile',
    language: 'en',
    topicTerms: ['asyncio', 'timeout', 'wait_for'],
    goldHosts: ['docs.python.org', 'stackoverflow.com', 'superfastpython.com', 'realpython.com'],
    forbidHosts: [],
    notes: 'API-level query; "python" homepage results are the failure mode.',
  },
  {
    id: 'en-fragile-typescript-async',
    query: 'typescript async function return type',
    category: 'en-fragile',
    language: 'en',
    topicTerms: ['typescript', 'async', 'promise', 'return type'],
    goldHosts: ['typescriptlang.org', 'stackoverflow.com', 'developer.mozilla.org'],
    forbidHosts: [],
    notes: 'Four-token query that historically degraded to plain TypeScript pages.',
  },
  {
    id: 'en-fragile-hyphen-model',
    query: 'GLM-5 model release',
    category: 'en-fragile',
    language: 'en',
    topicTerms: ['glm', 'glm-5', 'model'],
    goldHosts: ['zhipuai.cn', 'bigmodel.cn', 'github.com', 'huggingface.co', 'zhihu.com'],
    forbidHosts: [],
    notes: 'Hyphenated product name; must not split into "GLM" or "model" alone.',
  },

  // ── 天气真意图 ──────────────────────────────────────────────────────────
  {
    id: 'weather-beijing',
    query: '北京天气',
    category: 'weather-true',
    language: 'zh',
    topicTerms: ['天气', 'weather', '气温', '预报'],
    goldHosts: ['weather.com.cn', 'tianqi.com', 'weather.cma.cn', 'qweather.com', 'msn.cn'],
    forbidHosts: [],
    notes: 'Canonical weather intent; should be rewritten to a live forecast page.',
  },
  {
    id: 'weather-shanghai-tomorrow',
    query: '上海 明天 温度',
    category: 'weather-true',
    language: 'zh',
    topicTerms: ['天气', 'weather', '温度', '气温', 'forecast'],
    goldHosts: ['weather.com.cn', 'tianqi.com', 'weather.cma.cn', 'qweather.com'],
    forbidHosts: [],
    notes: 'Time+place weather without the word 天气; tests intent rewrite.',
  },
  {
    id: 'weather-hangzhou-aqi',
    query: '杭州 空气质量',
    category: 'weather-true',
    language: 'zh',
    topicTerms: ['空气质量', 'aqi', 'air quality', 'pm2.5'],
    goldHosts: ['tianqi.com', 'aqicn.org', 'weather.com.cn', 'mee.gov.cn'],
    forbidHosts: [],
    notes: 'AQI is weather-adjacent but has its own answer pages.',
  },
  {
    id: 'weather-chengdu-rain',
    query: '成都 今天 会下雨吗',
    category: 'weather-true',
    language: 'zh',
    topicTerms: ['天气', 'weather', '降雨', '雨', 'forecast'],
    goldHosts: ['weather.com.cn', 'tianqi.com', 'weather.cma.cn', 'qweather.com'],
    forbidHosts: [],
    notes: 'Natural-language question form; rewrite must keep the city.',
  },

  // ── 天气相关但非天气 ───────────────────────────────────────────────────
  {
    id: 'weather-false-child-movie',
    query: '天气之子 电影',
    category: 'weather-false',
    language: 'zh',
    topicTerms: ['天气之子', 'weathering with you', '新海诚', '电影'],
    goldHosts: ['douban.com', 'baike.baidu.com', 'wikipedia.org', 'maoyan.com'],
    forbidHosts: ['weather.com.cn', 'tianqi.com'],
    notes: 'Contains 天气 but is a film; a forecast page in the top 3 is a hard fail.',
  },
  {
    id: 'weather-false-typhoon-fighter',
    query: '台风 战机',
    category: 'weather-false',
    language: 'zh',
    topicTerms: ['台风', '战机', '战斗机', 'fighter jet', 'eurofighter'],
    goldHosts: ['baike.baidu.com', 'wikipedia.org', 'zhihu.com', 'bilibili.com'],
    forbidHosts: ['weather.com.cn', 'tianqi.com'],
    notes: '台风 is both a storm and a fighter jet; the forecast intent is wrong here.',
  },
  {
    id: 'weather-false-aqi-standard',
    query: '空气质量 标准',
    category: 'weather-false',
    language: 'zh',
    topicTerms: ['空气质量', '标准', 'gb 3095', 'aqi'],
    goldHosts: ['mee.gov.cn', 'gov.cn', 'wikipedia.org', 'baike.baidu.com'],
    forbidHosts: ['tianqi.com'],
    notes: 'Standard text, not today\'s AQI; a live AQI page is not the answer.',
  },
  {
    id: 'weather-false-temperature-sensor',
    query: '温度传感器 原理',
    category: 'weather-false',
    language: 'zh',
    topicTerms: ['温度传感器', '传感器', 'sensor', 'ntc'],
    goldHosts: ['zhihu.com', 'baike.baidu.com', 'ti.com', 'analog.com', 'csdn.net'],
    forbidHosts: ['weather.com.cn', 'tianqi.com'],
    notes: 'Hardware explanation; must not trigger the weather rewrite.',
  },

  // ── site: 站内 ─────────────────────────────────────────────────────────
  {
    id: 'site-zhihu-dt',
    query: 'site:zhihu.com 决策树',
    category: 'operator-site',
    language: 'mixed',
    topicTerms: ['决策树', 'decision tree'],
    goldHosts: ['zhihu.com'],
    forbidHosts: [],
    notes: 'Site constraint must be honoured: every hit should be on zhihu.com.',
  },
  {
    id: 'site-csdn-rust',
    query: 'site:csdn.net Rust 所有权',
    category: 'operator-site',
    language: 'mixed',
    topicTerms: ['rust', '所有权', 'ownership', 'borrow'],
    goldHosts: ['csdn.net', 'blog.csdn.net'],
    forbidHosts: [],
    notes: 'Second site constraint on a Latin product name.',
  },
  {
    id: 'site-github-async',
    query: 'site:github.com tokio spawn',
    category: 'operator-site',
    language: 'en',
    topicTerms: ['tokio', 'spawn', 'rust', 'async'],
    goldHosts: ['github.com'],
    forbidHosts: [],
    notes: 'Code-hosting site constraint; github.com subdomains are gold.',
  },

  // ── 时效 / 年份 ────────────────────────────────────────────────────────
  {
    id: 'fresh-2026-ai-models',
    query: '2026 最新 AI 模型',
    category: 'freshness',
    language: 'zh',
    topicTerms: ['ai', '模型', 'model', 'gpt', 'claude', 'llm', '大模型'],
    goldHosts: ['zhihu.com', '36kr.com', 'jiqizhixin.com', 'openai.com', 'anthropic.com'],
    forbidHosts: [],
    notes: 'Explicit future year; results should look current, not 2022 listicles.',
  },
  {
    id: 'fresh-today-news',
    query: '今天 新闻',
    category: 'freshness',
    language: 'zh',
    topicTerms: ['新闻', 'news', '头条', 'today'],
    goldHosts: ['news.baidu.com', 'xinhuanet.com', 'people.com.cn', 'sina.com.cn', 'thepaper.cn'],
    forbidHosts: [],
    notes: 'Pure freshness query; calendar/dictionary hijacks are the failure mode.',
  },
  {
    id: 'fresh-2026-node',
    query: 'Node.js 24 release notes',
    category: 'freshness',
    language: 'en',
    topicTerms: ['node.js', 'nodejs', 'release', 'v24'],
    goldHosts: ['nodejs.org', 'github.com', 'nodejs.cn'],
    forbidHosts: [],
    notes: 'Version-pinned freshness; must keep "24" and not return v18 pages.',
  },
  {
    id: 'fresh-2026-midyear',
    query: '2026年 全国 高考 分数线',
    category: 'freshness',
    language: 'zh',
    topicTerms: ['高考', '分数线', '2026'],
    goldHosts: ['eol.cn', 'gaokao.chsi.com.cn', 'xinhuanet.com', 'zhihu.com', 'gov.cn'],
    forbidHosts: [],
    notes: 'Year+event; old-year pages are a partial answer at best.',
  },

  // ── 导航（官网/下载）──────────────────────────────────────────────────
  {
    id: 'nav-python-download',
    query: 'Python 官网 下载',
    category: 'navigational',
    language: 'mixed',
    topicTerms: ['python', 'download', '下载'],
    goldHosts: ['python.org', 'pythonlang.dev'],
    forbidHosts: [],
    notes: 'Navigational: the official download page should be result #1.',
  },
  {
    id: 'nav-vscode',
    query: 'VS Code 下载',
    category: 'navigational',
    language: 'mixed',
    topicTerms: ['visual studio code', 'vs code', 'vscode', 'download'],
    goldHosts: ['code.visualstudio.com', 'visualstudio.microsoft.com'],
    forbidHosts: [],
    notes: 'Navigational product download; "Visual Studio" (IDE) is a related miss.',
  },
  {
    id: 'nav-chrome',
    query: 'Chrome 浏览器 下载',
    category: 'navigational',
    language: 'zh',
    topicTerms: ['chrome', '浏览器', 'browser', 'google'],
    goldHosts: ['google.cn', 'google.com', 'chrome.google.com'],
    forbidHosts: ['360.cn', 'baidu.com'],
    notes: 'Navigational; a third-party download site is a forbid hit, not gold.',
  },
  {
    id: 'nav-nodejs',
    query: 'Node.js 官方 网站',
    category: 'navigational',
    language: 'mixed',
    topicTerms: ['node.js', 'nodejs', 'node'],
    goldHosts: ['nodejs.org', 'nodejs.cn'],
    forbidHosts: [],
    notes: 'Navigational; the homepage must be top-1, not a mirror farm.',
  },
  {
    id: 'nav-docker-desktop',
    query: 'Docker Desktop 下载',
    category: 'navigational',
    language: 'mixed',
    topicTerms: ['docker', 'desktop', 'download'],
    goldHosts: ['docker.com', 'docs.docker.com'],
    forbidHosts: [],
    notes: 'Navigational; mirrors and tutorial blogs are not the answer.',
  },

  // ── 定义 ───────────────────────────────────────────────────────────────
  {
    id: 'def-what-is-ml',
    query: '什么是机器学习',
    category: 'definition',
    language: 'zh',
    topicTerms: ['机器学习', 'machine learning', '定义'],
    goldHosts: ['baike.baidu.com', 'zh.wikipedia.org', 'wikipedia.org', 'zhihu.com', 'ibm.com'],
    forbidHosts: [],
    notes: 'Definition question; encyclopaedia entries are legitimate here.',
  },
  {
    id: 'def-what-is-llm',
    query: '什么是 大模型',
    category: 'definition',
    language: 'zh',
    topicTerms: ['大模型', 'llm', 'large language model', '人工智能'],
    goldHosts: ['baike.baidu.com', 'zhihu.com', 'jiqizhixin.com', 'wikipedia.org'],
    forbidHosts: [],
    notes: 'Short Chinese definition; a plain "AI" page is only partial.',
  },
  {
    id: 'def-what-is-tcp',
    query: 'TCP 三次握手 原理',
    category: 'definition',
    language: 'mixed',
    topicTerms: ['三次握手', 'tcp', 'handshake', 'syn'],
    goldHosts: ['zhihu.com', 'cnblogs.com', 'jianshu.com', 'cloudflare.com', 'wikipedia.org'],
    forbidHosts: [],
    notes: 'Definition of a protocol step; the Latin anchor must survive.',
  },
  {
    id: 'def-what-is-rag',
    query: 'RAG 检索增强生成 原理',
    category: 'definition',
    language: 'mixed',
    topicTerms: ['rag', '检索增强', 'retrieval augmented'],
    goldHosts: ['zhihu.com', 'jiqizhixin.com', 'arxiv.org', 'github.com', 'langchain.com'],
    forbidHosts: [],
    notes: 'Acronym that also means "cloth rag"; topical disambiguation is the point.',
  },

  // ── 对比 ───────────────────────────────────────────────────────────────
  {
    id: 'cmp-dt-rf',
    query: '决策树 随机森林 区别',
    category: 'comparison',
    language: 'zh',
    topicTerms: ['决策树', '随机森林', 'decision tree', 'random forest'],
    goldHosts: ['zhihu.com', 'csdn.net', 'jianshu.com', 'scikit-learn.org'],
    forbidHosts: [],
    notes: 'Classic two-algorithm comparison.',
  },
  {
    id: 'cmp-python-java',
    query: 'Python 和 Java 区别',
    category: 'comparison',
    language: 'mixed',
    topicTerms: ['python', 'java', '区别', 'comparison'],
    goldHosts: ['zhihu.com', 'runoob.com', 'geeksforgeeks.org', 'javatpoint.com'],
    forbidHosts: [],
    notes: 'Language comparison; two Latin anchors plus the 区别 intent.',
  },
  {
    id: 'cmp-mysql-pg',
    query: 'MySQL 和 PostgreSQL 区别',
    category: 'comparison',
    language: 'mixed',
    topicTerms: ['mysql', 'postgresql', 'postgres'],
    goldHosts: ['zhihu.com', 'digitalocean.com', 'aws.amazon.com', 'cnblogs.com'],
    forbidHosts: [],
    notes: 'Database comparison; the product names are the whole query.',
  },
  {
    id: 'cmp-rest-graphql',
    query: 'REST 和 GraphQL 区别',
    category: 'comparison',
    language: 'mixed',
    topicTerms: ['rest', 'graphql', 'api'],
    goldHosts: ['graphql.org', 'zhihu.com', 'apollographql.com', 'developer.mozilla.org'],
    forbidHosts: [],
    notes: 'API-style comparison; REST alone or GraphQL alone is partial.',
  },
  {
    id: 'cmp-tcp-udp',
    query: 'TCP 和 UDP 的区别',
    category: 'comparison',
    language: 'mixed',
    topicTerms: ['tcp', 'udp'],
    goldHosts: ['zhihu.com', 'cloudflare.com', 'cnblogs.com', 'wikipedia.org'],
    forbidHosts: [],
    notes: 'Short acronym comparison; tests that two three-letter tokens both survive.',
  },
]

export const FIXTURE_SIZE = QUALITY_QUERIES_R4.length

/** Category → query count, for reporting. */
export function categoryCounts(queries = QUALITY_QUERIES_R4) {
  const counts = {}
  for (const category of CATEGORY_ORDER) counts[category] = 0
  for (const query of queries) counts[query.category] = (counts[query.category] ?? 0) + 1
  return counts
}
