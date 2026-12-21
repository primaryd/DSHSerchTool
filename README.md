# dsh-web-search-lightpanda

[![CI](https://github.com/primaryd/DSHSerchTool/actions/workflows/ci.yml/badge.svg)](https://github.com/primaryd/DSHSerchTool/actions/workflows/ci.yml)

> 给 **DSH（DeepSeek Harness）** 用的本地联网搜索插件：不用申请搜索引擎 API Key，直接在本机搜网页、抓网页正文。搜索和抓正文优先走纯 HTTP（快、不启浏览器）；**没有 Playwright 也能正常搜索和抓静态页**，需要浏览器渲染时才使用可选的 [Lightpanda](https://github.com/lightpanda-io/browser) / Playwright Chromium 兜底。

## 这是什么

- **能搜索**：中文查询先试 360 手机版（`m.so.com`）；手机版被限流时自动换 360 桌面版（`www.so.com`），两个入口都不可用再换 Bing；英文查询直接走 Bing。拿到结果后整理成「标题 + 链接 + 摘要」，并自动去重、排序、过滤明显跑题的内容。R9 起，`Counter-Strike`、`Node.js`、`GPT-4` 这类**连字符/带点专名**会在请求前按别名表自动改写（`Counter-Strike Major` → `CSGO Major`），并在 `content` 里注明。R11 起，本地引擎为空或结果质量明显偏低时，会再用匿名 AnySearch 接口补一次，并过滤它返回的 Google/DuckDuckGo 二次跳转链接。
- **能抓正文**：给一个网址，它会提取网页正文。优先用纯 HTTP（快、不用启动浏览器）；页面需要浏览器渲染时再启用浏览器。
- **怎么接入 DSH**：作为 DSH 内置 `web` 服务的 `searchProvider` / `fetchProvider` 运行（provider id：`lightpanda-search`、`lightpanda-article`），**接管官方 `web_search` / `web_fetch`**，不再注册独立搜索工具。`inject` 只声明 `['web']`，不依赖 `tools` 服务；有 `tools` 服务时会额外注册一个 `search_alias` 别名管理工具（给模型补充/停用别名用），没有 `tools` 的宿主也能正常启动（此时只有种子别名生效）。
- **随时可关**：卸载或禁用本插件后，`web` 配置回落到 DSH 默认提供方。与 `dsh-web-search-playwright` **二选一安装**（两个插件都会 patch `web` 配置，同时启用会互相覆盖）。

> **当前真实情况先说清楚**：360 的两个入口是分别限流的——实测 2026-12-20 期间 `m.so.com` 被跳到验证码页，而 `www.so.com` 仍能正常返回结果；3.2.0 起手机版失败会自动改用桌面版并保留分页（`pn=2`），两个入口都失败才回退 Bing。Bing 自身在部分时间窗口也会对某些查询给出跑偏答案（原因和例子见「已知限制」）。插件不会伪造结果，遇到引擎异常会在回复里提示；没有 Playwright 时只用 HTTP，不会因为缺浏览器而拒绝搜索。

## 快速上手

1. 把插件装进当前 profile：`dsh plugin --profile web add link:/root/DSH/plugins/dsh-web-search-lightpanda`（或手工把 `@local/dsh-web-search-lightpanda` 写进 profile 的 `dependencies` 与 `dsh.profile.bundles`）。**先移除/禁用 `@local/dsh-web-search-playwright`**，否则两个插件会同时 patch `web`。
2. 插件自带的 `cordis.patch.yml` 已经把 `web.searchProvider` 指向 `lightpanda-search`、`web.fetchProvider` 指向 `lightpanda-article`，重启 DSH（或触发插件热更新）后 AI 的 `web_search` / `web_fetch` 就直接走本插件，无需额外设置。
3. 如果想手动切换：打开 DSH 的「设置 → 网页搜索与获取设置」，搜索提供方选 **Lightpanda local search (Bing / 360)**（`lightpanda-search`），抓取提供方选 **Lightpanda article text**（`lightpanda-article`）；也可以在 profile 的 `cordis.patch.yml` 里覆盖 `web` 配置。
4. （推荐）安装配套 Skill：`mkdir -p ~/.dsh/skills && cp -r skills/web-search-craft ~/.dsh/skills/`。它把「先短后长、官方站优先、抓不到时的动作」等判断型规则交给 agent，与插件同仓库维护；不装不影响搜索本身（见下方「配套 Skill」）。

## 配套 Skill：`web-search-craft`

插件的**确定性规则**（别名改写、问句改写、低置信提示、360 调度）在 `index.js` / `aliases.js` 里；**判断型规则**（什么时候该换写法、先短后长、哪些站抓不到、查不到时按什么顺序行动）在配套 Skill 里。两者是一体的，同仓库维护：

- 源文件：[`skills/web-search-craft/SKILL.md`](skills/web-search-craft/SKILL.md)
- 安装到 DSH 默认 Skill 目录：`mkdir -p ~/.dsh/skills && cp -r skills/web-search-craft ~/.dsh/skills/`
- 关系：插件负责「确定能自动做的」；Skill 负责「需要模型判断的」。R9 起 `Counter-Strike` / `Node.js` / `GPT-4` 等别名由插件自动改写，Skill 已注明看到「已按别名改写」就不要再手动重复；模型发现新的别名可用 `search_alias` 工具补充。
- 更新约定：改动别名表、工具名或错误提示时，同步更新 `skills/web-search-craft/SKILL.md` 和本 README；`test/skill-packaging.test.mjs` 会检查 Skill 与 `package.json` / README 的一致性。

## 先认识几个词（术语表）

| 词 / 缩写 | 通俗解释 |
| --- | --- |
| **DSH / DeepSeek Harness** | 运行这个插件的宿主应用（也就是你现在用的这个 AI 工具）。 |
| **Skill（技能）** | 给 AI 看的一份操作手册（`SKILL.md`）：模型在相关任务里加载它，按里面的经验规则改写查询、换站点、决定何时收手。本仓库在 `skills/web-search-craft/` 里自带一份搜索 Skill。 |
| **插件 / 提供方 / 工具** | 插件 = 装进 DSH 的能力包；提供方 = 把「搜索」或「抓正文」能力接进 DSH 的入口；工具 = AI 可以直接调用的函数（例如 DSH 内置的 `web_search` / `web_fetch`，它们背后调用提供方；本插件不再注册独立工具）。 |
| **别名（alias，R9）** | 把容易被搜索引擎拆坏的专名换成更稳的写法，例如 `Counter-Strike 2` → `CS2`、`Node.js` → `NodeJS`。来源分两种：插件内置的**种子表**（只读）和模型用 `search_alias` 工具补充的**模型别名**（先 `pending`，经成功验证后转 `active`，反复失败会自动 `disabled`）。 |
| **引擎（engine）** | 这里指 Bing 和 360 这两个搜索引擎。 |
| **Lightpanda** | 一个很轻量的「无头浏览器」——没有窗口界面、在后台运行，用来打开网页。插件默认用它。 |
| **Playwright / Chromium** | 另一套自动化浏览器组合；Chromium 是 Chrome 的开源内核。Lightpanda 不可用时用它保底。 |
| **CDP** | Chrome DevTools Protocol，浏览器对外提供的控制接口；插件通过它指挥 Lightpanda 打开页面。 |
| **360 手机版 / 桌面版** | 360 搜索的两个入口：手机版是 `m.so.com`（手机 UA，返回 `data-pcurl` 卡片），桌面版是 `www.so.com`（桌面 UA，返回 `li.res-list`）。两个入口的限流是分开的：插件默认先试手机版，被限流时改试桌面版，两个都不可用才回退 Bing。 |
| **限流 / 验证码（captcha）** | 搜索引擎觉得你请求太频繁，就把你重定向到验证码页面（例如 360 的 `302` 跳到 `qcaptcha.so.com`）。插件识别到后会停下来冷却，或改用 Bing。 |
| **302** | HTTP 重定向状态码，意思是「你去另一个地址」。360 限流时就会 302 跳到验证码页。 |
| **回退 / 降级（fallback）** | 首选方案不行时自动改用备用方案，例如 360 → Bing、Lightpanda → Chromium。 |
| **AnySearch** | 匿名第三方搜索接口，R11 起在本地 360/Bing 为空或结果明显低质时作为最后补位；不替代主链路，也不保证始终可用。 |
| **解析 / 抽取** | 从搜索引擎结果页或网页的 HTML 里，把标题、链接、摘要、正文这些有用内容挑出来。 |
| **缓存 / TTL / LRU** | 缓存 = 把抓过的页面存一份，下次直接用；TTL = 缓存多久算过期（页面缓存是 8 分钟）；LRU = 缓存满了先删「最久没被用过」的。 |
| **单飞（single-flight）** | 同一时刻有多个相同请求时，只真正发一次，其他请求等这一次的结果，避免重复抓取。 |
| **条件请求（ETag / Last-Modified / 304）** | 再次抓同一篇文章时，先问服务器「内容变了吗」；没变就返回 `304`，插件直接复用本地缓存，不重新下载。 |
| **SSRF / 私有网段** | SSRF = 被诱导去访问不该访问的地址（如内网、本机）。插件只允许公网 `http(s)` 地址，并拦截内网、回环等地址。 |
| **`site:` / `filetype:`** | 搜索语法：`site:github.com xxx` 表示只在某网站内搜；`filetype:pdf xxx` 表示限定文件类型。 |
| **跑题 / 闸门（gate）** | 「闸门」是一组过滤规则，用来拦掉和查询主题明显无关的结果、纯词条/歌曲页、只命中日期不命中主题的年份页等。 |
| **on-topic@5** | 前 5 条结果里，和查询主题相关的占比（越高越好）。 |
| **goldHit@3** | 前 3 条里有没有命中「标准答案网站」（gold = 预先标好的目标站点），命中比例越高越好。 |
| **NDCG@5** | 一种排序质量打分（0~1，越接近 1 越好），会考虑「该排在前面的是不是真的排在前面」。 |
| **precision / recall** | 精确率 = 返回的结果里有多少是对的；召回率 = 该找到的结果找到了多少。 |
| **RRF / BM25** | 两种常用的排序算法：RRF 把多路结果的名次综合成一个分数；BM25 按关键词在标题/摘要里出现的频率和稀有程度打分。 |
| **fixture / 契约测试 / todo / CI** | fixture = 固定的测试数据（如一批查询和标准答案）；契约测试 = 检查接口行为是否符合约定的测试；todo = 已知但还没修的问题，测试里先记一笔（不算失败）；CI = 每次改代码自动跑的测试（GitHub Actions）。 |
| **HMR** | 热更新：改插件配置后立即重新加载，不用重启 DSH。 |
| **R2 ~ R9** | 第 2~9 轮迭代（Round）。每轮的详细记录在 `docs/` 里。 |

## 环境与依赖

- **Node.js 20+**（`package.json` 里声明 `engines.node >= 20`），不需要安装任何额外的 npm 包。
- 搜索和抓正文**默认走纯 HTTP**，只用 Node 自带的 `fetch`，不需要浏览器。
- 缓存：Node 22.5+ 使用内置的 `node:sqlite` 把缓存写到磁盘；更早的 Node 会自动改用内存缓存，功能不受影响。
- 可选：[Lightpanda](https://github.com/lightpanda-io/browser) 可执行文件（默认 `/usr/local/bin/lightpanda`，可用 `LIGHTPANDA_BIN`、配置项 `lightpandaBin` 或 `lightpandaCdpUrl` 修改）。只有页面需要浏览器渲染或过验证码时才会用到，没有它也不影响插件注册和大部分搜索。
- 可选：Playwright + Chromium，作为 Lightpanda 失败/受限时的浏览器保底（通过 `PLAYWRIGHT_MODULE` 或标准 `node_modules` 查找）。**不装 Playwright 也能正常注册、搜索和抓静态页**：缺少它时插件会跳过浏览器路径，并在返回内容/错误码里说明原因（不会再报 `cannot load playwright`）；`PLAYWRIGHT_MODULE` 设为不存在的路径可显式模拟无 Playwright 环境。
- 缓存文件默认在 `~/.cache/dsh-web-search-lightpanda/pages.db`，可用环境变量 `WEB_SEARCH_CACHE_DB` 换位置。
- 模型别名库默认在 `~/.local/share/dsh-web-search-lightpanda/aliases.db`（`node:sqlite` 不可用或库损坏时自动退化为进程内存，种子仍生效），可用 `WEB_SEARCH_ALIAS_DB` 换位置。

## 配置项

插件的 `cordis.patch.yml` 负责两件事：插入插件本体，并把内置 `web` 配置改为 `searchProvider: lightpanda-search` / `fetchProvider: lightpanda-article`（因此与 `dsh-web-search-playwright` 二选一）。下面的插件配置可以按需调整；填错会自动夹回安全范围，每次加载或热更新都会重新校验，旧的连接地址和冷却状态不会残留。

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `browserEngine` | `lightpanda` | 浏览器保底用哪个：`lightpanda` 或 `chromium`；其他值按 `lightpanda` 处理。 |
| `lightpandaCdpUrl` | `http://127.0.0.1:9222/` | Lightpanda 的控制地址，只接受带端口的 `http(s)` 地址。 |
| `lightpandaPort` | 未设置 | 1–65535；不想写完整地址时，可用端口自动拼出 CDP 地址。 |
| `lightpandaBin` | `LIGHTPANDA_BIN` 或 `/usr/local/bin/lightpanda` | Lightpanda 可执行文件路径。 |
| `lightpandaAutoStart` | `true` | 检测到 Lightpanda 没在运行时，自动把它拉起来。 |
| `lightpandaFailThreshold` | `3` | 连续失败多少次后改用 Chromium（1–100）。 |
| `lightpandaCooldownMs` | `600000`（10 分钟） | 降级后等多久再重试 Lightpanda（0–3600000 毫秒）。 |
| `timeoutMs` | `30000` | 一次搜索最多等多久（1000–120000 毫秒）。 |
| `fetchTimeoutMs` | `30000` | 一次抓正文最多等多久（1000–120000 毫秒）。 |
| `maxConcurrency` | `4` | 最多同时跑几个搜索（1–16）。 |
| `idleMs` | `300000`（5 分钟） | 浏览器空闲多久后自动关闭（0–3600000 毫秒）。 |
| `anysearchFallback` | `true` | 本地引擎为空或结果质量明显偏低时，是否用匿名 AnySearch 接口补一次；设为 `false` 即完全恢复旧行为。 |

- 单次搜索的 `maxResults` 会被限制在 1–20，默认 8；超出会截断并标记 `truncated: true`。
- 返回的来源字段只有 `url`、`title`、`snippet`、`summary`、`publishedAt` 这几个；另外结果顶部可能带 `truncated` 标记。
- Lightpanda 和 Chromium 各自独立管理：一个失败不会误关另一个正在工作的浏览器。

## 搜索和抓正文是怎么工作的

### 搜索

- **先试 360 手机版，再换桌面版，最后换 Bing**：中文查询默认走 360 手机版（`m.so.com`）；手机版被限流（302 到验证码页或返回限流页）时，只冷却手机版入口并立刻改用 360 桌面版（`www.so.com`）重试同一页；两个入口都不可用才回退 Bing。英文查询直接走 Bing。
- **质量回退（R11）**：本地引擎都为空、退化改写仍失败、或结果明显低质（空/主题词覆盖不足/大量重复/垃圾域名）时，额外调用一次 AnySearch；只有候选质量明显更好才替换，当前结果只是偏少时最多融合几行，不覆盖健康结果。AnySearch 超时 12 秒，429 后冷却 5 分钟，失败时保持原有结果或错误。
- **360 限速保护**：手机版与桌面版各自独立冷却（默认约 1.2 秒请求间隔、90 秒内最多 3 次、连续被限流从 60 秒起步指数退避）；单 host 被限流不会把整个 360 引擎打入冷却；360 健康时最多翻 2 页（`pn=2`），分页也受 90 秒健康预算约束。
- **没有 Playwright 也能工作**：HTTP 搜索与静态页抓取不依赖任何浏览器；需要浏览器腿而宿主机没有 Playwright 时，插件会跳过浏览器并用 HTTP 侧的原因返回结果/错误，不再报 `cannot load playwright`。
- **结果整理**：标准化 → 去重 → 排序（RRF/BM25/质量因素）→ 过滤跑题 → 按需处理年份和 `site:`。
- **查询别名（R9）**：请求发出前把连字符/带点专名换成更稳的写法，例如 `Counter-Strike Major 2026` → `CSGO Major 2026`、`GPT-4` → `GPT4`、`Vue.js` → `Vue3`；`site:` 等运算符、引号短语、以及 `C++` 这类不能去符号的写法保持原样。已内置 10 条种子规则（`Counter-Strike 2`、`Counter-Strike`、`CS:GO`、`GPT-4o`、`GPT-4`、`Node.js`、`Vue.js`、`Next.js`、`React.js`、`Three.js`）；模型若验证出新的别名，可用 `search_alias` 工具写入（`add/list/disable/enable`，需填 `evidence`，新别名默认 `pending`，健康回答一次转 `active`，连续失败自动停用）。改写后 `content` 会显示「已按别名改写为「…」」。
- **英文退化重试**：引擎把英文查询「塌缩」成第一个通用词时（比如把 `python asyncio timeout` 当成 `python`），插件会去掉首词重试一次；只有重试结果更贴合原查询时才采用，并在 `content` 里说明改写过、结果是否仍存疑。
- **`site:` 约束**：如果引擎自己忽略了 `site:`，插件没法真的限定站点；这时会返回完整结果，并在 `content` 里明确提醒「约束没有被满足」，而不是只留 1 条敷衍。
- **年份查询**：`2026 最新 AI 模型` 这类查询会剥离裸年份，并丢掉「只命中 2026 这个数字、不命中主题」的行（保留至少 2 条时才生效），避免把日历/放假页当成答案。
- **不伪造结果**：遇到引擎整体异常（360 被限流、英文答案明显退化等）会在 `content` 里提示；空查询会报错 `WEB_INVALID_QUERY`；没有浏览器可用时不会把浏览器错误伪装成搜索结果。

### 抓正文

- 只允许 `http` / `https` 链接；拒绝带用户名密码的地址；拒绝内网、本机、回环、保留网段；重定向每一跳都检查，最多 5 次。
- 优先直接 HTTP 抓取（快）；只有正文太少或页面像需要 JS 渲染时，才升级到浏览器。
- 4xx / 5xx（内容类型受支持时）会作为「结果」返回（带状态码），不抛错、也不再启动浏览器；不支持的内容类型会报 `WEB_FETCH_FAILED`。
- 成功的结果带 `finalUrl`（重定向后的最终地址）和 `truncated`（内容是否被截断）。
- 响应有内容类型白名单、字符集探测、`Content-Length` 和流式大小上限，并会识别拦截页；Playwright 的原始报错不会直接泄露给用户。
- **缓存与并发**：页面缓存 8 分钟；正文支持条件请求和 304 复用；LRU 淘汰；相同请求单飞合并；SQLite 写入合并并定期清理。缓存库路径可用 `WEB_SEARCH_CACHE_DB` 指定。

### 错误码

| 错误码 | 含义 |
| --- | --- |
| `WEB_SEARCH_TIMEOUT` | 搜索超时。 |
| `WEB_SEARCH_CANCELLED` | 调用方取消了搜索。 |
| `WEB_SEARCH_BLOCKED` | 被搜索引擎拦截/限流（例如跳到验证码页）。 |
| `WEB_SEARCH_FAILED` | 其他搜索失败。 |
| `WEB_FETCH_TIMEOUT` | 抓正文超时。 |
| `WEB_FETCH_BLOCKED` | 目标站点拦截了抓取。 |
| `WEB_FETCH_TOO_LARGE` | 页面内容超过大小上限。 |
| `WEB_FETCH_FAILED` | 其他抓取失败（网络、内容类型等）。 |
| `WEB_INVALID_QUERY` | 查询为空或非法。 |
| `WEB_INVALID_URL` | 网址非法，或指向内网/本机等不允许的地址。 |

## 各轮迭代做了什么

| 轮次 | 主要改动 | 效果（简版） | 详细记录 |
| --- | --- | --- | --- |
| **R2** | 360 手机版入口、年份查询处理、排名融合、相关性过滤、缓存/并发/安全加固、抓取增强、测试与基准 | 离线排序 NDCG@5 0.9122 → 0.9205 | [docs/r2-quality-report.md](docs/r2-quality-report.md) |
| **R3** | 排名调优、相关性闸门增强、英文退化警告、抓取连接重试、CI 与离线测试 | NDCG@5 0.9205 → 0.9313；top3 精确率 0.8542 → 0.8750；闸门精确率 0.9444 → 1.0000 | [docs/r3-report.md](docs/r3-report.md) |
| **R4** | 47 条质量评测集；360 健康窗口调度与分页、限流快速失败 | 47 条基线：前 5 条相关率 92.34%、标准站点命中率 70.21%；360 被限流时同一查询 1570ms → 1272ms | [docs/r4-eval-suite.md](docs/r4-eval-suite.md)、[docs/r4-quality.md](docs/r4-quality.md) |
| **R5** | 英文去首词重试、`site:` 约束松弛、中文单字连接词不再当主题 | 47 条集：前 5 条相关率 92.34% → **94.04%**；标准站点命中率 70.21%（持平）；独立站点数 4.94 → 5.36 | [docs/r5-quality.md](docs/r5-quality.md) |
| **R6** | 全新 31 条测试集（8 类句式/领域）+ 现场实测（不改代码） | 前 5 条相关率 **58.71%**、标准站点命中率 **51.61%**；主因是 360 限流 + Bing 当前窗口退化；附改进建议 | [docs/r6-quality-report.md](docs/r6-quality-report.md) |
| **R7** | 评测口径修正（on-topic 需具体主题词、gold 拆域名/内容、canary、低置信/噪声/延迟）；R7 24 条定向探针集；问句改写、诚实低置信提示、3 条 off-topic 样本、无操作重建保护、英文词条低置信保留 | R7 定向集 on-topic@5 0% → **20.83%**（恢复 5/24）；R6 49.03% → **65.6%**；R4（新口径）89.36% → **91.49%**；噪声 8→4（R4）/6→2（R6）/8→2（R7） | [docs/r7-quality.md](docs/r7-quality.md)、[docs/r7-eval.md](docs/r7-eval.md) |
| **R8** | 360 双端点容错（手机版限流自动切桌面版，保留 `pn=2` 分页）；改为 provider 模式替换内置 `web_search`/`web_fetch`（不再独立 Tool，修复 `tools` inject 启动错误）；Playwright 可选化（无 Playwright 也能纯 HTTP 搜索/抓静态页）；契约与无 Playwright 回归测试 | 同窗口对比旧插件：「历年CS Major冠军」**3 条 → 8 条**；全量测试 **389 条 / 369 通过 / 0 失败 / 20 todo**；`PLAYWRIGHT_MODULE=/nonexistent` 下同样 369 通过；profile 已切到本插件 | [docs/r8-quality.md](docs/r8-quality.md) |
| **R9** | 把 `web-search-craft` skill 的「连字符/带点专名」别名规则内化：10 条种子别名自动改写；`search_alias` 工具让模型补充/停用别名（`pending→active→disabled` 生命周期、校验与频控）；SQLite/内存回退；`site:`/运算符安全；README/测试同步 | 同窗口 Bing 直连：`Counter-Strike Major 历届冠军` 词典页 → `CSGO Major 历届冠军` 官方/百科页；`Counter-Strike Major winners` 同样救回；`Node.js 安装` 无回归；全量测试 **394 条 / 374 通过 / 0 失败 / 20 todo** | [docs/r9-aliases.md](docs/r9-aliases.md) |
| **R10** | 把配套搜索 Skill `web-search-craft` 收进插件仓库（`skills/web-search-craft/SKILL.md`），README/术语表/文档索引/打包清单/契约测试同步；版本 3.3.1 | Skill 与插件同仓库维护、可一键安装；`package.json` 的 `files` 含 `skills`；全量测试 **397 条 / 377 通过 / 0 失败 / 20 todo** | [docs/r10-skill.md](docs/r10-skill.md) |
| **R11** | 借鉴 `dsh-free-search`：匿名 AnySearch 质量回退、结果质量门控、relay 链接过滤；子代理热点优化（别名组合匹配与缓存、prepared statements、结果归一化、实体解码快路径、共用标题去重器）；主模型 review 补充 `PRAGMA data_version` 跨连接校验与回归测试 | `DDDMUC dsh-free-search github` 不再只有跑偏的 Bing 结果；确定性冷启动约 1.8×，360 解析约 1.7×，去重约 2.0×，质量评估约 1.5×，别名改写约 4.9×；全量测试 **404 条 / 384 通过 / 0 失败 / 20 todo** | [docs/r11-anysearch.md](docs/r11-anysearch.md) |
| **R12** | 相关性判定不再把「如何 / 怎么 / 为什么 / 什么」等中文问句框架词当作主题词；只影响主题匹配和过滤，不改实际发送给引擎的 query；新增问句框架回归测试 | 修复「如何在Linux上安装Docker」混入 Sohu 跑题结果的漏洞，实测 7 条结果均与 Docker 相关；全量测试 **408 条 / 388 通过 / 0 失败 / 20 todo** | [docs/r12-question-frames.md](docs/r12-question-frames.md) |

> R4/R5 的 47 条集和 R6 的 31 条集**不是同一套题**，而且 Bing 在不同时间窗口的表现差别很大，所以 92%/94% 和 58.7% 不能直接当成「代码变差了」来比较。
> R7 起口径更严（on-topic 必须命中具体主题词，gold 域名本身不算 on-topic），R4/R6 的旧数字不能与新口径直接比：
> 同一份 R4 代码在新口径下是 89.36%，R6 是 49.03%，R7 实现后在 09:43–09:5x UTC 的同窗口 A/B 中为 91.49%/65.6%。

## 已知限制

- **360 被限流**：受限网络下 `m.so.com` / `www.so.com` 都可能返回 302 跳到 `qcaptcha.so.com` 或限流页；两个入口的限流是分开的（2026-12-20 实测手机版被限流时桌面版仍可用）。R8 起手机版失败只冷却该入口并立即改用桌面版，桌面版也失败才回退 Bing；分页收益已在 2026-12-20 实测（同一查询 3 + 5 = 8 条，见 [docs/r8-quality.md](docs/r8-quality.md)）。若两个入口同时被限流，中文查询仍由 Bing 窗口决定质量。
- **没有 Playwright / Lightpanda**：只走 HTTP 时不受影响；必须 JS 渲染的页面无法抓取，`runFetch` 会返回 HTTP 侧原因（薄页为 `WEB_FETCH_FAILED: only N chars over HTTP`），不会尝试启动浏览器。
- **与 `dsh-web-search-playwright` 二选一**：两者都会在 `cordis.patch.yml` 里 patch 内置 `web` 配置（`searchProvider` / `fetchProvider`），同时启用会互相覆盖；切换时需在 profile 的 `dependencies` 与 `dsh.profile.bundles` 里替换。
- **混合/问句查询**：R7 起对「引擎把问句当主题」的退化答案做一次定向改写（如 `如何用 Python 实现决策树` → `Python 决策树`、`为什么高铁没有安全带` → `高铁为什么没有安全带`），仅当答案退化时触发、且被原查询主题词验收；R4 的 `mixed-howto-python-dt` 因此 0%→100%。但 360 限流时时间敏感（2026 世界杯/新闻/经济）和多锚点（`Redis 和 Memcached 区别`）仍会失败或只命中一个锚点；比较类暂无模板。
- **英文查询**：R3 做退化检测与警告；R5 增加「去掉首个通用词重试一次」；R7 增加英文问句模板（`how does X work` → `X` 等），并把英文词条（word-lookup）低置信判定保留在通用路径里。2 个内容词的英文查询（如 `quantum entanglement`）仍可能不触发退化判定；强退化窗口下改写也救不回，仍会标低置信。
- **引擎本身会波动**：R6 直连 Bing 验证过，有些坏结果是 Bing 返回的（首词坍缩、通用词、甚至无关内容），不全是插件解析的问题；建议对比前后效果时在同一条查询上连续 A/B 几次。
- **整条回答跑题**：R7 起当过滤后一条 on-topic 都不剩时，返回引擎头部 3 条样本并附低置信提示（`（引擎可能未命中查询关键词，结果仅供参考，请谨慎参考）`），不再把整表伪装成答案；但 `site:` 被忽略、多锚点只中一个等场景仍可能返回偏题结果，只是会明确提示。
- **`site:` 约束**：引擎忽略 `site:` 时客户端无法强制，R5 起不再把 8 条塌缩成 1 条，而是返回完整结果并明确提示约束未满足；R7 增加低置信提示，但没有真正恢复站点约束，因此 `site:` 类查询的标准站点命中率仍偏低（见 [docs/r7-eval.md](docs/r7-eval.md) §5.2）。
- **真实网络/浏览器测试不进 CI**：`scripts/bench.mjs`、`scripts/live-probes.mjs`、`test/live-probe.mjs` 需要外网和 Lightpanda，保持手动执行。
- **别名只解决「专名被拆词」**：只对含 `-` / `.` / `:` 的专名生效；中文别名、纯缩写（`AI`/`CS`）、不能改符号的写法（`C++`）不处理。它不能解决「词太多/太宽」的问题：`CSGO Major winners` 仍可能返回官网首页而不是历届冠军列表，`历届/历届冠军` 类噪音词仍需 agent 按 `web-search-craft` 的铁律二处理。种子表固定只读，模型别名按成功/失败计数自动停用；`search_alias` 工具和新的种子表都需要 DSH 重新加载插件（或重启）后才会生效。

## 测试与基准

测试套件完全离线：`fetch`、DNS 和浏览器都通过「接缝」打桩，不需要外网、Lightpanda 或 Playwright。当前 Node 24 下：**397 条测试 / 377 通过 / 0 失败 / 20 todo**（todo 是已知未修问题的标记，不算失败）；把 Playwright 显式指向不存在路径跑全量也是 **377 通过 / 0 失败**。

```sh
# 离线全量测试（当前约 19 秒）
npm test

# 模拟宿主机没有 Playwright（全量测试仍应 0 失败）
PLAYWRIGHT_MODULE=/nonexistent/playwright-module npm test

# 一键复现 CI（逐步显示 pass/fail 和耗时）
npm run test:ci

# 同上，并在无网络命名空间（unshare -n）中再跑一遍，证明不依赖网络
npm run test:offline

# 确定性的缓存/单飞基准（mock fetch，输出 JSON）
npm run bench:offline

# 真实网络搜索/抓取基准（每次使用临时缓存库，结果写入 bench-results/）
node scripts/bench.mjs
node scripts/bench.mjs --queries "决策树 算法" "北京天气"
node scripts/bench.mjs --offline

# 搜索质量评测：R4（47 条）、R6（31 条）与 R7（24 条定向集，新口径）
node scripts/quality-eval-r4.mjs
node scripts/r6-fresh-eval.mjs
node scripts/r7-eval.mjs --fixture test/fixtures/quality-queries-r7.mjs --out /tmp/r7.json --delay 4500
```

真实环境的实测记录、评测方法与原始数据见下方文档索引。

## 文档索引

| 文档 | 内容 |
| --- | --- |
| [docs/iteration-report.md](docs/iteration-report.md) | R1 迭代总报告与实测 |
| [docs/benchmark-baseline.md](docs/benchmark-baseline.md) | 基准数据与性能说明 |
| [docs/quality-probes.md](docs/quality-probes.md) | 天气/词条解析的现场探针记录 |
| [docs/r2-quality-report.md](docs/r2-quality-report.md) | R2 质量、排序、抓取实测 |
| [docs/r3-report.md](docs/r3-report.md) | R3 总览与真实实测表 |
| [docs/r3-rank-tuning.md](docs/r3-rank-tuning.md) / [docs/r3-gate.md](docs/r3-gate.md) / [docs/r3-engine.md](docs/r3-engine.md) / [docs/r3-extraction.md](docs/r3-extraction.md) | R3 排名调优 / 相关性闸门 / 英文退化检测 / 正文抓取 |
| [docs/r3-qa.md](docs/r3-qa.md) | R3 测试、CI 矩阵与 todo 结论 |
| [docs/r3-query-rewrite.md](docs/r3-query-rewrite.md) | R3 未采纳的查询改写实验记录 |
| [docs/r4-eval-suite.md](docs/r4-eval-suite.md) | R4 47 条质量评测集、评分方法与基线 |
| [docs/r4-quality.md](docs/r4-quality.md) | R4 360 健康窗口调度与分页 |
| [docs/r5-quality.md](docs/r5-quality.md) | R5 英文退化重试、`site:` 松弛、单字连接词 |
| [docs/r6-quality-report.md](docs/r6-quality-report.md) | R6 全新 31 条测试集实测、直连证据与归因 |
| [docs/r6-eval.json](docs/r6-eval.json) | R6 逐条原始结果（top5、耗时、状态、指标） |
| [docs/r7-quality.md](docs/r7-quality.md) | R7 问句改写、诚实低置信提示、无操作重建保护与测试 |
| [docs/r7-eval.md](docs/r7-eval.md) | R7 新口径、24 条定向探针集、基线/同窗口 A/B 与归因 |
| [docs/r7-eval-baseline-r4.json](docs/r7-eval-baseline-r4.json) / [r6](docs/r7-eval-baseline-r6.json) / [r7](docs/r7-eval-baseline-r7.json) | 新口径基线逐条数据 |
| [docs/r7-eval-post-r4.json](docs/r7-eval-post-r4.json) / [r6](docs/r7-eval-post-r6.json) / [r7](docs/r7-eval-post-r7.json) | R7 实现后同窗口 A/B 逐条数据 |
| [docs/r8-quality.md](docs/r8-quality.md) | R8 360 双端点容错、Playwright 可选化、provider 模式替换内置 `web_search` 与实测对比 |
| [docs/r9-aliases.md](docs/r9-aliases.md) | R9 专名别名内化：种子表、`search_alias` 工具、生命周期与同窗口实测 |
| [docs/r10-skill.md](docs/r10-skill.md) | R10 把 `web-search-craft` Skill 收进插件仓库：位置、安装、与插件的关系、一致性测试 |
| [docs/r11-anysearch.md](docs/r11-anysearch.md) | R11 AnySearch 质量回退、relay 过滤与子代理性能优化 |
| [docs/r12-question-frames.md](docs/r12-question-frames.md) | R12 中文问句框架词与主题相关性判定修复 |
| [skills/web-search-craft/SKILL.md](skills/web-search-craft/SKILL.md) | 配套搜索 Skill 源文件（安装到 `~/.dsh/skills/web-search-craft/`） |
| [docs/releases/README.md](docs/releases/README.md) | Release 发布方案：选定版本、理由、正文与发布脚本 |
