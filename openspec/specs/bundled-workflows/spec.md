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

### Requirement: 内置 OpenSpec 快速流程

OMP MUST 随内置 OpenSpec 提供名为 `fast` 的流程，无需项目安装或复制流程文件。探索后仅在用户明确选择 `fast` 时才用它创建变更；未选择时沿用项目默认流程。`fast` 的规划正文 MUST 只包含沿用现有需求和场景格式的规格差异及沿用复选框格式的 `tasks.md`。任务清单 MUST 以规格差异为前置，两类产物均存在后才允许进入实施。

#### Scenario: 在无本地流程定义的项目显式选用
- **WHEN** 用户通过 `/skill:openspec-explore` 明确选择 `fast` 并要求创建规格和任务，且项目没有自定义流程
- **THEN** OMP 使用随包的 `fast`，由工具生成记录所选流程的 `.openspec.yaml`，只编写 `specs/<capability-path>/spec.md` 和 `tasks.md` 两类正文，不生成 `proposal.md` 或 `design.md`。

#### Scenario: 未指定流程
- **WHEN** 用户未指定流程就创建变更
- **THEN** 仍使用项目配置的默认流程；没有另设默认流程的项目仍用 `spec-driven`，不会自动切换到 `fast`。

#### Scenario: 规格差异未就绪
- **WHEN** 用户尝试实施 `fast` 变更，但规格差异或任务清单尚未写入
- **THEN** 实施入口报告缺失产物，不开始实施；即使已有 `tasks.md`，缺少规格差异仍会阻止实施。

### Requirement: 快速流程的校验和归档

`fast` 变更 MUST 沿用现有规格差异校验、任务跟踪和归档技能。按现有归档技能选择同步规格时，MUST 在移动变更前把规格差异合入正式规格并核对结果。

#### Scenario: 校验并归档已完成的快速变更
- **WHEN** 用户已完成 `fast` 变更的任务、通过现有校验，并通过归档技能选择同步规格
- **THEN** 正式规格反映差异所描述的行为，未被差异涉及的内容保留；同步核对成功后，变更连同规格差异与已完成的任务清单移入归档。

### Requirement: 内置 Superpowers 和脚本入口

OMP MUST 随应用提供可手动调用的 Superpowers 技能，无需另装插件或联网；`omp superpowers` 支持执行和中止指定脚本。

#### Scenario: 运行脚本或报告不可用
- **WHEN** 用户运行清单内脚本，或脚本不在清单或缺少运行环境
- **THEN** 可运行脚本返回输出和退出结果；不可运行时说明原因，不静默下载补装。

### Requirement: Developer Test Agent

OMP MUST 提供可手动调用的 Developer Test Agent（如 `/dt`），用于 Python、Java、C/C++ 和 Go 的单元测试生成或修复、覆盖率报告和达标判断、断言审查。OMP MUST 同时提供 `/generate-dt-files`、`/generate-dt-dir` 和 `/incremental-dt` 直接入口。

#### Scenario: 执行开发测试任务
- **WHEN** 用户针对受支持语言显式发起测试任务，或该操作所需的本地工具缺失
- **THEN** 可执行时提供所请求的测试操作及结果；必需工具不可用时指出缺项，不声称完成验收。

#### Scenario: 批量生成单元测试
- **WHEN** 用户用 `/generate-dt-files <文件...>`、`/generate-dt-dir <目录>` 或 `/incremental-dt [--base <分支>]` 发起批量任务
- **THEN** 按文件顺序建立队列并串行调度 `developer-test-agent`，单个文件失败不阻塞后续文件，结束后输出统一执行报告。
- **AND** 文件和目录入口支持 Python、Java、C/C++ 和 Go；`/incremental-dt` 只将变更的 Java 和 Python 业务源码纳入队列。增量入口先用 `ask` 确认本地变更或分支对比；宿主不提供 `ask` 时停止并说明原因，不猜测模式。

### Requirement: 按需使用 jch-web-api 分析网站网络数据

OMP MUST 内置 `/skill:jch-web-api`，保留手动调用，并在允许自动发现技能的会话中向模型提供技能名称和适用场景，按需加载正文。技能 MUST 以真实网络请求和响应为业务数据来源，不预设网站类型、请求方法或固定操作顺序。盘点网站接口时，技能 MUST 默认只分析和列出返回 JSON 或 JSONP 的接口；查询、提取或汇总网站业务数据不限制响应格式。AI 自主选择已有能力，在本地筛选和处理数据，避免把无关流量或整份大响应送入模型上下文。

#### Scenario: 自动发现与手动调用
- **WHEN** 普通或公司内网模式允许自动发现技能，用户要求查询、提取或汇总网站业务数据，或分析网站接口
- **THEN** 主会话和子代理可自行选用 `jch-web-api`，无需用户点名；仅浏览网页、检查布局或执行简单页面操作时不自动加载
- **AND** 用户仍可通过 `/skill:jch-web-api` 手动调用；`--pi` 下仍仅限手动调用

#### Scenario: 盘点网站接口
- **WHEN** 用户要求盘点网站接口，且未明确要求其他响应格式
- **THEN** 依据实际响应正文区分纯 JSON 和由回调函数包装的 JSONP，两者均纳入；响应头只用于筛选候选，证据不足时标为未确认。HTML 等其他格式只有在用户明确要求时才纳入
- **AND** 分析 JSONP 只提取回调参数中的 JSON 数据，不执行响应脚本

#### Scenario: 抓包覆盖不足
- **WHEN** 当前浏览器无法捕获分析所需的请求或响应正文
- **THEN** 在授权范围内换用能捕获所需证据的浏览器复测只读操作；仍无法确认时明确报告未观测到，不断言接口不存在

#### Scenario: 复用已有数据或按需查询
- **WHEN** 用户调用技能后，已观察到的响应包含目标数据，或只覆盖部分需求
- **THEN** 优先复用已有数据；需要补充时，优先在当前授权范围内直接调用已观察且确认只读的接口，不凭请求方法推断读写性质，不猜测接口或重复逐页操作

#### Scenario: 数据由交互触发
- **WHEN** 打开页面、输入关键词、提交查询或翻页等操作触发请求
- **THEN** 按操作区分新增请求和响应，报告经实际观察确认的触发动作和返回内容；可借助页面结构或截图定位控件，但不能用它们替代网络证据

#### Scenario: 接口用途未确认
- **WHEN** 已观察到接口请求和响应，但证据不足以确认用途
- **THEN** 报告已观察到的返回内容并标注用途未确认，不仅凭接口名称推断

#### Scenario: 探索可能改变业务状态
- **WHEN** 发现接口需要真实提交、自动保存或其他可能产生业务副作用的操作，而用户只要求分析
- **THEN** 停止该操作并说明需要的授权，不为观察流量自行提交或重放；只报告实际观察到的结果
