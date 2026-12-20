---
name: web-search-craft
description: Use when a web_search or web_fetch result looks wrong, empty, off-topic, or hit an anti-bot wall; when searching for proper nouns, product names, model names, version numbers, esports/tech/game data, or anything containing hyphens, dots, or mixed Chinese-English; and when a query needs to be rewritten or split across several attempts before it can succeed. Also read this before concluding "not found" — most failures here are bad queries, not a missing page.
---

# 搜索技巧（web_search / web_fetch 实战手册）

> 本 Skill 随插件仓库一起维护：`skills/web-search-craft/SKILL.md`。
> 安装到 DSH：`mkdir -p ~/.dsh/skills && cp -r skills/web-search-craft ~/.dsh/skills/`。
> 插件负责确定性的改写/调度（别名、问句、低置信提示、360 调度），本 Skill 负责需要模型判断的写法与站点选择；两者是一体的。

本插件所连的搜索引擎对**查询的写法极其敏感**。同一件事，换个写法结果天差地别。以下规则全部来自实测，不是经验推测。

## 铁律一：连字符专有名词必须改写

搜索引擎会把 `A-B` 拆成两个独立的词，主词丢失。

| ❌ 会失败 | 实际搜到的东西 | ✅ 改用 |
|---|---|---|
| `Counter-Strike Major` | 剑桥词典 "COUNTER"、Python `Counter()` 类、点击计数器 | `CSGO Major` 或 `CS2 Major` |
| `Counter-Strike Major winners` | 同上，完全一样 | `CSGO Major` |

**处理方式**：看到 `A-B` 形式的专有名词，先想它有没有通用缩写或连写形式。
- `Counter-Strike` → `CSGO` / `CS2` / `反恐精英`
- `Node.js` → `NodeJS` / `nodejs`
- `Vue.js` → `Vue3` / `Vue`
- `C++` → `C++`（这个反而不能去掉）
- `GPT-4` → `GPT4`

**插件已自动处理一部分（R9 起）**：本插件（`dsh-web-search-lightpanda` 3.3.0+）会在发请求前自动改写这些常见形式：`Counter-Strike 2`→`CS2`、`Counter-Strike`→`CSGO`、`CS:GO`→`CSGO`、`GPT-4`→`GPT4`、`GPT-4o`→`GPT4o`、`Node.js`→`NodeJS`、`Vue.js`→`Vue3`、`Next.js`→`NextJS`、`React.js`→`ReactJS`、`Three.js`→`ThreeJS`。`web_search` 返回的 content 里会写「已按别名改写为「…」」，看到这句就**不要再手动替换**。

- 如果 `web_search` 没有自动改写，而你实测某个 `A-B` / 带点专名换一种写法后结果明显更准，且不在上面列表里，可用 `search_alias` 工具记录：`{"action":"add","from":"原始写法","to":"更稳写法","evidence":"实测依据（至少 12 个字）"}`（也支持 `list` / `disable` / `enable`）。它只接受含 `-`、`.`、`:` 的专名；新别名默认 `pending`，用健康结果验证后转 `active`，反复失败自动停用；种子表只读，不可覆盖。只有插件已加载且宿主提供 `tools` 服务时该工具才存在，没有时直接手动改写即可。
- 手动改写规则仍然有效；只是别把已经自动改写的别名再手动改一遍。

## 铁律二：先短后长，不要一上来堆关键词

**词越多结果越脏。** 实测对比：

| 查询 | 结果质量 |
|---|---|
| `CSGO Major` | ✅ Liquipedia 赛事主页、CS MAJOR ARCHIVE 档案、完美电竞数据中心 |
| `CSGO Major 历届冠军` | ❌ CSGO 官网下载页、游戏平台首页 |
| `CSGO Major 历届冠军亚军` | ❌ NBA 总决赛名单、中共历届常委、冠亚季军词源 |
| `CS2 Major 亚军` | ❌ 点击计数器、CS2 云游戏、剑桥词典 |

**正确做法**：
1. 第一次只搜最核心的 2–3 个词（`CSGO Major`）
2. 结果不对，再加**一个**限定词（`CSGO Major champions`）
3. 还不对，**换角度**而不是继续加词

## 铁律三：官方文档 / 数据站优先于搜索引擎

搜索只是在**找入口**。真正的内容经常在可以直接抓的站点上。
拿到搜索结果的站点列表后，优先 `web_fetch` 这些域名：

| 类型 | 值得直接抓的站点 |
|---|---|
| 电竞赛事 | `major.ageha.cn`（历届 Major 档案，无验证）、`data.wanmei.com`（完美电竞）、`event.5eplay.com` |
| 技术文档 | `developer.mozilla.org`、`nodejs.org`、官方 GitHub README |
| 词典/百科 | `baike.baidu.com`（用 Chromium 兜底时可用） |
| 中文资讯 | 各家官网、`zhihu.com`（回答页常可直接抓） |

## 铁律四：知道哪些站抓不到，别浪费时间

实测在本插件所在网络被硬拦的站点（换浏览器也无效）：

| 站点 | 症状 | 原因 |
|---|---|---|
| `liquipedia.net` | HTTP 403 "Are You Human?" | IP 级黑名单，改 UA 无效 |
| `hltv.org` | 视浏览器而定（Lightpanda 能过） | Cloudflare，取决于浏览器指纹 |
| `baike.baidu.com` | 滑块验证 | 需要 Chromium，Lightpanda 会被识别 |
| `en.wikipedia.org` | `ERR_TIMED_OUT` | 网络层不通，直接放弃 |

**遇到这些站，立刻换下一个结果，不要重试。**

## 铁律五：查不到时的标准动作

按顺序做，不要跳步：

1. **改写查询**：去掉连字符、缩短到 2–3 词、换成中文名或缩写
2. **换角度**：加 `archive` / `档案` / `列表` / `wiki` / `官网`
3. **直接抓站**：从已有结果里挑一个能抓的域名，`web_fetch` 它
4. **英文换中文 / 中文换英文**：引擎在两种语言上表现不同
5. 以上全部走完仍然没有，才可以回答"查不到"

**不要**在第一次搜索失败后就下"查不到"的结论。

## 示例：查「CS Major 历届亚军」

```
第1次 (失败): web_search "Counter-Strike Major winners and runners-up list"
  → 剑桥词典 COUNTER、Python Counter 类     ← 连字符被拆
第2次 (失败): web_search "CSGO Major 历届冠军亚军"
  → NBA、中共历届常委                      ← 词太多 + 中文"历届"污染
第3次 (成功): web_search "CSGO Major"
  → 1. Valve Major Championships - Liquipedia    ← 被反爬，跳过
  → 4. CS MAJOR ARCHIVE · 历代 Major 档案        ← 可用
第4步 (成功): web_fetch "https://major.ageha.cn/"
  → 12111 字符，含全部赛果
```

## 参数用法

`web_search` 的 `queries` 是数组，可以一次传多个**不同角度**的查询，结果会合并：

```
queries: ["CSGO Major", "CS2 Major champions", "反恐精英 Major 冠军"]
```

适合：不确定哪种写法有效时一次试多个。但**不要把同一个查询堆词变体**，那不是多角度。
