# Spec Delta

## Purpose

用户可以独立选择需求访谈或 OpenSpec 方案规划。两种模式沿用 Vibe 的终端交互，需求稿保存在项目的 `requirements/` 下，OpenSpec 工件保存在项目的 `openspec/` 下。

## ADDED Requirements

### Requirement: 内置文档模式沿用 Vibe

fork MUST 内置 `/requirements` 和 `/proposal`，无需额外安装或配置。两者 MUST 沿用 `/vibe` 的补全、进入、退出、会话恢复和显示，可附带首条任务，不新增界面。两种模式独立，不自动切换，也不将另一模式的产出或确认作为前置条件。`/vibe`、`/requirements`、`/proposal`、`/team` 在同一会话内 MUST 互斥。

两个命令 MUST 复用上游 Vibe 的内置主代理和派工方式。`/requirements` 可派 `scout`，`/proposal` 可派 `scout` 和 `reviewer`，沿用原有子代理配置执行只读调研和审查。需求调研使用可访问的业务文档、只读知识库和网络资料。

#### Scenario: 进入、恢复与退出
- **WHEN** 用户进入一个文档模式，随后切换会话并恢复，最后退出模式
- **THEN** 附带的首条任务只提交一次，恢复和退出沿用 `/vibe`，只显示当前模式和对应工作者；未附带任务时等待用户输入。

### Requirement: 两种文档模式各自限制可写目录

两个模式 MUST 使用内置 `write` / `edit`，模式提示词 MUST 说明各自的写入边界。`/requirements` 只允许写入当前项目的 `requirements/`。以会话主工作目录所在的 Git 仓库根为项目根，无 Git 仓库时用主工作目录。`/proposal` 只允许写入从会话主工作目录向上找到的最近一个已有 OpenSpec 项目的 `openspec/`。

执行层 MUST 检查实际目标，包括解析后的符号链接及多文件补丁中的每个路径。`/add-dir` 不得扩大可写范围。工具名、描述、参数以及原生 Diff、预览和历史回放 MUST 保持不变。其他模式的写入行为不变。

#### Scenario: 目录内写入和编辑
- **WHEN** 在文档模式按工作流发出指向该模式可写目录内文件的 `write` 或 `edit` 调用
- **THEN** 原生工具正常写入或编辑，并按原生方式显示结果。

#### Scenario: 拒绝目录外写入或编辑
- **WHEN** 任一实际目标位于当前模式的可写目录外，包括指向目录外的符号链接、附加目录和另一文档模式的写入目录
- **THEN** 工具拒绝整次调用，不创建目录、不修改文件。

### Requirement: 需求提示词引导先调研再访谈

`/requirements` 的提示词 MUST 在收到议题后并行派出至少三个默认 `scout`，分别调查不同的业务问题。调研使用可访问的文档、知识库或网络资料，区分已核实的事实、未知项和不可用来源。需求调研和审阅以业务资料和用户访谈为依据，源码和 OpenSpec 均非前置条件。

主代理 MUST 结合调查结果加载 `jch-grill-me`。访谈从实际遇到的情形、现有做法和问题的影响切入，帮助用户说清核心需求、期望结果、优先级、边界和可观察的验收标准。用户提出具体做法时，主代理 MUST 追问它要解决的业务问题，技术选型和实现细节留给方案阶段。

#### Scenario: 项目只有业务资料
- **WHEN** 用户提出议题，项目没有源码和 OpenSpec，存在可访问的业务文档、知识库或网络资料
- **THEN** 主代理并行派 `scout` 从可用来源取证，并根据结果与用户澄清真实的业务问题和期望结果。

### Requirement: 需求模式仅保存已确认的稿件

主代理 MUST 在对话中展示完整正文和 `requirements/<议题>/requirement.md` 的实际目标，已有文件时说明将更新。用户明确确认正文和路径后，直接用原生工具保存，缺少目录时一并创建。无法保存或未获确认时，稿件留在对话中。

#### Scenario: 项目尚无需求目录
- **WHEN** 用户明确确认正文和合法路径，且 `requirements/` 或议题子目录不存在
- **THEN** 工具直接创建所需目录并保存已确认的版本，即使项目没有 `openspec/`，也无需初始化 OpenSpec 或再次询问。

#### Scenario: 未确认
- **WHEN** 用户未确认当前正文和目标、取消确认，或只确认了此前版本
- **THEN** 主代理不发起写入。

