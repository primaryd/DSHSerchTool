# R10：把 `web-search-craft` Skill 收进插件仓库

- 基线：R9（`aea8619` + `2e28742`，3.3.0）
- 本轮版本：**3.3.1**
- 配套：[`skills/web-search-craft/SKILL.md`](../skills/web-search-craft/SKILL.md)、[docs/r9-aliases.md](r9-aliases.md)、[README](../README.md)

## 1. 为什么做这一轮

R9 把 Skill「铁律一」的确定性部分（连字符/带点专名的别名改写）内化进了插件（`aliases.js` + `search_alias` 工具），但 `web-search-craft` 仍只装在本机 `~/.dsh/skills/web-search-craft/SKILL.md`，不在仓库里。新机器、新贡献者 clone 仓库后拿不到这份 Skill；而插件和 Skill 本来就是一体两面：

- **插件**负责确定能自动做的：别名改写、问句改写、低置信提示、360 调度与回退；
- **Skill**负责需要模型判断的：先短后长、官方站优先、哪些站抓不到、查不到时按什么顺序换写法。

Skill 正文已经写明插件 R9 自动处理哪些别名、看到「已按别名改写」就不要再手动替换、以及 `search_alias` 的用法——两条线必须一起维护，否则说明和行为会漂移。所以把 Skill 收进仓库作为唯一源文件，并同步 README、术语表、打包清单、文档索引与契约测试。

## 2. 改动

- 新增 `skills/web-search-craft/SKILL.md`（自 `~/.dsh/skills/web-search-craft/SKILL.md` 迁入）：顶部补仓库位置、安装命令与插件/Skill 分工；把「本机安装的 3.3.0」「本机搜索引擎」「本机被硬拦」改成与插件仓库一致的表述（「本插件」「本插件所连的搜索引擎」「本插件所在网络」）。五条铁律正文与示例不变。
- `package.json`：`3.3.0 → 3.3.1`；`files` 加 `"skills"`，`npm pack` 会带上 Skill。
- `README.md`：
  - 快速上手加第 4 步：`mkdir -p ~/.dsh/skills && cp -r skills/web-search-craft ~/.dsh/skills/`；
  - 新增「配套 Skill：`web-search-craft`」小节（源文件、安装、与插件的关系、更新约定）；
  - 术语表加 **Skill（技能）** 行；
  - 迭代表加 R10 行，测试数 `394 / 374` → `397 / 377`；
  - 文档索引加 `docs/r10-skill.md` 与 `skills/web-search-craft/SKILL.md`；
  - Release 方案表加 round-10（v3.3.1，Latest）。
- `docs/r9-aliases.md`：skill 路径改为仓库内的 `skills/web-search-craft/SKILL.md`（安装到 `~/.dsh/skills/web-search-craft/`）。
- `scripts/publish-releases.mjs` 与 `docs/releases/*`：新增 round-10 发布正文，方案改为选 5 个版本（round-4/7/8/9/10），Latest 由 round-9 改为 round-10；round-4、round-9 中「最新版」措辞同步。
- 新增 `test/skill-packaging.test.mjs`（3 个契约测试）：
  1. Skill 文件存在、frontmatter 合法、正文含关键规则/工具名/仓库位置；
  2. `package.json` 含 `"skills"` 且 README 引用源文件与安装命令；
  3. README 迭代表/文档索引、Release 方案与发布脚本都包含 R10/round-10。
- 同步本机安装副本：`~/.dsh/skills/web-search-craft/SKILL.md` 与仓库内文件哈希一致。

运行时零改动：`index.js` / `aliases.js` / `cordis.patch.yml` 不变。

## 3. 使用

```bash
# 首次安装 / 更新 Skill 到 DSH 默认 Skill 目录
mkdir -p ~/.dsh/skills
cp -r skills/web-search-craft ~/.dsh/skills/
```

新会话（或重新加载 Skill）后，模型在搜索失败、改写、专名、站点选择等场景会加载 `web-search-craft`。插件仍自动做别名与调度，不需要重复 Skill 里的别名表。

## 4. 验证

离线、无外网、无 Lightpanda/Playwright：

- `node --import ./test/setup-cache.mjs --test test/skill-packaging.test.mjs` → **3 / 3 通过**。
- 全量 `npm test` → **397 条 / 377 通过 / 0 失败 / 20 todo**。
- `npm pack --dry-run` 的文件清单包含 `skills/web-search-craft/SKILL.md`。
- `sha256sum skills/web-search-craft/SKILL.md ~/.dsh/skills/web-search-craft/SKILL.md` 一致。

## 5. 边界与后续

- 插件**不会自动**把 Skill 写进宿主目录（不同 DSH 安装的 Skill 目录可能不同，且宿主目录由用户管理）。仍需按 README 复制一次；不装 Skill 不影响插件搜索能力，只少了判断型经验规则。
- Skill 中「本插件所在网络被硬拦的站点」等观察会随网络窗口变化，属于经验规则，按实测更新即可，不需要改插件。
- 本轮只做「入仓 + 打包 + 文档 + 契约测试 + 版本号」，没有改运行时行为；质量/兼容性结论沿用 R9（见 [docs/r9-aliases.md](r9-aliases.md) 与 [README](../README.md)）。
- Release 发布仍受 token 权限限制：`docs/releases/README.md` 已记录「需要 `Contents: Read and write`」；方案与正文在仓库里，具备权限后直接 `GITHUB_TOKEN=… node scripts/publish-releases.mjs` 即可。
