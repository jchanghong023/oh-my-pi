# Spec Delta

## ADDED Requirements

### Requirement: 内置 OpenSpec 快速流程

OMP MUST 随内置 OpenSpec 提供名为 `fast` 的流程，无需项目安装或复制流程文件。探索后仅在用户明确选择 `fast` 时才用它创建变更；未选择时沿用项目默认流程。`fast` 的规划正文 MUST 只包含沿用现有需求和场景格式的规格差异及沿用复选框格式的 `tasks.md`，两类产物就绪后才进入实施。

#### Scenario: 在无本地流程定义的项目显式选用

- **WHEN** 用户通过 `/skill:openspec-explore` 明确选择 `fast` 并要求创建规格和任务，且项目没有自定义流程
- **THEN** OMP 使用随包的 `fast`，由工具生成记录所选流程的 `.openspec.yaml`，只编写 `specs/<capability-path>/spec.md` 和 `tasks.md` 两类正文，不生成 `proposal.md` 或 `design.md`。

#### Scenario: 未指定流程

- **WHEN** 用户未指定流程就创建变更
- **THEN** 仍使用项目配置的默认流程；没有另设默认流程的项目仍用 `spec-driven`，不会自动切换到 `fast`。

#### Scenario: 规格差异未就绪

- **WHEN** 用户尝试实施 `fast` 变更，但规格差异或任务清单尚未就绪
- **THEN** 实施入口报告缺失产物，不开始实施。

### Requirement: 快速流程的校验和归档

`fast` 变更 MUST 沿用现有规格差异校验、任务跟踪和归档技能。按现有归档技能选择同步规格时，MUST 在移动变更前把规格差异合入正式规格并核对结果。

#### Scenario: 校验并归档已完成的快速变更

- **WHEN** 用户已完成 `fast` 变更的任务、通过现有校验，并通过归档技能选择同步规格
- **THEN** 正式规格反映差异所描述的行为，未被差异涉及的内容保留；同步核对成功后，变更连同规格差异与已完成的任务清单移入归档。
