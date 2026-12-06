# Spec Delta

## MODIFIED Requirements

### Requirement: 需求模式限制可写目录

`/requirements` MUST 使用原生 `write` / `edit`，只允许创建或更新当前项目的 `docs/areq/<ir-id>/requirements.md`，模式提示词 MUST 说明写入边界。以会话主工作目录所在的 Git 仓库根为项目根，无 Git 仓库时用主工作目录。工具 MUST 只校验路径结构：`docs/areq/` 下恰好一级编号目录，文件名为 `requirements.md`；不校验编号格式或正文。

执行层 MUST 检查实际目标，包括解析后的符号链接及多文件补丁中的每个路径。`/add-dir` 不得扩大可写范围。工具名、描述、参数以及原生 Diff、预览和历史回放 MUST 保持不变。其他模式的写入行为不变。

#### Scenario: 目录内写入和编辑

- **WHEN** 在 `/requirements` 中调用原生 `write` 或 `edit`，且实际目标匹配项目内的 `docs/areq/<ir-id>/requirements.md`
- **THEN** 原生工具正常写入或编辑，并按原生方式显示结果。

#### Scenario: 拒绝目录外写入或编辑

- **WHEN** 任一实际目标不匹配，包括旧 `requirements/` 下的文件、缺少编号目录、多一层目录、文件名不同，或符号链接把实际目标带出允许路径（包括 `docs/` 指向项目外且 `areq/` 尚不存在）；附加目录和 `openspec/` 也不符合规则
- **THEN** 工具拒绝整次调用，不创建目录、不修改文件。

### Requirement: 需求模式仅保存已确认的稿件

每份需求 MUST 有用户提供或确认的 IR 编号。主代理 MUST 在对话中展示完整正文和 `docs/areq/<ir-id>/requirements.md` 的实际目标，已有文件时说明将更新。用户明确确认正文和路径后，直接用原生工具保存，缺少目录时一并创建。无法保存或未获确认时，稿件留在对话中。旧需求稿不自动迁移。

#### Scenario: 项目尚无需求目录

- **WHEN** 用户明确确认编号、正文和合法路径，且 `docs/areq/` 或编号目录不存在
- **THEN** 工具直接创建所需目录并保存已确认的版本，即使项目没有 `openspec/`，也无需初始化 OpenSpec 或再次询问。

#### Scenario: 未确认

- **WHEN** 用户尚未提供或确认编号、未确认当前正文和目标、取消确认，或只确认了此前版本
- **THEN** 主代理不发起写入。
