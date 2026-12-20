# R9：把「连字符/带点专名」别名内化进插件（seed 表 + 模型自学习 + `search_alias`）

> 基线：R8 `83ed309`（3.2.0）。本轮版本 **3.3.0**，测试 **394 条 / 374 通过 / 0 失败 / 20 todo**。
> 实测时间：2026-12-20 14:11–14:12 UTC（22:11–22:12 Asia/Shanghai），同窗口 Bing 直连。

## 1. 为什么做这一轮

R8 之后把插件和 `web-search-craft` skill（本仓库 `skills/web-search-craft/SKILL.md`，安装到 `~/.dsh/skills/web-search-craft/`）做了对照：

- `web-search-craft` 的**铁律一**说的是「`A-B` / 带点专名会被搜索引擎拆开，要换成通用写法」，例子正是 `Counter-Strike → CSGO/CS2`、`Node.js → NodeJS`、`Vue.js → Vue3`、`GPT-4 → GPT4`。
- 这些规则当时只存在于 **agent 的提示词**里：模型读到 skill 才会手动改写；插件本身只在 R7 有问句模板、`C罗→罗纳尔多`、年份/时间词剥离，没有专名别名表。
- 实测（本轮 14:11 UTC 直连 Bing，见 §4）：`Counter-Strike Major 历届冠军` 原样请求返回的是剑桥词典的 `COUNTER`、百度百科 `COUNTER（英语单词）`、CSDN 的 Python `Counter()` 类；改成 `CSGO Major 历届冠军` 后返回 `csgo.com.cn`、`counter-strike.net`、百度百科「反恐精英」。
- 所以结论是：**铁律一是确定性的查询规范化，应该由插件在发请求前自动做**；`search_alias` 只负责补「模型自己验证过、但插件尚未收录」的别名。其他铁律（先短后长、官方站优先、哪些站抓不到、查不到时的动作）仍然留在 skill，属于判断型知识。

## 2. 职责边界

| 层 | 负责 | 位置 |
| --- | --- | --- |
| 种子别名（只读） | 常见 `A-B` / 带点专名的自动改写 | `aliases.js` 的 `SEED_ALIAS_RULES` |
| 模型别名（可增删/启停） | 模型现场验证后补充的新别名 | `search_alias` 工具 → SQLite |
| 判断型规则 | 先短后长、官方站优先、抓取策略、何时算「查不到」 | `web-search-craft` skill |
| 问句改写/低置信/噪音过滤 | R3/R5/R7 已有的检索质量逻辑 | `index.js` |

种子表（`SEED_ALIAS_RULES`，优先级从高到低）：

| from | to | 说明 |
| --- | --- | --- |
| `Counter-Strike 2` | `CS2` | 长规则优先，避免先被 `Counter-Strike` 吃掉 |
| `Counter-Strike` | `CSGO` | 实测同窗口救回（见 §4） |
| `CS:GO` | `CSGO` | 冒号写法 |
| `GPT-4o` | `GPT4o` | |
| `GPT-4` | `GPT4` | 整词匹配，不误伤 `GPT-4o` |
| `Node.js` | `NodeJS` | 实测原查询已良好，别名无回归 |
| `Vue.js` | `Vue3` | |
| `Next.js` | `NextJS` | |
| `React.js` | `ReactJS` | |
| `Three.js` | `ThreeJS` | |

`C++` 这类不能去符号的写法**不在表内**，也不会被任何规则命中。

## 3. 设计

### 3.1 改写时机与作用域

- `runSearch(rawQuery, ...)` 的**第一步**：`applyQueryAliases(rawQuery, SEARCH_OPERATOR_RE)`，早于天气规范化、按词重建、问句模板和年份剥离；后续所有请求（主引擎、备选引擎、重建、改写）都使用改写后的 `aliasedQuery`。
- `site:` / `filetype:` / `-term` / 引号短语由 `SEARCH_OPERATOR_RE` 切出来**原样保留**，只改其余片段；`MyNode.jsBook` 这类词内出现不匹配，`GPT-4` 不会命中 `GPT-4o`。
- 覆盖多个规则时按「起点 → 优先级 → from 长度」取最长/最高优先级的一条，不重复套用。
- 返回的 `content` 保持原格式；命中别名时显示：`本地搜索（HTTP）通过 Bing 搜索「Counter-Strike Major 2026」（已按别名改写为「CSGO Major 2026」）。`；未命中时与之前完全一致。
- 相关性判断、on-topic/降级判定使用改写后的查询，和实际发给引擎的请求保持一致。

### 3.2 存储与回退

- 默认数据库：`~/.local/share/dsh-web-search-lightpanda/aliases.db`；可用环境变量 `WEB_SEARCH_ALIAS_DB` 覆盖（测试用 `test/setup-cache.mjs` 为每个进程分配独立临时库）。
- 表 `search_aliases` 字段：`id, from_term, to_term, kind, priority, status, source, evidence, hits, successes, failures, created_at, updated_at`，`UNIQUE(from_term, to_term)`。
- 首次打开时把 seed 以 `source='seed', status='active'` 写入（`INSERT OR IGNORE`）；seed 行在工具层只读。
- `node:sqlite` 不可用或 DB 损坏：种子仍生效；模型别名退化为**进程内存**存储，搜索不受影响。计数写入失败也只是 best-effort，不影响本次搜索返回。

