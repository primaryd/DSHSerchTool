# v3.3.0 (round-9) — 专名别名内化与 search_alias 工具

- **Tag**：`round-9`
- **版本**：`3.3.0`
- **日期**：2026-12-20
- **文档**：[docs/r9-aliases.md](https://github.com/primaryd/DSHSerchTool/blob/round-9/docs/r9-aliases.md)
- **Full Changelog**：https://github.com/primaryd/DSHSerchTool/compare/round-8...round-9

## 为什么选这个版本作为 Release

1. **别名引擎里程碑（R8 之后的稳定特性版本；当前最新打包版本见 round-10）**：在 R8 的兼容性/稳定性基础上，把此前只存在于 `web-search-craft` skill 提示词里的「铁律一」——连字符/带点专名会被搜索引擎拆坏——变成插件发请求前的确定性改写。实测同一窗口 Bing 直连：`Counter-Strike Major 历届冠军` 原样请求返回剑桥词典的 `COUNTER`、百度百科「COUNTER（英语单词）」、CSDN 的 Python `Counter()`；改成 `CSGO Major 历届冠军` 后返回 `csgo.com.cn`、`counter-strike.net`、百度百科「反恐精英」等官方/百科页。
2. **从「靠提示词记着改」变成可审计的机制**：10 条种子规则只读；模型现场验证出新的别名后，通过 `search_alias` 工具写入，经历 `pending → active → disabled` 生命周期（健康回答一次转 active，连续失败自动停用），可停用、可列表、带证据字段和频控。这比每次在提示词里手工改写更稳定，也能沉淀经验。
3. **职责边界清晰**：别名只负责“换写法”，判断型规则（先短后长、官方站优先、何时算查不到）仍留在 skill；插件不扩大成“什么都管”的黑盒，也不会把 `C++` 这类不能去符号的写法改坏。

## 主要变化

### 别名引擎（`aliases.js`）

- 10 条种子规则（按优先级）：`Counter-Strike 2 → CS2`、`Counter-Strike → CSGO`、`CS:GO → CSGO`、`GPT-4o → GPT4o`、`GPT-4 → GPT4`、`Node.js → NodeJS`、`Vue.js → Vue3`、`Next.js → NextJS`、`React.js → ReactJS`、`Three.js → ThreeJS`；
- `runSearch` 第一步在发请求前应用别名（先于天气归一化/R7 问句改写），`content` 里显示 `（已按别名改写为「…」）`；
- `site:`、引号短语、`-` 排除词等运算符区域保持原样；词内出现不改写；`C++` 保持原样；
- 记录命中/成功计数；seed 行只读。

### `search_alias` 工具（模型自学习）

- `action: add | list | disable | enable`；`add` 要求 `from` 3–64 字符且含 `-`/`.`/`:` 之一、`to` ≤48 字符且 ≤3 个词、`evidence` 必填且 ≥12 字符；`from` 已有映射时拒绝覆盖（seed 只读）；同 `from`+`to` 幂等；模型别名上限 500；新增频控 30 次/分钟；
- 生命周期：新别名默认 `pending` 立即参与改写；一次健康回答 → `successes+1`、转 `active`；`pending` 失败 2 次或 `active` 失败 ≥3 且失败多于成功 → `disabled`；`enable` 重置为 `pending`；只有 `degradedRewrite===undefined && degradedReason===undefined && !unsure` 才算健康，不借别人的功劳晋升；请求抛错不计数；
- 只有 `tools` 服务存在时才注册该工具；无 tools 的宿主仍只注册 search/fetch provider；`apply` 的 effect 清理时会注销工具；`search_alias` 不是搜索入口，`web_search`/`web_fetch` 仍由 provider 接管；
- 存储：`~/.local/share/dsh-web-search-lightpanda/aliases.db`（可用 `WEB_SEARCH_ALIAS_DB` 覆盖），`node:sqlite` 不可用或 DB 损坏时种子仍生效，模型别名退化到进程内存，搜索不受影响。

### 文档与契约

- `package.json`：`3.2.0 → 3.3.0`，`files` 加入 `aliases.js`；
- README 增补别名/工具/术语表/R9 行/已知限制/文档索引；
- `web-search-craft` skill 增加「插件已自动处理一部分（R9 起）」说明，避免模型看到「已按别名改写」后再重复手改，并给出 `search_alias` 用法与限制；
- 契约/单测更新：`test/qa-contract.test.mjs`、`test/smoke.test.mjs`、`test/unit-compat.test.mjs` 中「无工具」断言改为「仅 `search_alias`（无 tools 服务时 0 个；dispose 后 0 个）」；`test/setup-cache.mjs` 增加 `WEB_SEARCH_ALIAS_DB` 隔离；新增 `test/unit-r9-aliases.test.mjs`（5 个测试）。

## 验证

- 全量离线：**394 tests / 374 pass / 0 fail / 20 todo**；`node scripts/ci-local.mjs --offline-check` 4 步全 PASS（含 `unshare -n` 无网）。
- 同窗口 Bing 直连 A/B（2026-12-20 14:11–14:12 UTC）：`Counter-Strike Major 历届冠军` 词典页 → `CSGO Major 历届冠军` 官方/百科页；`Counter-Strike Major winners` 同样救回；`Node.js 安装` 无回归（原查询已良好）。
- 端到端 `runSearch('Counter-Strike Major 2026')` → 显示 `已按别名改写为「CSGO Major 2026」`，结果 `csgo.com.cn` 两条；别名库 10 条 seed 全部 active，`Counter-Strike → CSGO` 记 `hits=1, successes=1`。
- 上线后 live 验证（2026-12-20 14:27–14:29 UTC，当前 DSH 进程）：通过 plugin manager 热重载 bundle 后，`web_search["Counter-Strike Major 2026"]` 直接按别名改写并返回相关结果；独立子代理确认能看到并调用 `search_alias`（`list` 返回 10 条明细）。

## 升级与兼容

- **重载插件/重启 DSH 后**模型才能在老进程里看到 `search_alias`；实测 `set_bundle enabled=false → true` 即可热重载生效。
- `inject` 仍为 `['web']`；`tools` 服务是可选的（存在才注册 `search_alias`，不存在不报错）。
- 别名库在本机（不在仓库内）；种子表只读，模型别名自动生命周期管理；`Vue.js → Vue3` 等低风险改写未做同窗口 A/B，如有回归可删对应 seed 行。
- 限制：只处理含 `-` / `.` / `:` 的专名；中文别名（如「反恐精英 → CSGO」）、纯缩写、口语别名不在本轮范围；`C++` 保持原样；`历届/历年/排名/榜单` 类噪音词尚未内化（属于 skill 铁律二的范畴）。

## 已知限制

- 别名只解决“换写法”，不解决“词太多”：`CSGO Major winners` 这类仍需要 skill 的先短后长/换角度规则；`Counter-Strike Major` 可自动改写，但带 `winners` 时仍可能只回官网；
- 多台机器/多进程共享同一 DB 时写入是串行 SQLite，单机场景足够；
- 运行中的旧 DSH 进程不会自动出现新工具，需重载/重启。
