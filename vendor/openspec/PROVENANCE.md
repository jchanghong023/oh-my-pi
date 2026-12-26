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

## OMP 进程内移植边界

上面的命令行前缀是移植时的历史记录。当前 OMP 通过 `src/core/omp.ts` 调用 `runOpenSpec` 和 `setPackageSchemasDir`，不提供独立的 `omp openspec` 子命令。保留该入口直接和间接依赖的实现（含类型、动态导入及中文提示词），以及全部 `skills/`、`schemas/` 和 `LICENSE`。

不再复制独立命令行入口、Shell 补全、遥测、版本检查、仅独立命令使用的处理器和辅助文件，以及未使用的导出入口和多选提示。共享文件中移除独立命令的初始化、列表、归档交互、规格写入和指引打印逻辑。`commands/workflow/` 保留 `omp-instructions.ts`、`instructions.ts` 和 `shared.ts` 的内置工具路径。验证仍在内存中试合并规格；正式规格由技能通过编辑工具同步，归档只预检或移动变更目录。

本包不再直接依赖 `@inquirer/core`、`@inquirer/prompts`、`chalk`、`commander`、`cross-spawn`、`diff` 和 `ora`。

更新来源时，检出目标提交，按新版本重新追踪上述入口的依赖，不要按旧文件名机械排除。保留本地适配、全部技能和流程资源、许可证及 workspace 配置，同步更新来源版本和锁文件，并验证标准流程与 `fast` 流程的创建、实施指引、校验和归档。