### 3.3 模型别名的生命周期

- 新增默认 `pending`（`source='model'`, `priority=80`）：**立刻参与改写**，但不算「已确认」。
- 一次「健康回答」→ `successes += 1`，`pending → active`。
- 失败计数：
  - `pending`：失败 2 次 → `disabled`；
  - `active`：失败 ≥ 3 且 `failures > successes` → `disabled`；
  - seed 永不自动停用。
- 计数口径（`runSearch` 返回前）：`degradedRewrite === undefined && degradedReason === undefined && !unsure` 才算成功；如果别名改写后仍靠问句改写救回、或结果被标低置信/只留样本/降级兜底，一律算失败（**不借别人的功劳晋升**）。请求抛错时不计数。
- 工具 `search_alias`：
  - `action: 'add' | 'list' | 'disable' | 'enable'`；
  - `add` 校验：`from` 3–64 字符且必须含 `-`、`.`、`:` 之一（普通词/单个通用缩写如 `AI`、`CS` 被拒）；`to` ≤ 48 字符、≤ 3 个词；`evidence` 必填且 ≥ 12 字符；`from`/`to` 都不能是搜索运算符或含引号/换行；`from` 最多 4 个词；`from` 已有映射时拒绝覆盖（seed 只读）；同 `from`+`to` 幂等返回已有规则；模型别名上限 500 条；新增频控 30 次/分钟；
  - `list` 返回前 100 条摘要与计数；`disable`/`enable` 只对 `source='model'` 生效，seed 行报错；
  - `output.render` 把 `message` 作为文本返回。
- 只有 `tools` 服务存在时注册 `search_alias`；没有 `tools` 的宿主仍只注册 search/fetch provider；`apply` 的 effect 清理时会注销工具。**它不是搜索入口**：`web_search`/`web_fetch` 仍由 provider 接管，不新增独立搜索工具。

## 4. 实测（2026-12-20 14:11–14:12 UTC，Bing 直连，同一脚本同窗口）

| 查询 | 改写前（Bing 直连） | 改写后（Bing 直连） |
| --- | --- | --- |
| `Counter-Strike Major 历届冠军` | 8 条，762ms：`dictionary.cambridge.org`（COUNTER 翻译）、`baike.baidu.com`（COUNTER 单词）、`iciba.com`、CSDN（Python `Counter()`）、CS1.6 页 | `CSGO Major 历届冠军`，8 条，185ms：`csgo.com.cn` ×2、`counter-strike.net` ×2、`baike.baidu.com`（反恐精英）等 |
| `Counter-Strike Major winners` | 8 条，179ms：同样是 COUNTER 词典/单词/CSDN | `CSGO Major winners`，8 条，179ms：`csgo.com.cn` ×2、`counter-strike.net` ×2、百度百科等（官方/俱乐部页，非历届冠军列表） |
| `Node.js 安装` | 8 条，189ms：`nodejs.org`、CSDN ×2、阿里云、菜鸟 | `NodeJS 安装`，8 条，176ms：`nodejs.org`、CSDN、菜鸟、`nodejs.cn`、CSDN（无回归） |

端到端 `runSearch('Counter-Strike Major 2026')`：

```
本地搜索（HTTP）通过 Bing 搜索「Counter-Strike Major 2026」（已按别名改写为「CSGO Major 2026」）。
  1. csgo.com.cn | CSGO 官方网站 - 反恐精英：全球攻势 - 正式登陆中国
  2. csgo.com.cn | 武库通行证上线 - CSGO官方网站 - 反恐精英：全球攻势
```

结论与边界：

- 别名表解决了**引擎把连字符专名拆词**的问题，`Counter-Strike` 类查询从词典页恢复到官方/百科页。
- 但 `CSGO Major winners` 返回的仍是官网首页而非「历届冠军列表」——那是**铁律二**（先短后长、换角度）的问题，别名表不替它做；skill 里「`CSGO Major` → 再加 `champions` / 换档案站」仍然有效。
- `Node.js` 本身 Bing 已能正确回答，别名没有带来提升，也没有变差；保留它是为了让不同窗口下都不再冒「Node 词典页」的风险。

## 5. 测试

- 新增 `test/unit-r9-aliases.test.mjs`（5 个测试）：
  1. 种子表改写 `Counter-Strike` / `Counter-Strike 2` / `Node.js` / `GPT-4` / `GPT-4o` / `Vue.js` / `CS:GO`；
  2. 运算符、引号、排除词、词内出现不改写；`applied` 记录正确；
  3. 模型别名：非法输入拒绝、seed 只读、`pending → active`、失败自动 `disabled`、`enable` 重置为 `pending`；
  4. `search_alias` 工具注册、schema、add/list/disable/enable、render、错误 action；
  5. `runSearch` 端到端：只向引擎发送改写后的查询、`content` 显示改写说明、无低置信提示、种子成功计数 +1。
