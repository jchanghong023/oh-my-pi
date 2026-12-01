# 上游来源记录

本目录是 Fork 内置的 OpenSpec（`@fission-ai/openspec` workspace 包），源码复制自上游仓库。

| 项目 | 值 |
|---|---|
| 上游仓库 | https://github.com/Fission-AI/OpenSpec |
| 复制提交 | `5ef1c351f2e66fff6a15a39d61b352746afd57b0` |
| 提交标题 | `feat(lifecycle): add actions after creating a change (#2333)` |
| 提交时间 | 2026-12-01 |
| 分支 | `main` |
| 上游版本 | `2.2.0`（`package.json`） |
| 复制时间 | 2026-12-01 |

复制时保留：`LICENSE`、`package.json`、`schemas/`、`skills/`、`src/`。
上游的 `docs/`、`docs-lab/`、`website/`、`test/`、`bin/`、`assets/`、`scripts/`、`CHANGELOG.md`、`install.md` 等未纳入本目录。

本地改动：

- 命令前缀改为 `omp openspec ...`；技能以 `/skill:openspec-*` 调用，`allowed-tools` 与 `compatibility` 按 OMP 内置方式改写。
- `package.json` 标记 `private: true`，作为仓库 workspace 包接入；裁剪上游的 `bin`/`files`/`exports`/`scripts`/`devDependencies`/`engines`，`chalk` 保持 `^5.6.2` 以匹配仓库已安装版本，不引入仅上游技能安装器使用的 `skills` 依赖。
- 裁剪不属于内置工作流的源码：store 体系（`--store`、`defaultStore`、store 命令与 `core/store/`）、独立版更新与安装、AI 工具/技能安装器（`core/command-generation/`、`core/templates/`、`core/shared/`、`AI_TOOLS` 多工具表）、references 索引、migration、welcome UI 等；`init` 只创建项目结构与配置。
- Fork 专属源码：`src/core/errors.ts`、`src/prompts/artifact-language.md`、`src/utils/path.ts`、`src/utils/text.ts`；`core/artifact-graph/instruction-loader.ts` 注入中文产物语言提示。
- `skills/` 的 12 个 `openspec-*` 技能按 OMP 原生发现方式重写（无安装器、无 store 选择、初始化需显式授权），并新增 2.2.0 的 `skills/openspec/` 路由技能及其 `references/`。

2.2.0 合并内容：`lifecycle` 动作与 `omp openspec lifecycle actions`、`omp openspec instructions create`、`validate --all` 的 lifecycle 配置检查、archive 的 frontmatter 与 HTML 块修复、MODIFIED 需求长度检查、Homebrew/Nix 安装识别、路由技能。上游 lifecycle 依赖的 store 辅助函数已按 Fork 的无 store 根解析改写。

更新来源时，检出目标提交后按上述范围复制 `src/`、`skills/`、`schemas/` 与 `LICENSE`，`package.json` 保留上述 workspace 字段，并同步更新本文件的提交与版本信息以及根目录 `bun.lock` 中的 workspace 版本。
