# R11 — 借鉴 dsh-free-search 的 AnySearch 质量回退

## 起因

对比 `DDDMUC/dsh-free-search` 时发现，它并不只依赖 Bing 一个来源：除了 Bing 解析，
还有 AnySearch 等引擎的请求池、结果质量评估（空结果、主题词覆盖率、重复 URL、垃圾域名）
以及低质量时的换引擎逻辑。本地插件此前只有 360 + Bing，遇到 Bing 返回跑偏结果时，
只能靠改写和过滤兜底，没有第三个来源。

一个直接例子：查询 `DDDMUC dsh-free-search github`，本地 Bing 返回 Kimi Work、Qwen
等无关页面；AnySearch 返回 `https://github.com/DDDMUC/dsh-free-search` 本身。

## 改了什么

- 新增 `anysearchFallback` 配置（默认 `true`，可显式关闭）。
- 新增匿名 AnySearch HTTP 请求：`POST https://api.anysearch.com/v1/search`，请求体
  `{ query, max_results }`，超时 12 秒，429 后冷却 5 分钟。
- 质量门控 `assessResultQuality`：
  - 空结果 → 低置信；
  - 主题词覆盖率 < 20% → 低置信；< 50% → 中等；
  - 3 条以上结果中唯一 URL 比例 < 50% → 低置信；
  - 全部是明显垃圾/成人/赌博域名 → 低置信。
- 低置信触发：本地引擎结果为空、退化改写后仍低质量、或质量门控判定低置信时，调用一次
  AnySearch。候选只有在本轮质量明显更好时才替换；当前结果只是偏少且仍健康时，允许融合
  两三行，不会无条件改写已有好结果。
- 只保留直接 http(s) 链接：AnySearch 返回的 Google `/goto`、`/url` 和 DuckDuckGo `/l/`
  跳转会被丢弃，避免引用打不开的二次跳转。
- 结果说明会标注 `已用 AnySearch 补充`；AnySearch 失败、超时、被限流时，原有结果或原有
  失败语义保持不变。

## 验证

- 新增 `test/unit-r11-anysearch.test.mjs` 6 条：质量门控、relay 过滤、响应解析、
  `runSearch` 低质量救援、候选比较。
- 全量测试：**404 条 / 384 通过 / 0 失败 / 20 todo**（`npm test`，约 26.4 秒）；差分校验 130/130。
- 现场抽查（2026-12-20）：
  - `DDDMUC dsh-free-search github` → AnySearch，直接 GitHub 仓库；
  - `Node.js sqlite DatabaseSync example` → 别名 + AnySearch，返回 Node.js 官方文档；
  - `为什么高铁没有安全带` → Bing 正常结果；
  - `如何在Linux上安装Docker` → Bing 改写后正常结果。

## 性能优化

同一轮由子代理在独立工作树完成并评审合入：

- `aliases.js` 缓存 prepared statements 与规则正则；主模型 review 发现纯进程内缓存会看不到
  其他连接写入的规则，因此增加 `PRAGMA data_version` 校验并补了跨连接回归测试；
- `index.js` 减少 `normalizeSearchResult` 的重复过滤/Set 统计、HTML 实体解码快速路径、
  共用标题去重器、360/Bing 解析与文章容器裁剪优化；
- 相对优化前快照：冷启动 75.74→42.52 ms（约 1.8×），360 解析 2.96→1.70 ms（1.74×），
  文章抽取 9.56→7.60 ms（1.26×），去重 514→257 µs（2.0×），质量评估 798→519 µs（1.54×），
  别名改写 390→80 µs（4.86×，含跨连接校验）；结果等价，原有测试与离线基准均通过；
- 生产代码行数（`index.js` + `aliases.js`）相对快照净增约 320 行，主要是新增缓存/快路径与
  校验逻辑；本轮以提速和行为不变为主要目标，未强行压行数。

## 边界

AnySearch 是第三方匿名接口，可用性、限流和结果质量不由本机控制。它只在本地引擎失败或
结果明显低质时作为补充来源，不替代 360/Bing 主链路；关闭 `anysearchFallback` 即恢复此前
行为。
