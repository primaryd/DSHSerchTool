# GitHub Releases 发布方案

仓库已有 9 个 tag（`round-2` … `round-10`），Releases 页面目前为空。这里给出建议发布的 5 个版本、每个版本「为什么选它」的说明，以及发布用的正文与脚本。

| Release 标题 | Tag | package 版本 | 定位 | 为什么选它 |
| --- | --- | --- | --- | --- |
| Round 4 — 360 调度与 47 条质量评测基线 | `round-4` | 1.0.0 | 调度与评测基线 | 第一个把 360 限流当成可测量资源来调度的版本；首次落地 47 条可复现评测集与评分 harness，之后所有质量对比都从这条基线开始。 |
| Round 7 — 搜索质量里程碑：评测口径 v2、问句改写与诚实低置信 | `round-7` | 1.0.0 | 质量里程碑 | R6 用 31 条全新题集测出 58.7% 后，R7 修复了最大的一类失败（问句被当词条、退化无提示、no-op 重建），并把评测口径改成可信、可比较的新口径；是 1.0.0 系列最后一个 tag，也是 R8/R9 的质量对照基线。 |
| v3.2.0 (round-8) — Provider 模式接管 web_search / web_fetch、360 双端点、Playwright 可选化 | `round-8` | 3.2.0 | 兼容性/架构 | 修复装进 DSH 起不来（`cannot get property "tools" without inject`）与无 Playwright 直接报错（`cannot load playwright`），并按用户要求改为 provider 模式替换内置 `web_search`/`web_fetch`；360 手机版限流时自动切桌面版，同查询 3 条 → 8 条。1.0.0 系列用户应升级到此版本或更新。 |
| v3.3.0 (round-9) — 专名别名内化与 `search_alias` 工具 | `round-9` | 3.3.0 | 别名引擎里程碑 | 把此前只写在 `web-search-craft` skill 提示词里的「连字符/带点专名」别名规则内化为插件的确定性行为（10 条种子规则 + 模型可补充的 `search_alias` 工具）；`Counter-Strike Major 历届冠军` 从词典页恢复为 CSGO 官方/百科页。 |
| v3.3.1 (round-10) — 把 `web-search-craft` Skill 收进插件仓库 | `round-10` | 3.3.1 | 最新稳定版（Latest） | 配套搜索 Skill 与插件同仓库维护、可一键安装（`skills/web-search-craft/SKILL.md`）；运行时零改动（仅版本号/打包/文档/测试/资产），`package.json` 的 `files` 已包含 `skills`。当前推荐安装版本。 |

## 为什么不给其他 tag 发 Release

- `round-2` / `round-3`：早期基础设施轮次（360 手机版入口、排名融合、门控、CI 等），能力和修复都已被后续版本包含；需要复现 R4 基线时直接 checkout tag（文档中 R4 基线引用的是 `round-3` = `004b652`）即可，不必作为 Release 推给普通用户。
- `round-5`：小步质量修（英文去首词重试、`site:` 松弛、中文单字连接词），已包含在 `round-7` 中。
- `round-6`：只新增 31 条评测集、runner 与报告，不改运行时代码，没有可发布的运行时变化。

## 发布方式

### 方式 A：一条命令（需要 GitHub API token）

```bash
cd /root/DSH/DSHSerchTool
export GITHUB_TOKEN=ghp_xxx          # classic: repo；fine-grained: Contents read/write + Metadata read
node scripts/publish-releases.mjs --dry-run   # 先预览，不调用写接口
node scripts/publish-releases.mjs             # 创建 5 个 Release
```

可选参数：`--tag round-10`（只发一个）、`--update`（更新已存在的 Release 正文）、`--draft`（先建草稿）、`--repo owner/repo`（换仓库）。脚本是幂等的：已存在的 Release 默认跳过，加 `--update` 才更新标题/正文。

### 方式 B：GitHub 页面手动发布

1. 打开仓库 **Releases** → **Create a new release**；
2. **Choose a tag** 选择 `round-4` / `round-7` / `round-8` / `round-9` / `round-10`（现有 tag）；
3. **Release title** 与正文从本目录对应的 `round-*.md` 复制；
4. 勾选 **Set as the latest release** 仅对 `round-10` 生效，其余不勾；
5. **Publish release**。

### 已发布后修改正文

```bash
GITHUB_TOKEN=ghp_xxx node scripts/publish-releases.mjs --update --tag round-10
```

## 约定与说明

- 脚本只创建/更新 Release，不移动、不重建 tag；远端 tag 与本地 tag 指向一致。
- `round-10` 的 `make_latest` 为 true，其余为 false，避免旧版本覆盖 Latest 标记；`round-9` 保留为别名引擎里程碑版本。
- 正文里的 `Full Changelog` 使用 GitHub 的 tag 对比链接（`compare/round-N...round-M`），未创建 Release 时也能打开。
- 凭据：本机 `git push` 走 SSH（`git@github.com:primaryd/DSHSerchTool.git`），SSH key 不能调用 GitHub API；创建 Release 需要 API token（或通过页面点击）。脚本缺少 token 时会给出提示并退出，不会改动远端。
- 当前状态（2026-12-20）：远端已有 `round-2` … `round-10` 的 tag；`GET /repos/primaryd/DSHSerchTool/releases` 返回空数组（创建 Release 需要带 `Contents: Read and write` 的 token；本环境当前凭据只有只读权限，创建返回 403）；本方案基于 main 的 R10 提交撰写。

## 文件

| 文件 | 内容 |
| --- | --- |
| `round-4.md` | Round 4 的 Release 正文 |
| `round-7.md` | Round 7 的 Release 正文 |
| `round-8.md` | v3.2.0 (round-8) 的 Release 正文 |
| `round-9.md` | v3.3.0 (round-9) 的 Release 正文 |
| `round-10.md` | v3.3.1 (round-10) 的 Release 正文 |
| `scripts/publish-releases.mjs` | 通过 GitHub REST API 创建/更新这 5 个 Release |
