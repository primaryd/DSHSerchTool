# v3.2.0 (round-8) — Provider 模式接管 web_search / web_fetch、360 双端点、Playwright 可选化

- **Tag**：`round-8`
- **版本**：`3.2.0`
- **日期**：2026-12-20
- **文档**：[docs/r8-quality.md](https://github.com/primaryd/DSHSerchTool/blob/round-8/docs/r8-quality.md)
- **Full Changelog**：https://github.com/primaryd/DSHSerchTool/compare/round-7...round-8

## 为什么选这个版本作为 Release

Round 8 修的是「装不上、用不了」的硬问题，并改变了与 DSH 的集成方式，是**必升级版本**：

1. **装进宿主起不来**：旧 `apply()` 通过 `ctx.tools` / `ctx.get('tools')` 注册独立的 `lightpanda_search` 工具，但 `inject` 只声明了 `['web']`；DSH 0.3.0-rc.3 的 Cordis 严格校验直接抛 `cannot get property "tools" without inject`，插件无法启动。
2. **没有 Playwright 的机器搜索直接报错**：旧代码的浏览器获取函数（`getLightpandaBrowser` / `getEngineBrowser` / `getChromiumBrowser`）与 `runFetch` 的浏览器腿会先调用 `loadChromium()`，即使 HTTP 路径本来可以返回结果，也会先抛 `WEB_PROVIDER_ERROR: cannot load playwright`。
3. **模式调整**：用户要求不要在 DSH 里独立成 Tool，而是以 provider 方式替换内置 `web_search` / `web_fetch`；R8 照此实现，不再注册独立搜索工具。
4. **质量回归修复**：旧插件用桌面版 `www.so.com`，新插件只用手机版 `m.so.com`；手机版被限流时，`历年CS Major冠军` 回退 Bing 得到「历年」词典页，旧插件反而有 3 条相关结果。R8 的双端点容错让手机版限流时自动切桌面版并保留 `pn=2` 分页，同查询达到 8 条（旧插件 3 条 → 新版 8 条）。

所以：**正在使用 1.0.0 系列（round-2 ~ round-7）的用户应升级到本版本或更新**。

## 主要变化

### 以 provider 模式替换内置 web_search / web_fetch

- `apply()` 只注册 `lightpanda-search` 与 `lightpanda-article` 两个提供方；`available()` 只要求宿主 `fetch` 可用；
- 删除 `lightpanda_search` 工具注册与渲染代码，`apply` 不再访问 `ctx.tools` / `ctx.get`；`inject = ['web']` 保持不变，解决 `cannot get property "tools" without inject`；
- `cordis.patch.yml` 在插入插件本体之外增加 `web` 配置：`searchProvider: lightpanda-search`、`fetchProvider: lightpanda-article`，启用后内置 `web_search` / `web_fetch` 由本插件提供；
- 与 `dsh-web-search-playwright` **二选一**（两者都会 patch `web`，不能同时启用）。

### 360 双端点容错 + 保留分页

- 端点：`SO_MOBILE_URL = https://m.so.com/s?q=`、`SO_DESKTOP_URL = https://www.so.com/s?q=`；`soSearchUrl(query, page, endpoint)`；
- 每个端点独立冷却：`soEndpoints = { mobile, desktop }`，`soPreferredEndpoint` 记住上次成功的入口，`soEndpointOrder()` 让上次成功的入口优先、跳过仍在冷却的入口；
- 新增 `fetchSoPageUnshared(query, page, deadline, signal)`：按 host 顺序尝试；某 host 返回 `302 → qcaptcha` 或限流页只冷却该 host，换另一个 host 重试同一页；所有 host 都不可用才写引擎级冷却并回退 Bing；重试预算跨 host 共享；
- 分页逻辑与预算保持不变：实测手机版限流、桌面版可用时，`pn=2` 仍可拿到第二页（3 + 5 = 8 条）。

### Playwright 可选化（没有 Playwright 也能搜/抓）

- `PLAYWRIGHT_MODULE` 若设置则只加载该路径；新增 `loadPlaywrightOrNull()`、`loadChromiumOrNull()`、`browserAvailable()`、`browserUnavailableError()`；
- 所有浏览器获取函数不再默认 `loadChromium()`；无 Playwright 时给出清晰错误 `WEB_PROVIDER_ERROR: browser engine unavailable (Playwright is not installed on this host); HTTP search and fetch still work`；
- `attemptSearchAny`：HTTP 腿失败后若浏览器不可用，直接抛 HTTP 原始失败，不再徒劳尝试启动浏览器；
- `runFetch`：HTTP 正文足够（或 4xx/5xx 错误页）时直接返回；正文太薄且无浏览器时抛 HTTP 侧原因（如 `WEB_FETCH_FAILED: only N chars over HTTP`），不再报 `cannot load playwright`；`WEB_FETCH_BLOCKED` 的 Chromium 兜底也先判断 `browserAvailable()`；
- Lightpanda 仍是可选依赖；纯 HTTP 搜索与静态页抓取不依赖两者。

## 验证

- 全量测试：**389 tests / 369 pass / 0 fail / 20 todo**（约 19s）。
- 无 Playwright 全量：`PLAYWRIGHT_MODULE=/nonexistent/playwright-module node --test test/*.test.mjs` → **389 / 369 / 0 / 20**（与常规一致）。
- 新测试：`test/unit-playwright-optional.test.mjs`（HTTP 可用、薄页 HTTP 原因、真实子进程无 Playwright 搜索）、`test/unit-mobile-so.test.mjs` 桌面回退 + 两页分页、`test/qa-contract.test.mjs` 增加 `cordis.patch.yml` 契约断言。
- 真实网络对比（2026-12-20 12:21–12:22 UTC，清空独立缓存库）：同一查询 `历年CS Major冠军`，旧插件 3 条 → 新版 8 条（360 桌面版两页，bilibili×4 + 今日头条 + 好看视频 + 特玩网 + 百度知道，均相关）；`决策树 算法` 8 条相关。
- DSH profile 切换：`dsh --profile web --dump-config` 显示 `web` 配置为 `searchProvider: lightpanda-search` / `fetchProvider: lightpanda-article`，旧插件不再出现在 composed config 中。

## 升级与破坏性变更

- **不再提供 `lightpanda_search` 工具**：`web_search` / `web_fetch` 改由 provider 模式接管；如需保留旧工具调用方式，请停留在 1.0.0 系列。
- **不能与 `dsh-web-search-playwright` 同时启用**：切换 profile 时需把 `dependencies` 与 `dsh.profile.bundles` 里的旧插件替换为本插件，并移除旧插件目录/链接（保留旧目录可便于回滚）。
- **需要重载插件或重启 DSH** 后 provider 才会生效；正在运行的旧进程不会自动切换。
- 版本升到 `3.2.0`；Node 要求不变（>=20）；无新增运行时依赖。

## 已知限制

- 360 双入口都可能限流：同时被限流时中文查询仍回退 Bing，此时由 Bing 窗口质量决定结果（插件会在 `content` 里如实说明引擎与回退）；
- 没有 Playwright 时无法抓取必须 JS 渲染的页面，`runFetch` 返回 HTTP 侧原因；需要渲染的页面请安装 Playwright 或 Lightpanda；
- Lightpanda 仍是可选依赖（浏览器腿优先 Lightpanda，其次 Playwright Chromium）。
