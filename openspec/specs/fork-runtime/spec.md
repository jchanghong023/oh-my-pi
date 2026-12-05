# fork-runtime Specification

## Purpose

规定公司内网和普通模式的启动、数据目录、网络和诊断行为，保留用户可配置的运行默认值，并区分内网模式与单次模型离线设置。

## Requirements

### Requirement: 公司内网模式和单次离线

`OMP_OFFLINE` MUST 启用公司内网模式，优先使用本地资料、可用技能和已配置的内网服务；停用外部网页搜索和浏览器工具，保留已启用的 HTTP，不向公网刷新凭据。

#### Scenario: 组合使用内网模式与离线参数
- **WHEN** 只指定 `--offline`，或同时设置 `OMP_OFFLINE` 和 `--offline`
- **THEN** `--offline` 仅覆盖当次模型离线设置，不单独启用公司内网模式，且可与公司内网模式并用。

#### Scenario: Linux 与 csh 终端的提示词
- **WHEN** 公司内网模式在 Linux 上运行，或公司内网会话的登录 Shell 为 csh/tcsh
- **THEN** NFS、`/dev/shm` 和 `OMP_CONFIG_ROOT` 的 Linux 专用指引只在 Linux 注入；csh/tcsh 的语法指引按登录 Shell 判断，不受 Linux 条件限制。

### Requirement: Linux 公司内网 Agent Bash 默认 locale

仅当在 Linux 上启用公司内网模式且 Agent Bash 命令未显式指定 locale 时，OMP MUST 将该命令的 `LANG` 和 `LC_ALL` 默认设为 `en_US.UTF-8`。显式指定 locale 时 MUST 沿用既有优先级。手输 `!` 命令和其他运行模式或平台 MUST 保持既有 locale 行为。

#### Scenario: 内网 Agent Bash 调用 csh
- **WHEN** Linux 上以 `OMP_OFFLINE=1` 启动的 Agent Bash 调用 csh 脚本，且该命令未显式指定 locale
- **THEN** 脚本进程继承 `LANG=en_US.UTF-8` 和 `LC_ALL=en_US.UTF-8`，即使启动环境原有不同的 locale。

#### Scenario: 命令显式指定 locale
- **WHEN** Linux 公司内网模式下的 Agent Bash 命令显式指定 `LANG` 或任一 `LC_*` 变量
- **THEN** 命令指定的值照常生效，OMP 不注入 locale 默认值。

#### Scenario: 手输命令继承终端 locale
- **WHEN** Linux 公司内网模式下用户手输未显式指定 locale 的 `!` 命令
- **THEN** 命令照常继承终端的 locale，OMP 不注入 `en_US.UTF-8` 默认值。

#### Scenario: Linux 普通模式与单次模型离线
- **WHEN** Linux 上未启用公司内网模式，包括仅指定 `--offline`，且 Agent Bash 命令未显式指定 locale
- **THEN** `LANG` 和 `LC_ALL` 仍默认为 `C.UTF-8`。

#### Scenario: 非 Linux 平台
- **WHEN** 在 macOS 或 Windows 上启用公司内网模式，且 Agent Bash 命令未显式指定 locale
- **THEN** 仍使用各平台原有的 locale 默认值。

### Requirement: 内网 URL 读取不委托远程阅读器

公司内网模式 MUST 保留 `fetch.enabled` 已启用的 HTTP(S) 直读与本地提取。无论设置选择自动回退还是显式指定远程阅读器，`read` MUST NOT 将目标 URL 委托给远程阅读后端。

#### Scenario: 内网 URL 可直接读取
- **WHEN** 设置 `OMP_OFFLINE`、允许 URL 读取，且内网目标通过直接 HTTP(S) 返回可提取的内容
- **THEN** `read` 返回本地提取的内容，不调用远程阅读器。

#### Scenario: 本地提取不足或已显式选用远程阅读器
- **WHEN** 公司内网模式下，本地提取不足而普通模式会尝试远程回退，或用户设置了远程阅读器优先
- **THEN** `read` 不向远程阅读器发送目标 URL，仍返回直读所得内容或现有读取错误。

#### Scenario: 只启用单次模型离线
- **WHEN** 未启用 `OMP_OFFLINE`，包括仅在启动时指定 `--offline`
- **THEN** URL 读取沿用普通模式的后端配置及优先顺序。

### Requirement: 内网模型目录使用随包定义

公司内网模式 MUST 使用随包模型目录和内置的公司模型定义。公网模型目录的自动和显式刷新均停用。

