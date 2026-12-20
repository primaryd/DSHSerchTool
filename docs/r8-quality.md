# R8：360 双端点容错、Playwright 可选化与「替换内置 web_search」模式

日期：2026-12-20（UTC 11:20–12:40）
基线：`2082f65`（R7 合并后）→ 版本 `3.2.0`
代码改动：`index.js`、`cordis.patch.yml`、`package.json`、测试、README、本文件

## 1. 背景（用户反馈与复现）

用户在本机/受限网络环境报告了两个问题，并提出了模式调整：

1. **新版本装进宿主就起不来**：报错 `cannot get property "tools" without inject`。
2. **没有 Playwright 的机器上，搜索直接报错**（`cannot load playwright`）。
3. **模式调整**：不要在 DSH 里独立成 `lightpanda_search` Tool，而是**以 provider 方式替换 DSH 内置的 `web_search` / `web_fetch`**；并且用户反馈：当前 DSH 里装的搜索工具搜「历年CS Major冠军」比 GitHub 最新版质量更好。

复现结论：

- `apply()` 旧代码通过 `ctx.tools` / `ctx.get('tools')` 注册 `lightpanda_search`，但 `inject = ['web']` 没声明 `tools`。DSH 0.3.0-rc.3 的 Cordis 严格校验会直接抛 `cannot get property "tools" without inject`，插件无法启动。修复方式是**不再注册独立工具**，只作为 `web` 的 search/fetch provider 运行，与用户要求的模式一致。
- 旧代码的 `getLightpandaBrowser()` / `getEngineBrowser()` / `getChromiumBrowser()` 和 `runFetch()` 的浏览器腿会先调用 `loadChromium()`（加载 Playwright）。即使 HTTP 路径本来能返回结果，只要 Playwright 模块缺失就会先抛 `WEB_PROVIDER_ERROR: cannot load playwright`。
- 搜索质量问题来自 360 端点差异：旧插件（`dsh-web-search-playwright`）用桌面版 `https://www.so.com/s?q=` + 桌面 UA；新插件（`2082f65`）只用手机版 `https://m.so.com/s?q=` + 移动 UA。实测 2026-12-20 11:26 UTC：
  - `www.so.com/s?q=历年CS Major冠军` → `200`，509,759 B，`9` 个 `res-list`，可解析 3 条（分页 `pn=2` 另有 5 条）；
  - `m.so.com/s?q=...` → `302` 跳 `qcaptcha.so.com`（被限流）。
  因此新插件被迫回退 Bing，而 Bing 在该窗口把「历年CS Major冠军」答成了「历年」词典解释等跑偏结果；旧插件则直接拿到 3 条相关结果。

## 2. 改动

### 2.1 360 双端点容错 + 保留分页

- 常量/端点：`SO_MOBILE_URL = 'https://m.so.com/s?q='`、`SO_DESKTOP_URL = 'https://www.so.com/s?q='`、`SO_URL = SO_MOBILE_URL`；`soSearchUrl(query, page = 1, endpoint = 'mobile')`。
- 每个端点独立冷却：`soEndpoints = { mobile: { url, userAgent: SO_MOBILE_USER_AGENT, blockedUntil: 0 }, desktop: { url, userAgent: USER_AGENT, blockedUntil: 0 } }`，`soPreferredEndpoint` 记住上次成功的入口；`soEndpointOrder()` 让上次成功的入口优先，并跳过仍在冷却的入口。
- 新增 `fetchSoPageUnshared(query, page, deadline, signal)`：
  - 按 `soEndpointOrder()` 逐 host 尝试；某一 host 返回 `302 → qcaptcha` 或限流页时，**只冷却该 host**，换另一个 host 重试同一页；
  - 所有 host 都不可用且有 block 时才写 `engineBlockedUntil.set('so', ...)` 并抛 `WEB_SEARCH_BLOCKED`（让上层回退 Bing）；
  - 重试预算 `HTTP_FETCH_ATTEMPTS` 跨 host 共享，避免一个 host 被限流后又给另一个 host 一整份重试次数；
  - 分页时的 `soBudgetAvailable()` 与 `awaitSoRequestGap()` 逻辑保持不变；实测手机版限流、桌面版可用时，`pn=2` 仍可拿到第二页（3 + 5 = 8 条）。
- `fetchEnginePageUnshared` 顶部对 `engine === 'so'` 委托 `fetchSoPageUnshared`；`parseSoHtml` 原有的手机版/桌面版两套解析保持不变。
- 导出：`soEndpointOrder, soEndpoints, resetSoEndpoints, fetchSoPageUnshared, SO_DESKTOP_URL` 等，供单测与探针使用。

### 2.2 以 provider 模式替换 DSH 内置 `web_search` / `web_fetch`