- 调整：`test/qa-contract.test.mjs`、`test/smoke.test.mjs`、`test/unit-compat.test.mjs` 中「无工具」断言改为「仅 `search_alias`（无 tools 服务时 0 个；dispose 后 0 个）」；`test/setup-cache.mjs` 增加 `WEB_SEARCH_ALIAS_DB` 隔离。
- 全量：`node --import ./test/setup-cache.mjs --test test/*.test.mjs` → **394 tests / 374 pass / 0 fail / 20 todo**。
- 离线 CI：`node scripts/ci-local.mjs --offline-check` → 4 步全 PASS（含 `unshare -n`）。

## 6. 限制与后续

- 只处理 **含 `-` / `.` / `:` 的专名**：中文别名（如「反恐精英→CSGO」）、纯缩写别名、口语别名不在本轮范围；`C++` 等不能改符号的写法保持原样。
- 别名只是「换写法」，不改变「词太多」的问题：`CSGO Major winners` 这类仍需要铁律二/三；`历届冠军/排名/榜单` 类噪音词仍未内化（R7 已有部分问句模板，R9 不扩展）。
- seed 表固定只读；若某条 seed 在未来窗口不再适用，需要改代码发版。模型别名有 `pending/active/disabled` 与自动停用，不会无限累积；但多台机器/多进程共享同一 DB 时写入是串行的 SQLite，单机场景足够。
- 种子表里 `Vue.js → Vue3` 是否总是优于 `Vue.js` 未做同窗口 A/B，属于低风险改写；如有回归可删除该行。
- 新工具需要 DSH **重新加载插件/重启进程**后模型才能看到；已运行的老进程不会热更新出 `search_alias`。
- 数据库路径记录的是模型学习到的别名，属于本机状态，不在 git 仓库里。

## 7. 文件与复现

- `aliases.js`：别名引擎（seed、SQLite/内存、改写、校验、生命周期、工具注册）。
- `index.js`：`runSearch` 入口改写与内容说明；`apply` 注册/注销 `search_alias`；`SEARCH_OPERATOR_RE` 导出便于测试。
- `package.json`：`3.2.0 → 3.3.0`，`files` 加入 `aliases.js`。
- `test/unit-r9-aliases.test.mjs`、`test/setup-cache.mjs`、`test/qa-contract.test.mjs`、`test/smoke.test.mjs`、`test/unit-compat.test.mjs`。
- `README.md`：新增别名说明、工具说明、术语表、R9 行、已知限制与文档索引。
- `docs/r9-aliases.md`（本文）。

复现：

```bash
cd /root/DSH/DSHSerchTool
node --import ./test/setup-cache.mjs --test test/unit-r9-aliases.test.mjs
node scripts/ci-local.mjs --offline-check
# 实时 A/B（同窗口，需网络）：改写前走 attemptSearchHttp('bing', 原句)，改写后走改写句
node /tmp/r9-probe.mjs
```

## 8. 上线后的 live 验证（2026-12-20 14:27–14:29 UTC，DSH 当前进程）

`aea8619` 已 push，安装副本 `/root/DSH/plugins/dsh-web-search-lightpanda` 已 fast-forward 到 `aea8619`（`package.json` 3.3.0）。通过本机 DSH 的 plugin manager 把 `@local/dsh-web-search-lightpanda` bundle 关掉再打开（`set_bundle enabled=false` → `true`，两次都返回 `"application":"applied"`），触发 HMR 重新加载插件后：

1. **别名改写已在当前 DSH 进程生效**：实时 `web_search["Counter-Strike Major 2026"]` 返回 content 首行
   `本地搜索（HTTP）通过 Bing 搜索「Counter-Strike Major 2026」（已按别名改写为「CSGO Major 2026」）。`
   结果为 `csgo.com.cn` 两条（对比 R8 的同一查询：Bing 先返回「Counter-Strike」词典/百科页，再由 R7 的降级改写去试 `Major 2026`）。
2. **别名库已落盘**：`~/.local/share/dsh-web-search-lightpanda/aliases.db` 被创建，含 10 条 seed 行（全部 `active`）；`Counter-Strike → CSGO` 记 `hits=1, successes=1`，与上面那次健康回答一致。
3. **模型确实能看到并调用 `search_alias`**：另起一个子代理（sensenova-6.9-flash，独立会话）确认工具存在，并调用 `{"action":"list"}` 返回：
   `共 10 条别名（seed 10 / model 0；active 10 / pending 0 / disabled 0）` 及 10 行明细。

所以 R9 的两个目标——「专名自动改写」和「模型通过工具补别名」——都在当前 DSH 进程里验证通过；新会话/新子代理直接可用 `search_alias`，不需要重启进程。若之后进程重启或换机，只需重新加载/启动 DSH 即可。
