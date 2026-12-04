# Spec Delta

## ADDED Requirements

### Requirement: 需求模式保持主代理工具与 MCP 访问边界

`/requirements` 活跃时，对主代理开放的模型工具 MUST 限于现有 `read`、可用时的 `todo`、原生 `write` / `edit` 和派工工具 `vibe_spawn`、`vibe_send`、`vibe_wait`、`vibe_list`、`vibe_kill`。工具注册、刷新或重新选择 MUST NOT 扩大该名单。Cursor 的原生 MCP 资源接口 MUST NOT 让需求模式主代理绕过 `read` 直接列举或读取资源。不得新增工具、改变原有 `read` 的行为或放宽写入范围。

#### Scenario: 调研期间添加或刷新 MCP 服务
- **WHEN** 用户在 `/requirements` 活跃期间添加并连通 MCP 服务，或服务工具列表刷新
- **THEN** 用户仍可管理服务；主代理不获得新增 MCP 工具。`scout` 仍可使用该服务已启用、已获授权且明确标为只读的工具，写入、删除及未标为只读的工具不开放。退出 `/requirements` 后，正常生效的工具选择和更新不丢失。

#### Scenario: Cursor 在需求模式请求原生 MCP 资源
- **WHEN** Cursor 在启用 `/requirements` 的主会话中通过原生接口请求列出或读取 MCP 资源，是否要求下载到磁盘均同样适用
- **THEN** 主会话不通过该接口向 Cursor 提供资源列表或内容。`scout` 已获授权的只读 MCP 能力及其他工作模式原有的 Cursor 资源行为不变。

## MODIFIED Requirements

### Requirement: 内置需求模式沿用 Vibe

fork MUST 内置 `/requirements`，无需额外安装或配置，沿用 `/vibe` 的补全、进入、退出、会话恢复和显示，可附带首条任务，不新增界面。`/vibe`、`/requirements`、`/team` 在同一会话内 MUST 互斥。

`/requirements` MUST 复用上游 Vibe 的内置主代理和派工方式，可派默认 `scout` 只读调研。OMP MUST NOT 提供 `/proposal` 模式或旧 `openspec_plan` 工具；标准 OpenSpec 工具和技能保持不变。

#### Scenario: 进入、恢复与退出
- **WHEN** 用户进入 `/requirements`，随后切换会话并恢复，最后退出模式
- **THEN** 附带的首条任务只提交一次，恢复和退出沿用 `/vibe`；进入和恢复提示标明 `/requirements` 与只读 `scout`，退出提示标明退出的是 `/requirements`，不得误报为普通 `/vibe`。未附带任务时等待用户输入。其他工作模式的提示不变。
