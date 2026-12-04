# Proposal

## Why

范围明确的小改动仍需要把用户可见行为同步进正式规格，但为此单独撰写提案和设计会重复已在探索阶段确认的内容。把 `fast` 随 OMP 发布，可让使用内置 OpenSpec 的项目直接选用，无需各自维护流程配置。

## What Changes

- 新增内置 `fast` 流程。用户仍从 `/skill:openspec-explore` 讨论，明确选择 `fast` 后才用它创建变更；不改变默认 `spec-driven` 或项目既有流程设置。
- `fast` 只编写规格差异和任务清单，沿用现有需求、场景和复选框格式。工具继续生成 `.openspec.yaml`，不生成 `proposal.md` 或 `design.md`。
- 沿用现有实施、校验和归档入口。按带同步的归档流程将差异合入正式规格，核对成功后再移动变更目录。
- 不添加命令，不改变已初始化项目的配置、同名流程的解析优先级或示例中的「每轮耗时」默认值。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `bundled-workflows`：在内置 OpenSpec 增加可显式选用的 `fast`，约定其规划产物及实施、校验和归档行为。

## Impact

涉及 OMP 随包发布的 OpenSpec 流程定义、模板和探索技能说明；复用现有工具、资源打包和规格同步机制。验收覆盖无本地流程定义的项目、默认流程不变及从实施到正式规格更新的完整路径。