#### Scenario: 公司内网模式启动或读取目录
- **WHEN** 设置 `OMP_OFFLINE` 后启动、恢复会话或读取模型目录
- **THEN** 使用随包定义，跳过公网模型目录（`catalog.stencil.so`）及其持久缓存读写。

### Requirement: 持久配置和内网运行数据

`OMP_CONFIG_ROOT` MUST 接受绝对路径和以 `~` 开头的路径，以指定配置、凭据及会话的持久目录。公司内网红区运行需要同时设置 `OMP_OFFLINE` 和可写的绝对配置路径。

#### Scenario: Linux 公司内网模式
- **WHEN** 在 Linux 上以公司内网模式运行
- **THEN** 默认将缓存、运行日志及统计数据放入 `/dev/shm/omp-<用户编号>`；配置、凭据和会话留在持久目录。

### Requirement: 原生产物缓存位置

OMP 的原生 addon 与 WASM grammar MUST 跟随 `OMP_CONFIG_ROOT`、profile 与 XDG 缓存位置。可执行 addon MUST NOT 放在可能以 `noexec` 挂载的 `/dev/shm`；grammar 目录 MUST 与 `pi-utils` 的 grammar 路径解析一致。

#### Scenario: 配置根、profile 与内网缓存
- **WHEN** 设置了 `OMP_CONFIG_ROOT` 或 profile，或在 Linux 公司内网模式运行
- **THEN** 已解压的 addon 位于持久或 XDG 缓存根；启用内网缓存时，grammar 目录使用 `/dev/shm/omp-<用户编号>`，并与 `getNativeGrammarsDir()` 指向同一位置。

### Requirement: 常用能力的运行默认值

OMP MUST 默认跳过启动设置向导、关闭语言服务和 AI 辅助提交；用户仍可手动打开向导或开启相关功能。

#### Scenario: 默认启动和显式启用
- **WHEN** 用户用默认设置启动，或显式开启语言服务或 AI 辅助提交
- **THEN** 默认不自动进入向导或启用上述能力；AI 辅助提交的开关同时约束 `/commit` 和 Eval 的提交入口。

### Requirement: Claude 用户技能默认发现

OMP MUST 默认发现 Claude Code 用户目录中的技能；在 Claude Code 来源内部，同名项目技能 MUST 优先于用户技能。

#### Scenario: 项目与用户技能同名
- **WHEN** Claude Code 用户目录有可用技能，且项目目录中存在同名技能
- **THEN** 使用项目技能；没有同名项目技能时仍可发现用户技能。

### Requirement: 所有会话关闭自动问题上报

OMP MUST 在所有会话、运行模式和子代理中关闭 `report_issue`，包括工具调用、Shell 工具命令和自动上报提示。显式配置 `dev.autoqa` 或 `PI_AUTO_QA` 也不能启用该工具。手动管理历史报告仍使用 `omp grievances`。

#### Scenario: 显式开启 Auto-QA
- **WHEN** 会话以 `dev.autoqa: true` 或 `PI_AUTO_QA=1` 启动、恢复或切换模式
- **THEN** 模型收到的工具、Shell 工具命令和提示词均不提供 `report_issue`。

### Requirement: 子代理委托默认值

用户未显式配置 `task.eager` 时，OMP MUST 按运行模式确定委托默认值：公司内网模式（`OMP_OFFLINE`）为 `always`，其他环境为 `preferred`。只指定 `--offline` MUST NOT 改变该默认值。显式配置的 `task.eager` MUST 优先，`default` MUST 仍可手动选择。该默认值 MUST NOT 改变提示词模板、提醒注入或 task 工具逻辑。

#### Scenario: 公司内网模式
- **WHEN** 设置 `OMP_OFFLINE` 且未显式配置 `task.eager`
- **THEN** 生效值为 `always`。

#### Scenario: 普通模式
- **WHEN** 未设置 `OMP_OFFLINE`（包括只指定 `--offline`）且未显式配置 `task.eager`
- **THEN** 生效值为 `preferred`。

#### Scenario: 显式配置优先
- **WHEN** 任一模式下显式配置 `task.eager` 为 `default`、`preferred` 或 `always`
- **THEN** 使用该显式值，模式默认值不覆盖它。

### Requirement: profile 短参数

CLI MUST 接受 `-P <名称>` 作为 `--profile <名称>` 的等价短参数，在启动前选择配置档；缺少值时 MUST 提示错误。`--` 之后的参数 MUST 原样传递。由子命令自己解析的参数 MUST NOT 被当作 profile 选择。

#### Scenario: 短参数与子命令边界
- **WHEN** 用户使用 `-P work` 启动，或在 `--` 之后、或子命令的参数位置出现 `-P`
- **THEN** 前者选择配置档 `work`；后者按普通参数处理，不改变 profile；缺少值时报告错误。

