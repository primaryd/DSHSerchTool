# R12：中文问句框架词不再当作主题词

## 问题

查询 `如何在Linux上安装Docker` 的 360 结果中混入了 Sohu 的
`普通人如何一年内赚到 100 万？`。直接复现时，`queryTokens` 得到
`['如何在', '上安装', 'linux', 'docker']`，`wholeRuns` 得到
`['如何在', '上安装']`。结果摘要里的「普通人如何在一年内赚够一百万」命中了
`如何在`，`onTopicSource` 因此返回 true，`filterOffTopicResults` 保留了这条跑题结果。

根因是「如何 / 怎么 / 为什么 / 什么」等中文问句框架词被当成了主题证据；
实际请求和 AnySearch 都没有问题。

## 修复

在 `index.js` 中增加中文问句/请求框架词表（按最长匹配优先）和
`stripQuestionFrame()`，仅用于：

- `queryTokens` 的主题 token；
- `wholeRuns` 的整段主题词。

匹配前移除框架词，再去掉长度不足 2 的剩余片段；`stripQuestionFrame` 不修改
发送给搜索引擎的原始 query、别名改写结果或展示内容。这样既不会丢掉
`什么值得买` 的「值得买」、`为什么高铁没有安全带` 的「高铁 / 安全带」，
也不会让只重复「如何在……」的页面通过相关性闸门。

## 验证

- 新增 `test/unit-r12-question-frames.test.mjs`：覆盖 token / wholeRuns、
  Sohu 单条结果、Docker 查询过滤、品牌名和长主题句保留。
- `npm test`：**408 条 / 388 通过 / 0 失败 / 20 todo**。
- `npm run test:offline`：4 步全通过。
- 现场 `runSearch('如何在Linux上安装Docker')`：返回 7 条结果，全部与 Docker 相关，
  Sohu 跑题结果消失。
