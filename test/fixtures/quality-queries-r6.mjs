/**
 * Round-6 FRESH search-quality probe set.
 *
 * Deliberately independent from `quality-queries-r4.mjs` (no shared queries):
 * written to test generalization across sentence patterns and domains:
 *   - 疑问/解释 (why / what / who / how-many / why-not)
 *   - 流程/排障 (how-to, troubleshooting, booking, install)
 *   - 对比 (X 和 Y 区别 / vs)
 *   - 时效/数据 (year-scoped policy, events, statistics, entity state, listicle)
 *   - 生活服务 (weather, health, local, law)
 *   - 站点限定 (site:)
 *   - 英文 (how-to, definition, explanation)
 *   - 中英混合/代码 (long-tail code, API usage)
 *
 * Labels are authored by hand from each query, not copied from engine output.
 * `goldHosts` = hosts that should realistically be able to answer the query.
 * `topicTerms` = literal substrings (lower-case) specific enough that a filler
 * word cannot carry a match. `forbidHosts` = clearly wrong / wrong-intent hosts.
 * `year` (optional) drives the freshness metric (same semantics as r4).
 */
export const CATEGORY_ORDER_R6 = [
  'q-explanation',
  'howto-service',
  'comparison',
  'recency-data',
  'life-services',
  'site-constraint',
  'english',
  'mixed-code',
]

