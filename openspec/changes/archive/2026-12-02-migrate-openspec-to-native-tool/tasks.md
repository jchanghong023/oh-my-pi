# Tasks

## 1. 进程内 OpenSpec 操作

- [x] 1.1 为随包核心提供返回结构化数据的入口：解析会话项目根、初始化、新建变更、查询、状态、工件与操作指引、验证。用临时项目验证未初始化时的诊断、显式 `init` 后的新建及 `.openspec.yaml`、状态和验证结果；读取必须使用实际 schema。
- [x] 1.2 从核心归档流程复用路径校验、日期命名、目标冲突检查及移动，提供只读预检和移动；用临时变更验证实际目录移动、冲突不覆盖以及归档操作不改写主规格。

## 2. 顶层内置工具与随包资源

- [x] 2.1 在 `packages/coding-agent/src/tools/builtin-names.ts` 和 `src/tools/registry.ts` 注册默认可用的顶层 `openspec`；所有动作使用与 `read` 相同的权限级别，无审批或确认。通过真实工具分派验证 `bash.enabled=false` 时仍可用，初始化、新建和归档不触发用户交互，未知动作及原始命令参数在副作用前被拒绝。
- [x] 2.2 接通源码、独立版和 npm 的进程内核心入口及共享资源缓存；去掉 `scripts/embed-bundled-workflows.ts` 中的 OpenSpec CLI bundle、脚本和对应资源标记。脱离源码树加载发布产物，实际执行初始化和 schema 指引查询，确认能找到随包核心及资源。

## 3. 技能迁移与 CLI 下线

- [x] 3.1 迁移所有 `vendor/openspec/skills/` 内置技能、参考资料、随包 schema 指引和可达诊断，使用结构化 `openspec` 调用；单个和批量归档改走工具移动，工件正文继续用 `write` / `edit`。检查交付的技能入口、指引和诊断不引导模型执行旧命令，也不要求 Bash 完成 OpenSpec 操作。
- [x] 3.2 删除 `src/cli-commands.ts` 的命令注册、`src/cli.ts` 的提前分派、`src/commands/openspec.ts`、`src/spec-driven/openspec-cli.ts` 及调用方；不迁移 Shell 补全等终端功能。更新 `profile-bootstrap.test.ts` 中依赖该子命令的用例，在真实命令解析中验证不再注册或分派 `openspec`，保留 `superpowers` 的分派覆盖。
- [x] 3.3 更新 UF-25、内网快速指南和 coding-agent changelog，核对公开入口说明只指向内置技能或 `openspec` 工具，不建议 CLI 回退。

## 4. 端到端验收

- [x] 4.1 在真实会话禁用 Bash，使用临时项目按内置技能走通初始化、查询、新建、读取状态与指引、原生工件写入、验证和归档；记录 OpenSpec 调用期间无子进程启动，并验证最终工件、归档目录及 CLI 注册结果。