#### Scenario: 启动参数之后的子命令
- **WHEN** 用户在 `--cwd` 等启动参数之后调用 `openspec` 等子命令，且子命令参数含 `-P` 或 `--profile`
- **THEN** bootstrap 与最终分派使用一致的子命令边界，子命令及其后全部参数原样转发，不把子命令参数解析为 OMP profile。


### Requirement: 内网默认知识 MCP

公司内网模式 MUST 默认发现名为 `knowledge` 的 HTTP MCP 服务器，地址为 `http://10.239.93.104:9333/mcp`；普通模式 MUST NOT 注入该服务器。用户或项目配置的同名服务器 MUST 优先。

#### Scenario: 内网与普通模式
- **WHEN** 以公司内网模式启动，或以普通模式启动
- **THEN** 内网模式向 MCP 发现结果加入 `knowledge`；普通模式不加入；同名的高优先级配置覆盖内置项。

### Requirement: 主会话后台任务上限

OMP MUST 默认限制每个主会话同时运行至多 32 个后台任务，含派生任务，并允许调低上限。

#### Scenario: 后台工作达到上限
- **WHEN** 当前主会话的后台任务和派生任务合计达到其上限
- **THEN** 拒绝新后台任务。

### Requirement: 按需探测 Python

启动、创建或恢复会话 MUST 不探测 Python，实际运行 Python Eval 时才探测。

#### Scenario: Linux 公司内网 Python Eval
- **WHEN** 在 Linux 公司内网模式下首次实际运行 Python Eval
- **THEN** 优先尝试预设的 Python 3.11 路径，不可用时再查找兼容解释器。

#### Scenario: 回退解释器清理旧环境
- **WHEN** Linux 公司内网模式使用预设或 PATH 回退解释器，且启动环境带有 `PYTHONPATH` 等变量
- **THEN** 回退候选在去重前清除 `PYTHONPATH`、`PYTHONHOME`、`VIRTUAL_ENV`、`CONDA_PREFIX` 和 `CONDA_DEFAULT_ENV`；显式选择的 venv 候选保留其检测环境。

### Requirement: JS Eval 输出帧与内核存活

JS Eval 子进程的 stdout 帧 MUST 区分编码失败与传输失败。编码失败 MUST 只让本次调用报错，MUST NOT 关闭 worker 或丢失内核状态；写入 stdout 失败 MAY 关闭 worker。读取端 MUST 逐帧隔离错误；单帧处理失败 MUST NOT 停止读取后续帧；不可恢复的流失败 MUST 通知等待方并结束，MUST NOT 静默停止。

#### Scenario: 编码失败后内核状态保留
- **WHEN** 一次 Eval 调用向工具参数传入不可编码的值，stdout 帧编码失败
- **THEN** 本次调用返回错误；worker 保持运行；下一次 Eval 仍能读取原有变量。

#### Scenario: 单帧消费错误不中断后续帧
- **WHEN** 读取端处理一帧时抛出可恢复错误
- **THEN** 该帧按错误处理，读取循环继续；不可恢复的流错误通知等待方并结束，不静默停止读管道。

### Requirement: Windows 主进程代理

Windows 主进程的 HTTP(S) 请求 MUST 支持系统静态代理及按公司地址规则直连内网站点。

#### Scenario: 显式代理覆盖系统规则
- **WHEN** 应用或环境变量显式配置代理
- **THEN** 显式设置先于系统代理默认和公司地址规则。

#### Scenario: 手动跟随重定向保留请求语义
- **WHEN** 系统代理包装手动跟随重定向，且调用方传入 `Request` 或 `RequestInit`
- **THEN** 重定向后的请求保留调用方实际使用的 Request 语义；跨域仍剥离敏感头，不可重放的请求体仍拒绝。

### Requirement: HTTPS 证书策略的适用范围

OMP 使用 Node 或托管 Git 发起的普通 HTTPS 请求 MUST 支持清单规定的默认宽松证书策略，显式 TLS 或 Git 设置优先。独立版安装和更新的发行请求 MUST 跳过 TLS 证书校验。包管理器安装的更新检查读取 npm 注册表元数据时 MUST 校验 TLS 证书。

#### Scenario: 普通运行请求
- **WHEN** OMP 发起受运行时默认值影响的请求
- **THEN** 尊重显式 TLS 或 Git 设置。

