# Proposal

## Why

用户需要在熟悉的 `/vibe` 交互中按当前目的任选一种工作方式：结合背景资料澄清业务需求、在当前项目中探索并规划变更，或由主代理协调团队交付任务。三种工作彼此独立，不应被串成固定流水线，也不需要另学一套交互。

## What Changes

- `/requirements`、`/proposal` 和 `/team` 复用上游 `/vibe` 的主代理、用法、执行流程和界面。模式配置只保留提示词、可派的子代理和必要的工具选择；原 `/vibe`、`/plan` 和其他模式行为不变。
- `/vibe`、`/requirements`、`/proposal`、`/team` 四种模式在同一会话内互斥，任一时刻最多启用一种。
- 移除 `requirement_write` 和 `openspec_plan`，不新增替代工具。两个文档模式使用原生 `write` / `edit`，参考 `/plan` 在模式提示词中说明限制，并复用其执行层目录检查：只允许新建或修改当前项目 `openspec/` 下的文件。目录固定，不提供配置，不改变工具描述、参数和界面。
- `/requirements` 先调研，再用 `jch-grill-me` 澄清业务需求。访谈不要求已有代码或 OpenSpec；保存时，主代理展示完整正文和实际目标，用户确认后保存到当前项目的 `openspec/`，不重复确认。
- `/proposal` 用现有文件工具调研并编写 OpenSpec 规划工件，不执行 OpenSpec 命令，不要求先有需求稿，不额外确认。对同一稿并行审查，只重试未完成项，汇总后至多修订一轮。
- `/team` 的主代理通过现有 Vibe 派工拆分任务并随用户指令调整分工。调整明确就直接派工。缺少事实时，将可独立调查的问题并行派给默认 `scout`，每项依据足够后就把对应调整发给合适的现有或新工作者。实现者和审查者均不运行任何测试。全部代码修改汇合并经 `reviewer` 最终审查通过后，才派一名独立测试工作者统一验收。

## Capabilities

### New Capabilities

- `restricted-document-planning`：需求访谈及需求稿写入、OpenSpec 方案探索及规划工件写入。
- `specialist-team-mode`：用户可在原有会话中持续调整目标，由主代理协调内置工作者、审查者和测试工作者。

### Modified Capabilities

无。

## Impact

影响文档模式的工具选择、提示词和写入范围，不引入安装依赖，也不改变原生工具在其他模式中的行为。交付验收见[任务清单](tasks.md#4-集成验收)。
