# Proposal

## Why

`/requirements` 已能保存经过确认的 IR 需求，但不会把一个 IR 拆成可独立实施和验收的 SR。需要一个独立的方案阶段，输出方案文档而不修改原始需求或源码。

## What Changes

- 增加 `/solution`：主代理根据用户输入先找到已有需求文档，从所在目录确定 IR，再拆成至少一个 SR；自动分配 `SR-001` 起的编号，保留已有编号。
- 用户确认拆分、文档和目标路径后，在该 IR 下创建或维护 `sr-dependencies.json`，以及各 SR 的 `proposal.md`、`design.md`、`tasks.md`、`test-plan.md`、`spec.md`。
- 复用需求模式的交互、只读调研、受限工具集和原生写入门禁。工具检查项目 `docs/areq/` 内的固定路径结构；当前 IR 由主代理按提示词确定，不新增匹配器或绑定状态。
- 仅当用户明确要求审查或检查方案时，才派现有 `reviewer` 审查当前 IR 的已保存方案；保留其原有工具权限，不自动改稿。
- `/requirements` 的行为不变；不执行方案、不运行测试计划、不接入 OpenSpec 工件生成流程。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `restricted-document-planning`：在现有受限文档模式中增加 IR 到 SR 的方案阶段、材料维护、按需审查及其权限边界。

## Impact

涉及 fork 已扩展的工作模式登记、会话恢复、受限工具集、派工及目标路径校验。只新增方案主代理提示词；原生 `reviewer` 不作特殊处理。不新增工具、依赖、公共路径配置或独立工作流运行器。以已完成的 `use-ir-requirements-path` 为基础，保留上游 Vibe、既有代码审查、`/plan` 和标准 OpenSpec 工作流行为。
