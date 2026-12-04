# restricted-document-planning Specification

## Purpose

用户可以独立进入需求访谈，沿用 Vibe 的终端交互和派工方式查证业务事实、确认需求，最后只向当前项目的 `requirements/` 保存已获授权的需求稿。

## Requirements

### Requirement: 内置需求模式沿用 Vibe

fork MUST 内置 `/requirements`，无需额外安装或配置，沿用 `/vibe` 的补全、进入、退出、会话恢复和显示，可附带首条任务，不新增界面。`/vibe`、`/requirements`、`/team` 在同一会话内 MUST 互斥。

`/requirements` MUST 复用上游 Vibe 的内置主代理和派工方式，可派默认 `scout` 只读调研。OMP MUST NOT 提供 `/proposal` 模式或旧 `openspec_plan` 工具；标准 OpenSpec 工具和技能保持不变。

#### Scenario: 进入、恢复与退出
- **WHEN** 用户进入 `/requirements`，随后切换会话并恢复，最后退出模式
- **THEN** 附带的首条任务只提交一次，恢复和退出沿用 `/vibe`；进入和恢复提示标明 `/requirements` 与只读 `scout`，退出提示标明退出的是 `/requirements`，不得误报为普通 `/vibe`。未附带任务时等待用户输入。其他工作模式的提示不变。

### Requirement: 需求模式限制可写目录

`/requirements` MUST 使用原生 `write` / `edit`，只允许写入当前项目的 `requirements/`，模式提示词 MUST 说明写入边界。以会话主工作目录所在的 Git 仓库根为项目根，无 Git 仓库时用主工作目录。

执行层 MUST 检查实际目标，包括解析后的符号链接及多文件补丁中的每个路径。`/add-dir` 不得扩大可写范围。工具名、描述、参数以及原生 Diff、预览和历史回放 MUST 保持不变。其他模式的写入行为不变。

#### Scenario: 目录内写入和编辑
- **WHEN** 在文档模式按工作流发出指向该模式可写目录内文件的 `write` 或 `edit` 调用
- **THEN** 原生工具正常写入或编辑，并按原生方式显示结果。

#### Scenario: 拒绝目录外写入或编辑
- **WHEN** 任一实际目标位于当前模式的可写目录外，包括指向目录外的符号链接、附加目录和 `openspec/`
- **THEN** 工具拒绝整次调用，不创建目录、不修改文件。

### Requirement: 需求提示词引导先调研再访谈

主代理直接调研 MUST 仅用 `read` 读取位置已知的资料。收到议题后 MUST 拆出至少三个独立调查任务，在可用后台槽位内立即并行派给默认 `scout`；因上限未派出的任务 MUST 在有槽位后补派。有更多可独立核实的关键问题时继续拆分并行，不把三个当上限。`scout` MUST 按需搜索本地资料、已启用且授权的只读 MCP 和允许访问的网络，区分证据、不可用来源和未知事实。MUST 遵守离线和来源权限，不向未经授权的外部服务提交内网信息。源码和 OpenSpec 均非前置条件。

模式提示词 MUST 直接包含 `jch-grill-me` 的访谈规则，不加载技能。主代理每轮只问前置条件已满足的业务决策，逐题编号并给出建议答案，待用户回答后再追问依赖项。发现关键事实缺口时 MUST 立即把可独立查的问题并行派给 `scout`，不问用户本可查证的事实。技术选型和实现细节留给方案阶段。

#### Scenario: 项目只有业务资料
- **WHEN** 用户提出议题，项目没有源码和 OpenSpec，存在可访问的业务文档、知识库或网络资料
- **THEN** 主代理并行派 `scout` 从可用来源取证，并根据结果与用户澄清真实的业务问题和期望结果。

#### Scenario: MCP 与网络都有可独立查证的资料
- **WHEN** 多个关键问题需要搜索，存在已授权的只读 MCP 和允许访问的网络来源
- **THEN** 主代理直接并行派 `scout` 按问题查对应来源，不先自行逐项搜索；`scout` 回报各自的来源和未知项。有渠道禁用或不可用时，不绕过限制，其余授权渠道继续查证。

#### Scenario: 访谈中发现需要核实的事实
- **WHEN** 某个问题依赖尚未查证的事实，但还有独立的待决事项
- **THEN** 主代理派 `scout` 补查，只推迟依赖这些事实的问题，本轮继续提出其他已满足前置条件的问题。

#### Scenario: 多轮访谈按需参考完整提问示例
- **WHEN** 主代理准备首轮访谈问题，或后续轮次需要参考但示例已不可见
- **THEN** 主代理用 `read` 读取独立内置的 Markdown 提问示例；示例不随模式提示词注入，正文仍在上下文中时不重复读取。已确认的事项不重问，除非用户改变前提。

#### Scenario: 需求已澄清
- **WHEN** 已无影响需求稿的待决事项
- **THEN** 主代理结束访谈并展示草稿与拟保存路径；不将访谈完成视为授权保存。

### Requirement: 需求模式仅保存已确认的稿件

主代理 MUST 在对话中展示完整正文和 `requirements/<议题>/requirement.md` 的实际目标，已有文件时说明将更新。用户明确确认正文和路径后，直接用原生工具保存，缺少目录时一并创建。无法保存或未获确认时，稿件留在对话中。

#### Scenario: 项目尚无需求目录
- **WHEN** 用户明确确认正文和合法路径，且 `requirements/` 或议题子目录不存在
- **THEN** 工具直接创建所需目录并保存已确认的版本，即使项目没有 `openspec/`，也无需初始化 OpenSpec 或再次询问。

#### Scenario: 未确认
- **WHEN** 用户未确认当前正文和目标、取消确认，或只确认了此前版本
- **THEN** 主代理不发起写入。

### Requirement: 需求模式保持主代理工具与 MCP 访问边界

`/requirements` 活跃时，对主代理开放的模型工具 MUST 限于现有 `read`、可用时的 `todo`、原生 `write` / `edit` 和派工工具 `vibe_spawn`、`vibe_send`、`vibe_wait`、`vibe_list`、`vibe_kill`。工具注册、刷新或重新选择 MUST NOT 扩大该名单。Cursor 的原生 MCP 资源接口 MUST NOT 让需求模式主代理绕过 `read` 直接列举或读取资源。不得新增工具、改变原有 `read` 的行为或放宽写入范围。

#### Scenario: 调研期间添加或刷新 MCP 服务
- **WHEN** 用户在 `/requirements` 活跃期间添加并连通 MCP 服务，或服务工具列表刷新
- **THEN** 用户仍可管理服务；主代理不获得新增 MCP 工具。`scout` 仍可使用该服务已启用、已获授权且明确标为只读的工具，写入、删除及未标为只读的工具不开放。退出 `/requirements` 后，正常生效的工具选择和更新不丢失。

#### Scenario: Cursor 在需求模式请求原生 MCP 资源
- **WHEN** Cursor 在启用 `/requirements` 的主会话中通过原生接口请求列出或读取 MCP 资源，是否要求下载到磁盘均同样适用
- **THEN** 主会话不通过该接口向 Cursor 提供资源列表或内容。`scout` 已获授权的只读 MCP 能力及其他工作模式原有的 Cursor 资源行为不变。
