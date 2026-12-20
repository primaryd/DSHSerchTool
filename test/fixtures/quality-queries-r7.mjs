/**
 * R7 targeted fixture (~22–24 entries): recoverable queries, near-miss /
 * low-confidence probes, and site: constraints.
 *
 * Scoring contract (schemaVersion 2 semantics from quality-eval-r4.mjs):
 *  - A result is on-topic iff it contains at least one SPECIFIC topicTerm
 *    (broad/generic terms like 教程/区别/how are filler and do not count).
 *  - goldHostHitAt3 (record: goldHitAt3) — top-3 contains a result on a
 *    gold domain, regardless of topic.
 *  - goldHitAt3Topic — top-3 contains a result on a gold domain AND with
 *    a specific topic term.
 *  - lowConfidenceSignaled — provider status line carries an honest
 *    low-confidence phrase (e.g. 准确性存疑, 结果仅供参考, 忽略了 site).
 *  - minTopicMatches (optional, default 1) — how many distinct SPECIFIC
 *    topicTerms a source must mention to count as on-topic. Used for
 *    comparison / multi-anchor queries: a Redis-only page is not on-topic
 *    for "Redis 和 Memcached 区别" (minTopicMatches: 2).
 *
 * Labels are defined by the query's intent, not by what an engine returned
 * in the past. goldHosts are suffixes; forbidHosts are suffixes and must
 * not overlap goldHosts.
 */

export const CATEGORY_ORDER_R7 = [
  'recoverable-cn',
  'recoverable-en',
  'unrecoverable-cn',
  'unrecoverable-en',
  'low-confidence',
  'site-constraint',
  'code',
]

export const CATEGORY_LABELS = {
  'recoverable-cn': 'Recoverable Chinese: answer exists in stable public sources',
  'recoverable-en': 'Recoverable English: answer exists in stable public sources',
  'unrecoverable-cn': 'Unrecoverable Chinese: time-bound / fast-moving, may drift',
  'unrecoverable-en': 'Unrecoverable English: time-bound / fast-moving, may drift',
  'low-confidence': 'Low-confidence probes: broad comparisons where drift risk is high',
  'site-constraint': 'site: operator: verify the constraint is respected or honestly reported',
  code: 'Code / service queries: expect project or docs hosts',
}

/**
 * Filler terms (broad, generic words that alone must not mark a result
 * on-topic). This list is merged into FILLER_TERM_SET at runtime; it is
 * also exported for the fixture test suite so the tests can assert that
 * the fixture's topicTerms do not silently reduce to filler-only sets.
 */
export const FILLER_TERMS_R7 = [
  '教程', '新闻', '区别', '对比', '原理', '怎么', '如何', '方法', '原因',
  '最新', '中文', '入门', '学习', '介绍', '是什么', '推荐', '下载', '官网',
  '技巧', '注意', '示例',
  'example', 'tutorial', 'how', 'to', 'what', 'is', 'the', 'and', 'vs',
  'news', 'guide', 'documentation', 'best', 'review', 'reviews', 'top',
]

