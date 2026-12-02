# Proposal

## Why

用户需要在熟悉的 `/vibe` 交互中按当前目的任选一种工作方式：结合背景资料澄清业务需求、在当前项目中探索并规划变更，或由主代理协调团队交付任务。三种工作彼此独立，不应被串成固定流水线，也不需要另学一套交互。

## What Changes

- `/requirements`、`/proposal` 和 `/team` 复用上游 `/vibe` 的主代理、用法、执行流程和界面。模式配置只保留提示词、可派的子代理和必要的工具选择；原 `/vibe`、`/plan` 和其他模式行为不变。
- `/vibe`、`/requirements`、`/proposal`、`/team` 四种模式在同一会话内互斥，任一时刻最多启用一种。
- 移除 `requirement_write` 和 `openspec_plan`。两个文档模式使用原生 `write` / `edit`，参考 `/plan` 复用执行层的目录检查。需求稿只写入当前项目的 `requirements/`，方案工件只写入当前项目的 `openspec/`。
- `/requirements` 并行派 `scout` 查文档、知识库或网络资料，再用 `jch-grill-me` 帮用户澄清核心业务需求。需求调研、访谈和审阅可以独立于源码和 OpenSpec 进行。用户确认正文和路径后保存到 `requirements/<议题>/requirement.md`，并按需创建目录。
- `/proposal` 自动加载 `openspec-explore`，并行派 `scout` 核实可独立调查的项目背景。用户明确要求记录时，用内置 `openspec` 和原生 `write` / `edit` 写入 `openspec/`。完整方案写完后，可由用户选择是否安排三个 `reviewer` 并行审查。
- `/team` 的主代理通过现有 Vibe 派工拆分任务并随用户指令调整分工。调整明确就直接派工。缺少事实时，将可独立调查的问题并行派给默认 `scout`，每项依据足够后就把对应调整发给合适的现有或新工作者。实现者和审查者均不运行任何测试。全部代码修改汇合并经 `reviewer` 最终审查通过后，才派一名独立测试工作者统一验收。

## Capabilities

### New Capabilities

- `restricted-document-planning`：需求访谈及需求稿写入、OpenSpec 方案探索及规划工件写入。
- `specialist-team-mode`：用户可在原有会话中持续调整目标，由主代理协调内置工作者、审查者和测试工作者。

### Modified Capabilities

无。

## Impact

影响文档模式的工具选择、提示词和写入范围，不引入安装依赖，也不改变原生工具在其他模式中的行为。交付验收见[任务清单](tasks.md#4-集成验收)。