- `apply()` 现在只注册 `lightpanda-search` 与 `lightpanda-article` 两个提供方（`available()` 只要求宿主 `fetch` 可用）；删除 `lightpanda_search` 工具注册与渲染代码，`apply` 不再访问 `ctx.tools` / `ctx.get`。`inject = ['web']` 保持不变，解决 `cannot get property "tools" without inject`。
- `cordis.patch.yml` 在插入插件本体之外，增加：

  ```yaml
  - id: web
    name: '@deepseek-ai/dsh-web'
    config:
      searchProvider: lightpanda-search
      fetchProvider: lightpanda-article
  ```

  因此启用插件后 AI 的 `web_search` / `web_fetch` 直接由本插件提供；与 `dsh-web-search-playwright` 二选一，避免两个插件同时 patch `web`。
- 安装说明与术语表同步更新（README「快速上手」/「这是什么」/「配置项」）。

### 2.3 Playwright 可选化（没有 Playwright 也能搜/抓）

- `PLAYWRIGHT_CANDIDATES`：如果设置了 `PLAYWRIGHT_MODULE`，只加载该路径（显式覆盖，便于无 Playwright 宿主/测试）；否则仍按原有顺序尝试 `~/.local/lib/node_modules/playwright`、`/root/DSH/playwright-tools/node_modules/playwright`、`playwright`。
- 新增：`loadPlaywrightOrNull()`、`loadChromiumOrNull()`、`browserAvailable()`、`browserUnavailableError()`、`loadChromiumOrNull` 等；无 Playwright 时给出清晰错误 `WEB_PROVIDER_ERROR: browser engine unavailable (Playwright is not installed on this host); HTTP search and fetch still work`。
- 所有浏览器获取函数（`getLightpandaBrowser` / `getEngineBrowser` / `getChromiumBrowser` / `attemptSearch`）不再默认调用 `loadChromium()`；`getChromiumBrowser` 在既无 `chromium` 又无测试 hook 时抛 `browserUnavailableError()`；由 `browserTestHooks` 提供的假浏览器不要求安装 Playwright。
- `attemptSearchAny`：HTTP 腿失败后若 `!browserAvailable()`，直接抛出 HTTP 的原始失败（或 `browserUnavailableError()`），不再徒劳尝试启动浏览器。
- `runFetch`：HTTP 腿返回的正文足够（或 4xx/5xx 错误页）时直接返回；正文太薄且 `!browserAvailable()` 时抛出 HTTP 侧原因（如 `WEB_FETCH_FAILED: only N chars over HTTP`），而不是 `cannot load playwright`；`WEB_FETCH_BLOCKED` 的 Chromium 兜底同样先判断 `browserAvailable()`。
- `cordis.patch.yml` 的默认 `browserEngine` 等配置不变；没有 Lightpanda/Playwright 时，纯 HTTP 搜索与静态页抓取不受影响。

### 2.4 测试

- 更新既有契约/单测：移除对独立工具 `lightpanda_search` 的断言；`test/qa-contract.test.mjs` 增加 `cordis.patch.yml` 契约测试（必须配置 `web.searchProvider/fetchProvider`，且不出现 `lightpanda_search`）。
- 新增 `test/unit-playwright-optional.test.mjs`：
  1. `__setBrowserTestHooks({ chromiumUnavailable: true })` 下 HTTP 搜索可用；`browserAvailable() === false`；`getChromiumBrowser()` 同步抛 `WEB_PROVIDER_ERROR` 且信息包含 `browser engine unavailable`；返回内容不含 `cannot load playwright`。
  2. 静态页 `runFetch` 走 HTTP 成功；薄页报 `WEB_FETCH_FAILED` 且信息包含 `chars over HTTP`、不含 `playwright`。
  3. 真实子进程设置 `PLAYWRIGHT_MODULE=/nonexistent/playwright-module`，用真实模块 + stub fetch 搜索，验证仍能返回结果，且浏览器 getter 报 `WEB_PROVIDER_ERROR: browser engine unavailable...`。
- `test/unit-mobile-so.test.mjs`：新增桌面版回退 + 两页分页测试（stub：`m.so.com → mso-blocked.html`，`www.so.com → so-www-cs-major.html / p2`，`bing → bing-cn.html`），断言 8 条、page-2 URL 保留、只冷却手机版 host、不触发引擎级冷却、下次优先桌面版；并把桌面版快照加入 `test/fixtures/so-www-cs-major.html`、`so-www-cs-major-p2.html`。
- `test/unit-r4-quality.test.mjs` 的 360 限流单测改为双 host 语义（qcaptcha/限流页现在会依次尝试手机版与桌面版，共两次请求）。

## 3. 验证

### 3.1 离线测试