### Requirement: 方案模式默认加载 OpenSpec 探索技能

进入 `/proposal` 后，处理首条任务前 MUST 复用现有 autoload 加载会话中的 `openspec-explore`。技能即使在常规技能目录中隐藏，正文也 MUST 进入模式上下文，且保持原有可见性设置。模式提示词补充工具用途、写入边界和可选审查，探索与记录沿用原技能。收到议题后，主代理 MUST 将可独立调查的项目背景问题并行派给只读 `scout`，汇总证据后再澄清取舍或起草工件。方案模式可以直接接受议题。

#### Scenario: 只讨论设计
- **WHEN** 用户进入 `/proposal` 并询问如何设计，未要求保存
- **THEN** 主代理按 `openspec-explore` 调研并在对话中给出方案，不创建变更、不写文件。

#### Scenario: 方案有多项独立的调查问题
- **WHEN** 用户提出方案议题，项目背景、既有规范或现有行为中有多项可独立核实的问题
- **THEN** 多个 `scout` 并行调查各自的问题，主代理汇总证据后再给出建议或按授权记录工件。

#### Scenario: 技能在常规目录中隐藏
- **WHEN** `openspec-explore` 已被会话发现但在常规技能目录中隐藏，用户用 `/proposal` 提交首条任务
- **THEN** 模式在处理任务前自动加载技能正文，用户无需手动调用，技能目录的可见性保持原样。

### Requirement: 方案模式直接使用内置 OpenSpec 工具

`/proposal` MUST 直接使用内置 `openspec` 查询项目与变更、创建变更、获取状态和工件指引，并在需要时校验工件路径和验证变更。只有用户明确要求创建变更或记录方案时，才可执行对应写入。工件正文 MUST 通过原生 `write` / `edit` 写入，范围为当前项目的 `openspec/`。模式不提供 `bash` 或 `openspec_plan`，不得执行代码实现；执行层 MUST 拒绝 `openspec` 的 `init` 和 `archive` 动作。

用户要求完整方案时，主代理 MUST 按 `openspec-propose` 和项目 schema 的依赖顺序补齐所需工件。用户只要求记录部分工件时，MUST 按 `openspec-explore` 确认并处理对应范围。

#### Scenario: 写入用户要求的工件
- **WHEN** 当前项目已有 OpenSpec，用户明确要求创建变更或记录指定工件
- **THEN** 主代理直接调用 `openspec`，遵循工作流的依赖和输出规则，用 `write` / `edit` 保存所需正文；需要验证时调用 `openspec` 的 `validate` 动作。

#### Scenario: 找不到 OpenSpec 项目
- **WHEN** 用户进入 `/proposal`，但从会话主工作目录无法定位 OpenSpec 项目
- **THEN** 主代理可以继续在对话中探讨，工具不会创建 `openspec/` 或写入文件。

#### Scenario: 模式内尝试初始化或归档
- **WHEN** 在 `/proposal` 中调用 `openspec` 的 `init` 或 `archive`
- **THEN** 工具在执行前拒绝调用，不修改文件。

### Requirement: 方案写完后由用户选择是否审查

完整方案的所需工件全部完成或按技能规则跳过且无阻塞项后，主代理 MUST 询问用户是否安排三个并行的 `reviewer`。用户同意后，三个 `reviewer` MUST 只读检查同一版工件，分别覆盖需求与规格、技术可行性、风险与验收。

审查完成后，主代理 MUST 汇总意见。需要更新文档时，MUST 按 `openspec-explore` 说明涉及的变更、工件和拟修改内容，待用户选定范围后，仅写入所选修改。用户已明确选择的范围无需重复确认。

#### Scenario: 用户选择审查
- **WHEN** 完整方案的所需工件已处理完毕且无阻塞项，用户同意审查
- **THEN** 主代理并行派出三个只读 `reviewer` 审查同一版工件，并汇总意见。

#### Scenario: 用户未同意审查
- **WHEN** 用户拒绝或尚未同意审查
- **THEN** 主代理不派出 `reviewer`。

#### Scenario: 用户只采纳部分审查意见
- **WHEN** 用户从汇报的审查建议中选定部分工件和修改
- **THEN** 主代理按技能检查所选工件的指引和目标路径，只更新用户选定的内容，无需逐个文件重复确认。