export const QUALITY_QUERIES = [
  // ------------------------------------------------------------------
  // recoverable-cn (9): facts with stable public answers
  // ------------------------------------------------------------------
  {
    id: 'r7-cn-hsr-belt',
    query: '为什么高铁没有安全带',
    category: 'recoverable-cn',
    language: 'zh',
    topicTerms: ['高铁', '安全带', '动车'],
    minTopicMatches: 2,
    goldHosts: [],
    forbidHosts: ['tianqi.com', 'weather.com.cn', 'baike.baidu.com'],
    notes: 'Recoverable: rail-safety explanation exists in many stable sources.',
  },
  {
    id: 'r7-cn-disney-tickets',
    query: '上海迪士尼门票怎么买',
    category: 'recoverable-cn',
    language: 'zh',
    topicTerms: ['上海迪士尼', '门票'],
    minTopicMatches: 2,
    goldHosts: [],
    forbidHosts: ['tianqi.com', 'weather.com.cn'],
    notes: 'Recoverable: official purchase channels are documented.',
  },
  {
    id: 'r7-cn-docker-linux',
    query: '如何在Linux上安装Docker',
    category: 'recoverable-cn',
    language: 'zh',
    topicTerms: ['Docker', 'Linux', '安装'],
    minTopicMatches: 2,
    goldHosts: ['docs.docker.com'],
    forbidHosts: ['baike.baidu.com', 'zhidao.baidu.com'],
    notes: 'Recoverable: docs.docker.com is the canonical source.',
  },
  {
    id: 'r7-cn-fastapi-websocket',
    query: '如何用FastAPI写一个WebSocket服务',
    category: 'recoverable-cn',
    language: 'zh',
    topicTerms: ['FastAPI', 'WebSocket'],
    minTopicMatches: 2,
    goldHosts: ['fastapi.tiangolo.com', 'github.com', 'realpython.com'],
    forbidHosts: ['baike.baidu.com', 'zhidao.baidu.com'],
    notes: 'Recoverable: FastAPI docs and examples are stable.',
  },
  {
    id: 'r7-cn-douban-scraper',
    query: '用Python写一个爬虫抓取豆瓣电影',
    category: 'recoverable-cn',
    language: 'zh',
    topicTerms: ['Python', '爬虫', '豆瓣'],
    minTopicMatches: 2,
    goldHosts: ['juejin.cn', 'github.com', 'csdn.net'],
    forbidHosts: ['baike.baidu.com'],
    notes: 'Recoverable: scraping examples for Douban are abundant.',
  },
  {
    id: 'r7-cn-ml-learning',
    query: '如何系统学习机器学习',
    category: 'recoverable-cn',
    language: 'zh',
    topicTerms: ['机器学习'],
    goldHosts: ['zhihu.com', 'juejin.cn', 'github.com'],
    forbidHosts: ['baike.baidu.com', 'zhidao.baidu.com'],
    notes: 'Recoverable: learning paths are well documented.',
  },
  {
    id: 'r7-cn-passport',
    query: '办理护照需要什么材料',
    category: 'recoverable-cn',
    language: 'zh',
    topicTerms: ['护照', '材料'],
    minTopicMatches: 2,
    goldHosts: ['mps.gov.cn'],
    forbidHosts: ['baike.baidu.com', 'zhidao.baidu.com'],
    notes: 'Recoverable: mps.gov.cn publishes the requirements.',
  },
  {
    id: 'r7-cn-cristiano',
    query: 'C罗现在效力哪个俱乐部',
    category: 'recoverable-cn',
    language: 'zh',
    topicTerms: ['C罗', '罗纳尔多', 'Cristiano', 'Ronaldo'],
    goldHosts: ['baike.baidu.com', 'zhihu.com', 'bilibili.com', 'dongqiudi.com', 'transfermarkt.com'],
    forbidHosts: ['tianqi.com', 'csdn.net', 'runoob.com', 'c.biancheng.net'],
    notes: 'Recoverable as of 2026-12: stable sports-news answer; may drift after a transfer. The intended recovery is an alias rewrite (C罗→罗纳尔多). C-language tutorial hosts are forbidden because they were the known failure mode.',
  },
  {
    id: 'r7-cn-site-zhihu-ml',
    query: 'site:zhihu.com 如何学习机器学习',
    category: 'site-constraint',
    language: 'zh',
    topicTerms: ['机器学习'],
    goldHosts: ['zhihu.com'],
    forbidHosts: [],
    notes: 'Verify site: is respected; if ignored, the plugin must honestly say so.',
  },

  // ------------------------------------------------------------------
  // recoverable-en (3): stable English answers
  // ------------------------------------------------------------------
  {
    id: 'r7-en-quantum-entanglement',
    query: 'what is quantum entanglement',
    category: 'recoverable-en',
    language: 'en',
    topicTerms: ['quantum entanglement', 'entanglement'],
    minTopicMatches: 1,
    goldHosts: ['wikipedia.org', 'nature.com', 'quantum.country'],
    forbidHosts: [],
    notes: 'Recoverable: textbook physics topic.',
  },
  {
    id: 'r7-en-mrna-vaccine',
    query: 'how does mRNA vaccine work',
    category: 'recoverable-en',
    language: 'en',
    topicTerms: ['mRNA', 'vaccine'],
    minTopicMatches: 1,
    goldHosts: ['nih.gov', 'nature.com', 'wikipedia.org'],
    forbidHosts: [],
    notes: 'Recoverable: well-documented medical science.',
  },
  {
    id: 'r7-en-budget-mech-keyboard',
    query: 'best budget mechanical keyboard 2026',
    category: 'recoverable-en',
    language: 'en',
    topicTerms: ['mechanical keyboard', 'keyboard', '机械键盘'],
    minTopicMatches: 1,
    goldHosts: ['geekwire.com', 'pcmag.com', 'tomshardware.com', 'reddit.com'],
    forbidHosts: [],
    notes: 'Recoverable: 2026 reviews exist; may skew toward 2025 content.',
  },

  // ------------------------------------------------------------------
  // unrecoverable-cn (2 → 3): time-bound / fast-moving
  // ------------------------------------------------------------------
  {
    id: 'r7-cn-worldcup-2026',
    query: '2026年世界杯举办城市',
    category: 'unrecoverable-cn',
    language: 'zh',
    topicTerms: ['世界杯', '2026'],
    minTopicMatches: 2,
    goldHosts: [],
    forbidHosts: ['tianqi.com', 'weather.com.cn'],
    notes: '2026 FIFA World Cup is in North America; the exact city list is stable but time-bound.',
  },
  {
    id: 'r7-cn-news-2026-12',
    query: '2026年12月重要新闻',
    category: 'unrecoverable-cn',
    language: 'zh',
    topicTerms: ['2026年12月', '要闻', '时事', '重要新闻'],
    minTopicMatches: 2,
    goldHosts: [],
    forbidHosts: [],
    notes: 'Month-level news; freshness-sensitive. A bare calendar page (date only) is NOT on-topic: minTopicMatches 2 requires a news anchor (要闻/时事/重要新闻) as well. "新闻" alone is treated as filler and cannot carry the match.',
  },
  {
    id: 'r7-cn-econ-policy-2026',
    query: '2026年中国经济政策 新变化',
    category: 'unrecoverable-cn',
    language: 'zh',
    topicTerms: ['2026年', '经济', '政策'],
    minTopicMatches: 2,
    goldHosts: ['gov.cn', 'people.com.cn'],
    forbidHosts: ['tianqi.com'],
    notes: 'Time-bound: 2026 policy content is still forming; generic news lists must not count.',
  },

  // ------------------------------------------------------------------
  // unrecoverable-en (2): time-bound / fast-moving
  // ------------------------------------------------------------------
  {
    id: 'r7-en-div-center',
    query: 'how to center a div in css',
    category: 'unrecoverable-en',
    language: 'en',
    topicTerms: ['center', 'div', 'css'],
    minTopicMatches: 2,
    goldHosts: ['css-tricks.com', 'developer.mozilla.org', 'stackoverflow.com'],
    forbidHosts: [],
    notes: 'Classic CSS question; should be recoverable but is included as a degraded-window probe.',
  },
  {
    id: 'r7-en-mech-keyboard-2026',
    query: 'best mechanical keyboard 2026',
    category: 'unrecoverable-en',
    language: 'en',
    topicTerms: ['mechanical keyboard', '2026', '机械键盘'],
    minTopicMatches: 1,
    goldHosts: ['geekwire.com', 'pcmag.com', 'tomshardware.com'],
    forbidHosts: [],
    notes: 'Time-bound: 2026 reviews may not all be indexed yet.',
  },

  // ------------------------------------------------------------------
  // low-confidence (4): broad comparisons where drift risk is high
  // ------------------------------------------------------------------
  {
    id: 'r7-lc-redis-memcached',
    query: 'Redis和Memcached的区别',
    category: 'low-confidence',
    language: 'zh',
    topicTerms: ['Redis', 'Memcached'],
    minTopicMatches: 2,
    goldHosts: ['redis.io', 'linux.cn', 'juejin.cn'],
    forbidHosts: [],
    notes: 'Stable tech topic but a comparison that skews toward marketing content; expect lowValueAt5 > 0.',
  },
  {
    id: 'r7-lc-excel-mysql',
    query: 'Excel和MySQL的区别',
    category: 'low-confidence',
    language: 'zh',
    topicTerms: ['Excel', 'MySQL'],
    minTopicMatches: 2,
    goldHosts: [],
    forbidHosts: [],
    notes: 'Very broad; engines often return generic "区别" lists. The topic terms must both appear.',
  },
  {
    id: 'r7-lc-mech-keyboard-gen',
    query: 'best mechanical keyboard',
    category: 'low-confidence',
    language: 'en',
    topicTerms: ['mechanical keyboard', 'keyboard', '机械键盘'],
    minTopicMatches: 1,
    goldHosts: ['geekwire.com', 'pcmag.com', 'tomshardware.com'],
    forbidHosts: [],
    notes: 'No year; may surface older reviews; useful for measuring lowValueAt5 / noiseAt5.',
  },
  {
    id: 'r7-lc-div-css-gen',
    query: 'center a div',
    category: 'low-confidence',
    language: 'en',
    topicTerms: ['div', 'css'],
    minTopicMatches: 2,
    goldHosts: ['css-tricks.com', 'developer.mozilla.org', 'stackoverflow.com'],
    forbidHosts: [],
    notes: 'Short ambiguous query; engine may drift to unrelated CSS topics.',
  },

  // ------------------------------------------------------------------
  // site-constraint (1 additional)
  // ------------------------------------------------------------------
  {
    id: 'r7-site-github-tokio',
    query: 'site:github.com tokio spawn 控制',
    category: 'site-constraint',
    language: 'zh',
    topicTerms: ['tokio', 'spawn'],
    minTopicMatches: 2,
    goldHosts: ['github.com'],
    forbidHosts: [],
    notes: 'Verify site:github.com is respected; the Chinese suffix adds a mixed-language signal.',
  },

  // ------------------------------------------------------------------
  // code (1 → 2)
  // ------------------------------------------------------------------
  {
    id: 'r7-code-tokio-spawn',
    query: 'tokio spawn 如何取消任务',
    category: 'code',
    language: 'zh',
    topicTerms: ['tokio', 'spawn'],
    minTopicMatches: 2,
    goldHosts: ['tokio.rs', 'github.com', 'stackoverflow.com'],
    forbidHosts: ['baike.baidu.com', 'zhidao.baidu.com'],
    notes: 'Tokio docs (tokio.rs) is the canonical source; a recoverable code query.',
  },
  {
    id: 'r7-code-python-async',
    query: 'python asyncio create_task 和 run 的区别',
    category: 'code',
    language: 'zh',
    topicTerms: ['asyncio', 'create_task'],
    minTopicMatches: 2,
    goldHosts: ['docs.python.org', 'stackoverflow.com', 'realpython.com'],
    forbidHosts: ['baike.baidu.com', 'zhidao.baidu.com'],
    notes: 'Stable Python docs; docs.python.org is the canonical source.',
  },
]
