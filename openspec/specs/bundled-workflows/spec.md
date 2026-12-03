# bundled-workflows Specification

## Purpose

让用户直接调用随 OMP 交付的需求规划、代码组织、开发测试和工作流能力，不因功能迁移失去现有入口或被迫额外安装工具。

## Requirements

### Requirement: 内置 JCH 技能

OMP MUST 随应用提供 `/skill:jch-grill-me`、`/skill:jch-codebase-design` 和 `/skill:jch-run-csh-serial`。

#### Scenario: 手动使用与子代理发现
- **WHEN** 用户在普通会话手动调用 `jch-grill-me`，或主会话与子代理发现 `jch-codebase-design`
- **THEN** 前者可调用，后者可被主会话和子代理用于审视代码组织。

#### Scenario: 在内网 Team 会话中串行运行 C Shell 脚本
- **WHEN** 用户在公司内网模式的 `/team` 会话中手动调用 `/skill:jch-run-csh-serial` 执行 C Shell 脚本
- **THEN** 按依赖顺序逐步执行，使用正常的 C Shell 启动方式并核对业务日志。需要重试时从受影响的步骤继续。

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

### Requirement: 内置 Superpowers 和脚本入口

OMP MUST 随应用提供可手动调用的 Superpowers 技能，无需另装插件或联网；`omp superpowers` 支持执行和中止指定脚本。

#### Scenario: 运行脚本或报告不可用
- **WHEN** 用户运行清单内脚本，或脚本不在清单或缺少运行环境
- **THEN** 可运行脚本返回输出和退出结果；不可运行时说明原因，不静默下载补装。

### Requirement: Developer Test Agent

OMP MUST 提供可手动调用的 Developer Test Agent（如 `/dt`），用于 Python、Java、C/C++ 和 Go 的单元测试生成或修复、覆盖率报告和达标判断、断言审查。对于云端修复入口支持的语言，用户还可按云端结果修复。OMP MUST 同时提供 `/generate-dt-files`、`/generate-dt-dir`、`/incremental-dt` 和 `/cloud-dt-fix` 直接入口。

#### Scenario: 执行开发测试任务
- **WHEN** 用户针对受支持语言显式发起测试任务，或该操作所需的云端覆盖率工具缺失
- **THEN** 可执行时提供所请求的测试操作及结果；必需云端工具不可用时指出缺项，不声称完成云端验收。

#### Scenario: 按云端结果修复
- **WHEN** 用户提供受支持的语言和对应的云端结果，且所需工具可用
- **THEN** 可根据云端结果执行修复并报告结果。

#### Scenario: 批量生成单元测试
- **WHEN** 用户用 `/generate-dt-files <文件...>`、`/generate-dt-dir <目录>` 或 `/incremental-dt [--base <分支>]` 发起批量任务
- **THEN** 按文件顺序建立队列并串行调度 `developer-test-agent`，单个文件失败不阻塞后续文件，结束后输出统一执行报告。
- **AND** `/incremental-dt` 在宿主不提供 `ask` 时停止并说明原因，不自行猜测本地变更或分支对比模式。

#### Scenario: 直接调用云端修复
- **WHEN** 用户用 `/cloud-dt-fix <url>` 或 `/dt cloud-fix <url>` 发起修复
- **THEN** 两个入口使用同一套云端结果分类、工具预检和修复流程。