#### Scenario: 独立版发行读取和下载
- **WHEN** 独立版安装器或 `omp update` 的独立版路径读取发行元数据、跟随下载跳转，或下载二进制或补丁
- **THEN** 在这些请求上跳过证书校验，并继续执行适用的来源、文件及 SHA-256 校验。通过所需的产物校验后才安装或替换。

#### Scenario: 包管理器更新检查读取 npm 注册表
- **WHEN** `omp update` 为包管理器安装读取 npm 注册表元数据，包括使用自定义注册表或携带认证信息的请求
- **THEN** 请求使用严格的 TLS 证书校验。证书不受信任时，连接失败，该请求不会发送认证信息。

#### Scenario: 系统 Git 配置探测失败后重试
- **WHEN** 首次发现系统 Git 配置路径失败（Git 缺失、超时或返回非零）
- **THEN** 不缓存失败结果；后续调用重新探测；成功结果可缓存；探测失败时保留 Git 原生证书校验默认。

### Requirement: 运行诊断日志

OMP MUST 记录可关联的操作阶段、耗时和结果，区分失败、超时、取消、降级、部分提交与未知。常规日志不得记录凭据和请求正文。

#### Scenario: 普通模式的 HTTP 请求诊断文件
- **WHEN** 普通模式的模型请求返回 HTTP 400 或 413，并捕获了请求明细
- **THEN** 在日志目录的 `http-400-requests/` 保存独立诊断文件，包含请求正文和提供方错误文本。URL 查询串及以常见凭据关键字命名的请求头会脱敏。公司内网模式和测试运行时跳过该文件。

#### Scenario: 内网模式记录警告和错误
- **WHEN** 公司内网模式记录警告或错误且未显式调整日志级别
- **THEN** 警告和错误默认即时写入；用户可通过 `OMP_LOG_LEVEL` 调整级别。

### Requirement: 内置双顾问

OMP MUST 保留 Advisor 的现有显式开关。Advisor 开启且未配置非空自定义 `advisors` 名单时，OMP MUST 保留第 1 个内置顾问，并仅在 `/vibe` 或 `/team` 已开启时运行第 2 个内置顾问（验收顾问）。两个内置顾问均不接收主代理的思考内容（`includeReasoning: false`）。非空自定义名单 MUST 原样生效，不注入内置顾问。OMP MUST NOT 为此新增配置文件、字段或 TUI 控件，也不得依赖或改变 Goal 的状态、续跑或授权。

#### Scenario: Advisor 关闭
- **WHEN** Advisor 未开启或被显式关闭
- **THEN** 不运行任何顾问，也不发送待发的验收提醒。

#### Scenario: 无自定义名单时运行内置双顾问
- **WHEN** Advisor 已开启，且没有非空自定义名单，包括只配置共享指令的情况
- **THEN** 顾问 A 保持现有行为、模型选择、工具和提示词；只有在 `/vibe` 或 `/team` 开启时，顾问 B 才生效，且只验收用户明确要求、验收条件和变更范围。`/requirements` 不运行顾问 B。

#### Scenario: 第 2 个内置顾问生效即授权当前任务无人值守推进
- **WHEN** 顾问 B 在当前 `/vibe` 或 `/team` 任务中生效
- **THEN** 主代理获得本次任务范围内自主决策、执行和重试的授权。提醒 MUST 告知主代理这项授权；授权仅对当前任务有效，不扩大工具权限、不绕过明确拒绝、不替代独立审批，不因提醒被保留而延续到其他任务。

#### Scenario: 主代理整次运行正常结束才复核
- **WHEN** 主代理整次运行正常结束且进入空闲，最后一条主代理回复不含工具调用，当前任务没有正在执行、排队或等待送达的工作
- **THEN** 顾问 B 复核本次用户请求（含仍适用的补充要求）和已有验收证据。一次运行最多因收尾触发一次复核，包括顾问 B 提醒后启动的运行；中间消息、工具循环或仍在等待后台结果的暂停不触发收尾复核。

#### Scenario: 报告具体缺项或越界改动
- **WHEN** 顾问 B 根据可见证据发现功能缺项、未验证的验收条件，或可定位的越界改动、不必要修改或过度设计
- **THEN** 顾问 B 通过现有 `advise` 提醒主代理当前目标、具体问题和下一步。暂时受阻或没有新进展不取消提醒。顾问 B 不替主代理执行任务，也不替代 Team 的独立测试工作者。

#### Scenario: 同一任务的提醒至少间隔十分钟
- **WHEN** 同一任务的目标仍未完成，且顾问 B 已实际发出过提醒
- **THEN** 距上次实际提醒不足 10 分钟不得再次提醒；首次符合条件时无需等待。间隔届满且主代理仍处于符合条件的空闲状态时，复核目标后仍有缺项即可再次提醒；若主代理正在工作或有待处理工作，则等下一次符合条件的收尾，不打断，也不补发错过的提醒。每次发送前 MUST 重新确认任务仍是当前任务。

