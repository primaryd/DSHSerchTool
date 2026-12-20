# v3.3.1 (round-10) — 把 `web-search-craft` Skill 收进插件仓库

- **Tag**：`round-10`
- **package 版本**：3.3.1
- **日期**：2026-12-20
- **文档**：[docs/r10-skill.md](https://github.com/primaryd/DSHSerchTool/blob/round-10/docs/r10-skill.md)
- **Full Changelog**：https://github.com/primaryd/DSHSerchTool/compare/round-9...round-10

## 为什么选这个版本作为 Release

1. **当前最新推荐安装版本**：在 R9 别名引擎的基础上，把配套搜索 Skill `web-search-craft` 收进同一个仓库（`skills/web-search-craft/SKILL.md`），插件与 Skill 作为一体交付。新机器/贡献者 clone 后即可拿到 Skill 源文件，并按 README 一条命令安装到 DSH。
2. **消除「两处维护」的漂移**：此前 Skill 只在 `~/.dsh/skills/web-search-craft/SKILL.md`，插件在 GitHub；R9 把 Skill 铁律一的别名规则内化进插件后，两条线容易不同步。现在源文件、README、术语表、`package.json` 的 `files`（`npm pack` 会带 `skills/`）、Release 方案与契约测试都在同仓库，`test/skill-packaging.test.mjs` 检查一致性。
3. **运行时零改动、风险极低**：`index.js` / `aliases.js` / `cordis.patch.yml` 不变；只改版本号（3.3.0 → 3.3.1）、打包清单、文档、测试与新增 Skill 资产。

## 主要变化

- 新增 `skills/web-search-craft/SKILL.md`：五条实测搜索铁律（专名/写法/官方站/360 调度、抓取失败降级、`site:` 与安全约束等）、检索词挑选、失败恢复清单、工具参数；顶部补充仓库位置、安装命令与「插件负责确定性规则 / Skill 负责判断型规则」的分工说明。
- `README.md`：快速上手加安装 Skill 的步骤；新增「配套 Skill：`web-search-craft`」小节；术语表加 Skill；迭代表加 R10；测试数更新为 397 / 377；文档索引与 Release 方案同步。
- `package.json`：`3.3.0 → 3.3.1`；`files` 加 `"skills"`。
- `docs/r9-aliases.md`：skill 路径改为仓库内 `skills/web-search-craft/SKILL.md`。
- Release 方案：新增 round-10（本版本，Latest）；round-4/7/8/9/10 共 5 个建议发布版本；`scripts/publish-releases.mjs` 与 `docs/releases/README.md` 同步。

## 升级与兼容

- 已安装插件的用户：升级到 3.3.1 后，插件行为不变。要使用 Skill，请执行：
  ```bash
  mkdir -p ~/.dsh/skills && cp -r skills/web-search-craft ~/.dsh/skills/
  ```
  插件**不会**自动写入宿主 Skill 目录；不安装 Skill 不影响插件搜索。
- 运行中的 DSH 无需重载即可继续用（本轮不改运行时）；Skill 在新会话或重新加载后生效。
- Node ≥ 20，无新增运行时依赖；无 Playwright 环境照常通过全部测试（Playwright 仍是可选浏览器增强）。

## 验证

- 全量 `npm test`：**397 条测试 / 377 通过 / 0 失败 / 20 todo**（Node 24；离线、无外网、无 Lightpanda/Playwright）。
- `test/skill-packaging.test.mjs`：**3 / 3 通过**（Skill 存在与 frontmatter/关键规则/仓库位置；`package.json` 含 `skills` 且 README 引用；R10/round-10 进入迭代表、文档索引与 Release 方案）。
- `npm pack --dry-run`：文件清单包含 `skills/web-search-craft/SKILL.md`。
- 仓库内 `skills/web-search-craft/SKILL.md` 与 `~/.dsh/skills/web-search-craft/SKILL.md` 哈希一致。
- 离线 CI 四步（`test:offline`、`quality-eval --self-test`、`r6-fresh-eval --self-test`、`release-notes --dry-run --update`）保持通过；Release 方案 dry-run 显示 5 个 create（round-10 为 latest）。

## 已知限制

- Skill 仍需手动复制到宿主 Skill 目录（不同 DSH 安装位置可能不同，插件不擅自写用户目录）。
- Skill 中的「被硬拦站点」等属于随网络窗口变化的经验规则，需按实测更新；不改变插件运行时行为。
- GitHub Releases 目前仍为空：创建 Release 需要带 `Contents: Read and write` 权限的 GitHub token（本环境当前凭据只读，创建返回 403）；方案、正文与脚本已入库，具备权限后一条命令即可发布（或用 GitHub 页面手动发布）。
