# Proposal

## Why

用户需要在熟悉的 `/vibe` 交互中按当前目的选择需求访谈或团队交付。这两种工作彼此独立，不应被串成固定流水线；OpenSpec 方案继续通过原有工具和技能处理，不提供单独工作模式。

`/team` 中每个 worker 的可用上下文都很小。把多个独立任务或整份变更交给同一个 worker，会挤占当前任务所需的上下文。因此把工作拆成可以独立完成的小项，只给每个 worker 必要的信息，由主代理汇总结果；审查也只让 `reviewer` 看相关风险范围。

## What Changes

- `/requirements` 和 `/team` 复用上游 `/vibe` 的主代理、用法、执行流程和界面。模式配置只保留提示词、可派的子代理和必要的工具选择；原 `/vibe`、`/plan` 和其他模式行为不变。
- `/vibe`、`/requirements`、`/team` 在同一会话内互斥，任一时刻最多启用一种。
- 移除 `/proposal` 模式和旧版 `openspec_plan`，保留现有 OpenSpec 工具和技能。移除 `requirement_write`；`/requirements` 使用原生 `write` / `edit`，复用 `/plan` 的执行层目录检查，只允许写入当前项目的 `requirements/`。
- `/requirements` 内联 `jch-grill-me` 的访谈规则，按需读取独立内置的完整提问示例。主代理直接调研只用 `read`；需要发现资料或核实事实时，立即把独立问题并行交给 `scout`，按需搜索本地资料、已授权的只读 MCP 和允许访问的网络。访谈中的补查不阻塞其他可问的问题。用户确认正文和路径后保存到 `requirements/<议题>/requirement.md`。
- `/team` 优先保证速度和质量，不为节省费用而把可并行的工作交给同一工作者。把任务拆成可独立完成的小项；无法直接用 `read` 取得的事实并行交给 `scout`，难题久卡时增派工作者独立寻找新思路。主代理随用户指令调整分工；只对主代理判断有风险的改动派 `reviewer`，不强制分片或整体验审。实现者和审查者不运行测试；代码汇合、已安排的审查完成且问题处理后，由一名独立测试工作者统一验收。
- `/team` 和 `/vibe` 共用内置双顾问规则：开启 Advisor 且没有非空自定义名单时，第二位顾问负责验收；不替代 Team 的独立测试工作者。

## Capabilities

### New Capabilities

- `restricted-document-planning`：需求访谈及受限目录内的需求稿写入。
- `specialist-team-mode`：用户可在原有会话中持续调整目标，由主代理协调内置工作者、审查者和测试工作者。

### Modified Capabilities

- `fork-runtime`：内置双顾问同样适用于 `/team`，保留现有配置优先级、验收提醒和取消规则。

## Impact

影响需求模式的工具选择、提示词和写入范围，以及工作模式入口；不引入安装依赖，也不改变原生工具在其他模式中的行为。交付验收见[任务清单](tasks.md#4-集成验收)。