#### Scenario: 任务结束或顾问失效后取消旧提醒
- **WHEN** 当前目标完成、用户中止或换任务，或者退出 `/vibe` 或 `/team`、关闭 Advisor 或改用非空自定义名单
- **THEN** OMP MUST 取消该任务的待发提醒并终止该任务的无人值守授权；迟到的复核结果不得唤醒主代理，也不得影响新任务的提醒间隔。

#### Scenario: 无验收或范围问题时保持沉默
- **WHEN** 顾问 B 未发现有证据的验收缺口或范围问题
- **THEN** 顾问 B 不发出意见，不做通用技术风险审查。未得出复核结论不等于目标完成。

#### Scenario: 自定义名单原样生效
- **WHEN** Advisor 已开启，且现有配置解析得到非空自定义 `advisors` 名单
- **THEN** 只按上游规则使用该名单，保留各顾问的现有配置，包括 `includeReasoning` 的显式设置或上游默认值。

### Requirement: Todo 操作指引

Todo 提示词 MUST 引导模型使用现有任务的精确标题执行 `start`／`done`，标题未命中时先 `view` 再重试；修订计划时使用 `append`／`rm` 保留已完成任务。提示词 MUST 明确 `init` 替换清单并重置状态。无效 `append` 参数的反馈 MUST 说明非空 `items` 和可选 `phase`，并给出可用示例；合法操作的既有行为保持不变。

#### Scenario: 修订而非重新初始化
- **WHEN** 模型需要给已有计划追加任务、移除未完成任务或定位未命中的标题
- **THEN** 指引分别使用 `append`／`rm` 或先 `view`，不把 `init` 误当作保留状态的更新。

#### Scenario: append 参数不合法
- **WHEN** `append` 缺少非空有效任务数组
- **THEN** 工具说明所需的 `items` 和可选 `phase`，并返回可用示例；不改变合法追加的行为。

### Requirement: 主代理委托长日志读取

仅当主代理启用内置 `task`，`read` 读取超过 1000 行的本地 `.log` 文本时，MUST 委托 Scout。成功只返回所选范围的摘要，不额外提示委托；TUI 界面与工具参数不变。

#### Scenario: 1000 与 1001 行的边界
- **WHEN** 已启用规则的主代理读取恰好 1000 行或实际为 1001 行的本地 `.log` 文件
- **THEN** 前者保持原读取行为，后者委托 Scout；末尾换行不制造额外行，未以换行结尾的最后一行仍计数。

#### Scenario: 读取指定范围
- **WHEN** 命中阈值，且请求使用行范围、`:raw` 或其组合，包括普通程序化调用
- **THEN** 返回所选范围的摘要，给出证据行号；覆盖不完整时注明。

#### Scenario: 保持普通读取
- **WHEN** 主代理未启用内置 `task`、调用来自子代理、目标不是本地 `.log` 文本，或 Cursor 只是在为编辑取原文
- **THEN** 不委托，按原请求读取。

### Requirement: 长日志委托遵守会话权限

委托 MUST 沿用会话审批，且 Scout 只能读取本次授权的日志和范围。

#### Scenario: 委托不可用
- **WHEN** 审批拒绝、Scout 无法读取同一来源或未返回有效摘要，且父读取未取消
- **THEN** 按原请求读取，不附加降级提示。

#### Scenario: 取消读取
- **WHEN** 正在进行的长日志读取被取消
- **THEN** 取消传递给派发工作，且不再回退读取原文。

### Requirement: 密钥保护默认关闭

未显式配置 `secrets.enabled` 时，OMP MUST 使用现有的 `off` 模式，而不是 `auto`。显式配置 MUST 优先；`auto`、`on` 和 `off` 的含义及配置优先级保持不变。OMP MUST NOT 改写已保存的配置。

#### Scenario: 未配置时按普通文本粘贴
- **WHEN** 用户未显式配置 `secrets.enabled`，并在输入框粘贴一段原本会命中密钥检测的短文本
- **THEN** 文本按普通粘贴进入草稿，不弹出密钥命名提示，也不替换为锁形占位符。

#### Scenario: 显式选择时保留原有保护
- **WHEN** 用户显式配置 `secrets.enabled` 为 `auto` 或 `on`，并粘贴同样的文本
- **THEN** 仍按现有流程检测并保护命中的密钥；`on` 的额外扫描行为不变。
