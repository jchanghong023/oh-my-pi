# Spec Delta

## ADDED Requirements

### Requirement: 内置 OpenSpec 工具

OMP MUST 默认提供权限与 `read` 相同的顶层 `openspec` 工具。工具 MUST 直接执行初始化、查询、新建变更、状态、工件指引、验证和归档，不设置审批或确认。工具 MUST 使用结构化参数和结果，在 OMP 进程内直接调用随包 OpenSpec 核心，不接受任意命令，不调用 Bash 或 CLI，不启动子进程。工件正文 MUST 继续由原生 `write` / `edit` 写入，生成的文档正文使用简体中文。

#### Scenario: 禁用 Bash 后完成工作流
- **WHEN** 用户在未额外安装 OpenSpec 或 Node.js 且禁用 Bash 的 OMP 会话中使用内置 OpenSpec 技能
- **THEN** 模型直接调用 `openspec` 完成初始化、查询、创建、状态检查、获取指引、验证和归档，用原生 `write` / `edit` 写入工件正文，OpenSpec 调用不启动子进程。

#### Scenario: 不需要额外的工具交互
- **WHEN** 模型在默认会话中调用 `openspec` 执行任一受支持的动作
- **THEN** 工具直接返回结构化结果或诊断，不要求用户审批或确认。

#### Scenario: 不支持任意命令
- **WHEN** 调用提交未知动作、原始命令或 CLI 参数列表
- **THEN** 工具拒绝请求，不执行命令，也不写入项目。

#### Scenario: CLI 入口已移除
- **WHEN** 查询 OMP 已注册的子命令或尝试使用 `omp openspec`
- **THEN** `openspec` 不作为子命令注册，没有兼容入口或 CLI 回退；Shell 补全等终端专用功能不由工具提供。

## REMOVED Requirements

### Requirement: 内置 OpenSpec

**Reason**: `omp openspec` 子命令不再交付。

**Migration**: 使用内置 OpenSpec 技能或由模型直接调用 `openspec` 工具。