| 场景 | 命令 | 结果 |
| --- | --- | --- |
| 常规全量 | `node --test test/*.test.mjs` | **389 tests / 369 pass / 0 fail / 20 todo**（约 19 s） |
| 无 Playwright 全量 | `PLAYWRIGHT_MODULE=/nonexistent/playwright-module node --test test/*.test.mjs` | **389 / 369 / 0 / 20**（与常规一致） |
| 新 360 回退/分页 | `node --test test/unit-mobile-so.test.mjs` | 5/5 pass（含桌面版回退，约 2.4 s） |
| Playwright 可选/无 Playwright | `node --test test/unit-playwright-optional.test.mjs` | 3/3 pass（含真实子进程） |
| 契约 + patch | `node --test test/qa-contract.test.mjs` | 全过（含 `cordis.patch.yml` 断言） |

### 3.2 真实网络对比（2026-12-20 12:21–12:22 UTC，清空独立缓存库）

| 查询 | 旧插件 `dsh-web-search-playwright` | 新版 `3.2.0`（本仓库） |
| --- | --- | --- |
| `历年CS Major冠军` | **3 条**（360，3.25 s；bilibili×2 + 今日头条，均相关） | **8 条**（360 桌面版两页，2.67 s；bilibili×4 + 今日头条 + 好看视频 + 特玩网 + 百度知道，均相关，摘要齐全） |
| `决策树 算法` | — | 8 条（360 716 ms，另有另一引擎补充；CSDN / 菜鸟 / 阿里云 / 腾讯云 / 清华社 / 知乎 / 百度百科，均相关） |

对比说明：在本窗口 `m.so.com` 被限流（302 qcaptcha），旧插件走 `www.so.com` 第一页拿 3 条；新版插件先试手机版失败后自动切到桌面版，并继续取 `pn=2` 拿到 5 条新结果，因此同查询 3 → 8 条。`2082f65`（修复前）在同查询上因手机版被限流回退 Bing，返回的是「历年」词典/知乎等跑偏结果。

### 3.3 DSH profile 切换（实际接管内置 `web_search`）

- `/root/.dsh/profiles/web/package.json`：`dependencies` 中 `@local/dsh-web-search-playwright` 替换为 `@local/dsh-web-search-lightpanda`（`link:/root/DSH/plugins/dsh-web-search-lightpanda`）；`dsh.profile.bundles` 同步替换。
- `/root/.dsh/profiles/web/node_modules/@local/`：新增 `dsh-web-search-lightpanda` 符号链接指向插件目录。
- 验证：`dsh --profile web --dump-config` 显示内置 `web` 配置为 `searchProvider: lightpanda-search` / `fetchProvider: lightpanda-article`，旧的 `dsh-web-search-playwright` 不再出现在 composed config 中。
- 正在运行的 DSH Web 进程（`dsh web ... --port 3081`，PID 153337，已运行 2 天）不会自动重载 bundles；**重启 DSH 或热重载插件后**新的 `web_search` 提供方生效。旧的 `dsh-web-search-playwright` 插件目录保留，便于回滚：把 profile 的依赖/bundles 换回即可。

## 4. 已知限制与后续

- **360 双入口都可能限流**：如果一个窗口里 `m.so.com` 和 `www.so.com` 都返回 302/限流页，中文查询仍回退 Bing；此时 Bing 的窗口质量决定结果（如「历年」被答成词典）。插件会在 `content` 里如实说明引擎与回退。
- **没有 Playwright 时无法抓取必须 JS 渲染的页面**：`runFetch` 会返回 HTTP 侧原因（薄页为 `WEB_FETCH_FAILED: only N chars over HTTP`），而不是尝试启动浏览器；需要渲染的页面请安装 Playwright 或 Lightpanda。
- **Lightpanda 仍是可选依赖**：使用浏览器腿时优先 Lightpanda，其次 Playwright Chromium；只走 HTTP 时不依赖两者。
- **真实 DSH 内的工具调用验证**：由于不想中断当前会话，本次通过 `--dump-config` 确认配置接管 + 直接用模块运行真实搜索；正式重启后的 `web_search` 工具调用建议在重启后跑一条「历年CS Major冠军」确认。
- **与 `dsh-web-search-playwright` 冲突**：两者都 patch `web` 配置，不能同时启用；profile 切换时需移除旧插件。

## 5. 复现命令

```sh
# 离线全量（含无 Playwright 模拟）
node --test test/*.test.mjs
PLAYWRIGHT_MODULE=/nonexistent/playwright-module node --test test/*.test.mjs

# 真实搜索对比（新插件）
cd /root/DSH/DSHSerchTool
rm -f /tmp/r8-probe.db* && WEB_SEARCH_CACHE_DB=/tmp/r8-probe.db node --input-type=module -e "
import { runSearch } from './index.js'
const r = await runSearch('历年CS Major冠军', 8, 30000)
console.log(r.sources.length, r.content.split('\n')[0])
"

# DSH profile 配置检查
dsh --profile web --dump-config | grep -n -A4 "id: web$"
```