export const QUALITY_QUERIES_R6 = [
  // ---- q-explanation: 疑问句 / 定义 / 事实 ----
  {
    id: 'why-sky-blue', query: '为什么天空是蓝色的', category: 'q-explanation', language: 'zh',
    topicTerms: ['天空', '蓝色', '散射', '瑞利'],
    goldHosts: ['zhihu.com', 'wikipedia.org', 'baike.baidu.com', 'kepuchina.cn', 'guokr.com'],
    forbidHosts: ['music.163.com'],
  },
  {
    id: 'what-zero-copy', query: '什么是零拷贝', category: 'q-explanation', language: 'zh',
    topicTerms: ['零拷贝', 'zero-copy', 'zero copy', 'zerocopy'],
    goldHosts: ['zhihu.com', 'csdn.net', 'wikipedia.org', 'cnblogs.com', 'juejin.cn'],
    forbidHosts: ['iciba.com'],
  },
  {
    id: 'mhl-author', query: '《百年孤独》作者是谁', category: 'q-explanation', language: 'zh',
    topicTerms: ['百年孤独', '马尔克斯', '加西亚'],
    goldHosts: ['baike.baidu.com', 'wikipedia.org', 'douban.com'],
    forbidHosts: ['iciba.com'],
  },
  {
    id: 'everest-height', query: '珠穆朗玛峰海拔多少米', category: 'q-explanation', language: 'zh',
    topicTerms: ['珠穆朗玛', '海拔', '8848', '8844'],
    goldHosts: ['baike.baidu.com', 'wikipedia.org', 'gov.cn', 'xinhuanet.com'],
    forbidHosts: ['iciba.com'],
  },
  {
    id: 'bullet-train-seatbelt', query: '为什么高铁没有安全带', category: 'q-explanation', language: 'zh',
    topicTerms: ['高铁', '安全带', '动车'],
    goldHosts: ['zhihu.com', 'guokr.com', 'kepuchina.cn', '12306.cn', 'baike.baidu.com'],
    forbidHosts: ['iciba.com'],
  },

  // ---- howto-service: 流程 / 排障 / 预约 / 安装 ----
  {
    id: 'passport-howto', query: '如何办理护照', category: 'howto-service', language: 'zh',
    topicTerms: ['护照'],
    goldHosts: ['gov.cn', 'nia.gov.cn', '12367.cn', 'mps.gov.cn'],
    forbidHosts: [],
  },
  {
    id: 'bsod-fix', query: '电脑蓝屏怎么解决', category: 'howto-service', language: 'zh',
    topicTerms: ['蓝屏', 'bsod'],
    goldHosts: ['zhihu.com', 'csdn.net', 'microsoft.com', 'jb51.net'],
    forbidHosts: ['iciba.com'],
  },
  {
    id: 'disney-ticket', query: '上海迪士尼门票怎么买', category: 'howto-service', language: 'zh',
    topicTerms: ['迪士尼', '门票', 'disney'],
    goldHosts: ['shanghaidisneyresort.com', 'ctrip.com', 'fliggy.com', 'meituan.com', 'dianping.com'],
    forbidHosts: [],
  },
  {
    id: 'install-docker-linux', query: '如何在Linux上安装Docker', category: 'howto-service', language: 'mixed',
    topicTerms: ['docker'],
    goldHosts: ['docs.docker.com', 'runoob.com', 'csdn.net', 'aliyun.com', 'zhihu.com'],
    forbidHosts: [],
  },

  // ---- comparison: X 和 Y 区别 / vs ----
  {
    id: 'redis-memcached', query: 'Redis和Memcached区别', category: 'comparison', language: 'mixed',
    topicTerms: ['redis', 'memcached'],
    goldHosts: ['redis.io', 'memcached.org', 'runoob.com', 'csdn.net', 'zhihu.com'],
    forbidHosts: [],
  },
  {
    id: 'etf-fund', query: 'ETF和基金区别', category: 'comparison', language: 'mixed',
    topicTerms: ['etf', '基金'],
    goldHosts: ['eastmoney.com', 'sina.com.cn', 'zhihu.com', 'xueqiu.com', '10jqka.com.cn'],
    forbidHosts: ['iciba.com'],
  },
  {
    id: 'kaoyan-math', query: '考研数学一和数学二区别', category: 'comparison', language: 'zh',
    topicTerms: ['考研', '数学一', '数学二', '数一', '数二'],
    goldHosts: ['yz.chsi.com.cn', 'zhihu.com', 'kaoyan.com', 'eol.cn', 'xdf.cn'],
    forbidHosts: ['iciba.com'],
  },
  {
    id: 'k8s-pod-vs-deployment', query: 'kubernetes pod vs deployment', category: 'comparison', language: 'en',
    topicTerms: ['pod', 'deployment', 'kubernetes'],
    goldHosts: ['kubernetes.io', 'stackoverflow.com', 'baeldung.com', 'zhihu.com', 'csdn.net'],
    forbidHosts: [],
  },

  // ---- recency-data: 年份 / 时效 / 统计 / 当下实体 ----
  {
    id: 'spring-festival-2026', query: '2026年春节放假安排', category: 'recency-data', language: 'zh',
    topicTerms: ['春节', '放假'],
    goldHosts: ['gov.cn', 'xinhuanet.com', 'people.com.cn', 'chinanews.com.cn', 'baike.baidu.com'],
    forbidHosts: ['timeanddate.com', 'pitchfork.com'], year: 2026,
  },
  {
    id: 'worldcup-2026', query: '2026年世界杯举办城市', category: 'recency-data', language: 'zh',
    topicTerms: ['世界杯'],
    goldHosts: ['fifa.com', 'wikipedia.org', 'xinhuanet.com', 'people.com.cn', 'baike.baidu.com'],
    forbidHosts: ['timeanddate.com', 'pitchfork.com'], year: 2026,
  },
  {
    id: 'gdp-2025', query: '2025年中国GDP增长率', category: 'recency-data', language: 'zh',
    topicTerms: ['gdp', '国内生产总值'],
    goldHosts: ['stats.gov.cn', 'xinhuanet.com', 'people.com.cn', 'gov.cn', 'yicai.com'],
    forbidHosts: ['timeanddate.com'], year: 2025,
  },
  {
    id: 'news-2026-12', query: '2026年12月重要新闻', category: 'recency-data', language: 'zh',
    topicTerms: ['新闻', '时事'],
    goldHosts: ['xinhuanet.com', 'people.com.cn', 'chinanews.com.cn', 'thepaper.cn', 'sina.com.cn'],
    forbidHosts: ['timeanddate.com', 'pitchfork.com'], year: 2026,
  },
  {
    id: 'ronaldo-club', query: 'C罗现在效力哪个俱乐部', category: 'recency-data', language: 'zh',
    topicTerms: ['c罗', '罗纳尔多', '利雅得'],
    goldHosts: ['sina.com.cn', 'dongqiudi.com', 'espn.com', 'transfermarkt.com', 'baike.baidu.com'],
    forbidHosts: ['pitchfork.com', 'timeanddate.com'],
  },
  {
    id: 'budget-keyboard-2026', query: 'best budget mechanical keyboard 2026', category: 'recency-data', language: 'en',
    topicTerms: ['mechanical keyboard', 'keyboard'],
    goldHosts: ['rtings.com', 'reddit.com', 'techradar.com', 'wirecutter.com', 'tomsguide.com'],
    forbidHosts: ['pitchfork.com', 'timeanddate.com'], year: 2026,
  },

  // ---- life-services: 天气 / 健康 / 本地 / 法律 ----
  {
    id: 'weather-beijing', query: '明天北京天气', category: 'life-services', language: 'zh',
    topicTerms: ['北京', '天气'],
    goldHosts: ['weather.com.cn', 'tianqi.com', 'accuweather.com', 'qweather.com', 'msn.com'],
    forbidHosts: ['pitchfork.com'],
  },
  {
    id: 'hypertension-diet', query: '高血压饮食注意事项', category: 'life-services', language: 'zh',
    topicTerms: ['高血压', '饮食'],
    goldHosts: ['dxy.com', 'yiigle.com', 'mayoclinic.org', 'gov.cn', '39.net', 'zhihu.com'],
    forbidHosts: [],
  },
  {
    id: 'hangzhou-food', query: '杭州西湖附近美食推荐', category: 'life-services', language: 'zh',
    topicTerms: ['西湖', '美食', '杭州'],
    goldHosts: ['dianping.com', 'xiaohongshu.com', 'mafengwo.cn', 'ctrip.com', 'meituan.com'],
    forbidHosts: ['iciba.com'],
  },
  {
    id: 'labor-probation', query: '劳动合同试用期规定', category: 'life-services', language: 'zh',
    topicTerms: ['劳动合同', '试用期'],
    goldHosts: ['gov.cn', 'mohrss.gov.cn', 'pkulaw.com', 'zhihu.com', 'baike.baidu.com'],
    forbidHosts: ['iciba.com'],
  },

  // ---- site-constraint: 站点限定 ----
  {
    id: 'site-github-react', query: 'site:github.com react hooks', category: 'site-constraint', language: 'en',
    topicTerms: ['react', 'hooks'],
    goldHosts: ['github.com'],
    forbidHosts: [],
  },
  {
    id: 'site-zhihu-ml', query: 'site:zhihu.com 如何学习机器学习', category: 'site-constraint', language: 'zh',
    topicTerms: ['机器学习'],
    goldHosts: ['zhihu.com'],
    forbidHosts: [],
  },

  // ---- english: 英文 how-to / 定义 / 解释 ----
  {
    id: 'center-div-css', query: 'how to center a div in css', category: 'english', language: 'en',
    topicTerms: ['center', 'div', 'css'],
    goldHosts: ['stackoverflow.com', 'w3schools.com', 'developer.mozilla.org', 'css-tricks.com', 'freecodecamp.org'],
    forbidHosts: [],
  },
  {
    id: 'quantum-entanglement', query: 'what is quantum entanglement', category: 'english', language: 'en',
    topicTerms: ['quantum entanglement', 'entanglement'],
    goldHosts: ['wikipedia.org', 'britannica.com', 'physicsworld.com', 'stanford.edu', 'mit.edu'],
    forbidHosts: ['pitchfork.com'],
  },
  {
    id: 'mrna-vaccine', query: 'how does mRNA vaccine work', category: 'english', language: 'en',
    topicTerms: ['mrna', 'vaccine'],
    goldHosts: ['cdc.gov', 'who.int', 'mayoclinic.org', 'nature.com', 'nih.gov'],
    forbidHosts: ['pitchfork.com'],
  },

  // ---- mixed-code: 中英混合 / 长尾代码 ----
  {
    id: 'excel-mysql', query: 'Python读取Excel写入MySQL示例', category: 'mixed-code', language: 'mixed',
    topicTerms: ['python', 'excel', 'mysql'],
    goldHosts: ['csdn.net', 'cnblogs.com', 'stackoverflow.com', 'runoob.com', 'zhihu.com', 'github.com'],
    forbidHosts: [],
  },
  {
    id: 'fastapi-websocket', query: '用FastAPI写一个WebSocket服务', category: 'mixed-code', language: 'mixed',
    topicTerms: ['fastapi', 'websocket'],
    goldHosts: ['fastapi.tiangolo.com', 'csdn.net', 'zhihu.com', 'github.com', 'juejin.cn'],
    forbidHosts: [],
  },
  {
    id: 'crawler-douban', query: '用Python写一个爬虫抓取豆瓣电影', category: 'mixed-code', language: 'mixed',
    topicTerms: ['python', '爬虫', '豆瓣'],
    goldHosts: ['csdn.net', 'cnblogs.com', 'zhihu.com', 'github.com', 'runoob.com'],
    forbidHosts: [],
  },
]
