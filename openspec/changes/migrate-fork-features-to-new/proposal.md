# Proposal

> 下文沿用迁移时的分支名：当时的 `new` 现为 `main`，当时的 `main` 现为 `dev`。

## Why

`main` 承载日常使用的 fork 功能，但与上游差异过大，持续同步和维护的成本高。现有 `new` 基本等同于 `upstream` 基线，适合作为接替 `main` 的维护分支：保留日常依赖的功能，减少需要长期维护的代码差异。

## What Changes

- 原迁移范围以 [`USER_FEATURES.md`](../../../USER_FEATURES.md) 为准，在现有 `new` 上逐项保留清单规定的入口、默认行为、平台条件和用户可见结果；`new` 已有等价行为时不改。
- 不合并 `main`，不重建 `new`。优先复用上游设置和接口；`main` 的实现能以较小差异接入就直接迁移，过度设计就精简，架构不适合 `new` 就按上游接口重写。只引入清单功能运行和交付必需的实现、配置与资源，不迁清单外功能或与交付无关的构建、发布、CI 改动；`local`、`cnb`、`pack:sdk` 属于清单交付链路。
- 补充迁移复核发现、并已补入清单的用户行为与交付入口：fork 核心快捷键默认、`-P` profile 短参数、内网 `knowledge` MCP、程序状态关闭时的 OSC 7501 查询门控、紧凑状态区（持久摘要、OMP 动作与结果、任务／工具内容、状态区唯一性与模式隔离）、转录重放与显示切换、取消／失败状态投影、`omp update` 的二进制下载证书边界与 TTY 字节进度，以及 `local`、`cnb`、`pack:sdk` 三个开发／发布入口；并收口 `cad32664e` 复查发现的运行时与显示缺陷。
- 将紧凑状态区从最多五行扩为六行：前两行不变，后四行仍优先显示任务；工具可见性与 `concise` 一致，每次调用只显示一行摘要，移除旧的末尾输出预览及其保留链路。文件工具同时显示路径和意图，删除和移动复用上游图标；不改变 `bash` 路径处理、`concise` 模式或实时差异区。
- 仅在紧凑内容区隐藏主代理未在等待的运行中子代理 `bg` 行，避免重复显示并挤占工具摘要；专门的子代理区保持不变。
- 复核并恢复现有底栏模型段（UF-07）在 `dev` 的默认展示：并列显示模型图标与名称、思考图标与等级文字；保留用户显式开启的紧凑等级显示，不新增底栏段。
- 增加 `task.eager` 的模式默认值：公司内网模式（`OMP_OFFLINE`）默认 `always`，其他环境（含仅 `--offline`）默认 `preferred`；显式配置优先，`default` 仍可手动选择；不改提示词、提醒注入和 task 工具逻辑。
- 收口 UF-38 的内网 URL 读取：设置 `OMP_OFFLINE` 时保留可用的 HTTP(S) 直读，不把目标 URL 交给第三方远程阅读器；普通模式及仅指定 `--offline` 时的读取行为不变。在根 `AGENTS.md` 的 Fork Rules 说明两种离线设置不可互相替代。
- 在同一变更中单独调整上游已有的 `/vibe`：主代理委派调查和执行，负责整合与验收。仅调整该模式的提示词，不迁移新命令，不改变工具权限或其他模式。
- 单独登记已由独立提交引入的 `/vibe` worker 周期进度提示，保留现有请求内提示与进度入口；这不是扩大 4.9 的提示词调整，也不在本轮重写运行时机制。
- 单独登记已由独立提交引入的 Todo 操作指引：精确标题、查看后重试、追加／移除修订与初始化重置说明，以及无效追加参数的示例反馈；保留现有合法操作，不混同 UF-01 的 HUD 刷新。
- 新增根 `package.json` 的 `test:changed` 开发入口：读取记录在 `package.json` 的固定上游基线 SHA，校验其为 `HEAD` 的祖先后交给 Bun 原生选择；缺失或无效时不回退、不联网；不保证覆盖导入图外或 Bun 未识别的跨包依赖；支持文件级并行，可透传 `--parallel=N` 覆盖 worker 数；不改 CI、现有 TypeScript 测试入口和 Rust 入口。
- 不迁移 `main` 的测试和测试基础设施。优先用 `new` 已有的相关检查及实际入口逐项验收；仅当有明确的用户可见回归风险且现有检查无法覆盖时，才新增最小测试并说明理由。Developer Test Agent 是清单中的产品功能，不属于被排除的仓库测试。
- 原计划在清单逐项验收后，将日常使用和维护从当时的 `main` 切到 `new`；迁移方案本身不删除分支，也不修改远端默认分支。

## Capabilities

### New Capabilities

- `terminal-interaction`：显示模式、紧凑六行状态区（持久摘要、OMP 动作、任务／单行工具摘要）、实时文件差异、`/tree` 详情、输入框和底栏、轮次用时、界面语言、内网终端默认行为、核心快捷键默认和程序状态查询门控。
- `prompt-enhancement`：发送前用轻量模型改写当前草稿，保持原意、语言和显式约束，并在内网模式限制提供者。
- `personal-commands`：工作区写入范围提醒、会话工作树切换、最小改动指令、Linux 中文输入法排查和离线画板。
- `spec-driven-orchestration`：顺序循环提示词、无人值守目标、深度思考、多步统筹和预设工作流程，保留中止、阻塞及独立审批行为；补充 `/vibe` 的调查委派、证据回传与验收。
- `bundled-workflows`：内置 JCH 技能、OpenSpec 命令和技能、Superpowers 技能及其脚本入口、Developer Test Agent。
- `numbered-room-collaboration`：可信隔离内网中的编号房开房、加入、实时协作、离开和关房。
- `openwiki`：内置仓库 Wiki 生成和更新、只读查询、可视化及静态导出。
- `model-providers`：Windows CodeAgent 和 Ascend、内网公司模型及角色默认和限额、未知模型思考探测、会话记忆向量默认与内网回退。
- `fork-runtime`：内网模式和凭据隔离、配置与运行数据目录、原生产物缓存位置、启动与子代理委托默认值、后台任务上限、按需 Python 探测、Windows 代理与 OMP 的 HTTPS 策略、运行诊断日志、profile 短参数、内网知识 MCP 和 Todo 操作指引。
- `standalone-distribution`：Windows x64 和 Linux glibc x64 的 CNB 独立安装、更新检查和原位更新、Browser Relay 同步、二进制下载证书边界、TTY 字节进度及安装日志。
- `fork-release-tooling`：Windows 本地安装、CNB 发布和 Windows/Linux SDK 打包入口。
- `local-change-testing`：以当前分支与 `upstream/main` 的 merge-base 为基准，复用 Bun 的变更选择和文件级并行；不改变 CI、现有测试入口和 Rust 入口。

### Modified Capabilities

无。规划时 `new` 尚无已登记的 OpenSpec 能力；当时 `main` 的规格只作为清单范围内的行为参考，不整体迁移。

## Impact

涉及 `packages/coding-agent` 的 TUI、会话、命令、配置、MCP 发现与内置工作流，模型目录与提供者、共享运行环境，以及独立安装、更新、CNB 发布和 SDK 打包所需的根脚本及资源。保留上游协议和清单外默认行为；内网凭据不得向公网刷新，安装器和更新器在直接发起的发行元数据、跳转和二进制下载请求上跳过 TLS 证书校验，保留适用的产物完整性校验。
