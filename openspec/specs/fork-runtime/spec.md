# fork-runtime Specification

## Purpose

规定公司内网和普通模式的启动、数据目录、网络和诊断行为，保留用户可配置的运行默认值，并区分内网模式与单次模型离线设置。

## Requirements

### Requirement: 保留启动和恢复时的既有行为

- 扩展获准覆盖的内置参数 MUST 按扩展声明解析，不能在加载扩展前因缺少内置参数值而拒绝合法布尔开关。
- 旧后台因忙碌推迟升级时，普通词语补全 MUST 继续可用。
- 定时命令切换会话后 MUST 不在原会话重开时重跑。命令已返回待发送正文时，重启后只重试正文，不重复命令副作用；多条退稿按原顺序放在已有草稿前。
- 内网会话首次登记日志位置失败后，后续新错误 MUST 能在存储恢复后正常记录。统计缓存删除已消失的原会话时，暂不可读的保留分支恢复后 MUST 补算用量且不重复计费。

#### Scenario: 启动时解析扩展开关
- **WHEN** 扩展将 `mode` 注册为布尔开关，用户在 `--mode` 后用 `--` 分隔正文
- **THEN** 正文原样交给会话，不作为内置模式的值。

### Requirement: 公司内网模式和单次离线

`OMP_OFFLINE` MUST 启用公司内网模式，优先使用本地资料、可用技能和已配置的内网服务；停用外部网页搜索，保留已启用的 HTTP 和浏览器工具。浏览器工具 MUST 与普通模式使用相同配置并可用于已配置的内网服务；公司内网模式 MUST NOT 强制开启浏览器工具或新增网络限制，也不承诺可访问公网。

#### Scenario: 组合使用内网模式与离线参数
- **WHEN** 只指定 `--offline`，或同时设置 `OMP_OFFLINE` 和 `--offline`
- **THEN** `--offline` 仅覆盖当次模型离线设置，不单独启用公司内网模式，且可与公司内网模式并用。

#### Scenario: 内网模式下使用浏览器工具
- **WHEN** 启用 `OMP_OFFLINE`，且浏览器工具按普通模式配置
- **THEN** 浏览器工具与普通模式一致按配置使用，不因公司内网模式停用或强制开启，也不新增网络限制或公网访问承诺；Web Search 和更新入口仍停用。

#### Scenario: Linux 与 csh 终端的提示词
- **WHEN** 公司内网模式在 Linux 上运行，或公司内网会话的登录 Shell 为 csh/tcsh
- **THEN** NFS、`/dev/shm` 和 `OMP_CONFIG_ROOT` 的 Linux 专用指引只在 Linux 注入；csh/tcsh 的语法指引按登录 Shell 判断，不受 Linux 条件限制。

### Requirement: 自动选择浏览器

主会话未指定浏览器且未指定现有标签页时，普通和公司内网模式 MUST 在可用且已启用时优先用 Tern 打开新标签页。明确选择浏览器、接管指定标签页或仅允许 Chrome 中继的会话沿用各自的选择规则。

#### Scenario: 同时启用多个浏览器
- **WHEN** 在 Tern 窗格中使用主会话，且同时配置 Chrome 中继或浏览器连接地址
- **THEN** 默认新标签页在 Tern 打开。若不能使用 Tern，按已启用的 Chrome 中继、配置的浏览器连接地址、cmux、内置浏览器依次选择。子代理新开标签页不自动占用主会话的 Tern 窗格。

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
- **THEN** 优先使用 `C.UTF-8`。探测到不可用时，优先使用已安装的 UTF-8 字符类别，其余类别保持 `C`；没有可用的 UTF-8 locale 时使用 `C`。无法列举主机 locale 时保留 `C.UTF-8` 默认值。

#### Scenario: 非 Linux 平台
- **WHEN** 在 macOS 或 Windows 上启用公司内网模式，且 Agent Bash 命令未显式指定 locale
- **THEN** 仍使用各平台原有的 locale 默认值。

### Requirement: 内网 Bash 会话自动初始化 Environment Modules

仅当启用公司内网模式（`OMP_OFFLINE`）、使用内嵌 Bash，且 Red Zone Modules 初始化脚本 `/software/hicad/modules/1.0/lnx/3.2.6/init/bash` 可读时，OMP MUST 在每个新的内网 Bash 工具会话加载该脚本一次。加载失败 MUST 按现有 shell 环境继续执行命令，不使命令失败。同一会话的后续调用 MUST 复用已加载的 `module` 函数与环境；新建会话或重启 MUST 重新尝试。脚本不可读、未启用 `OMP_OFFLINE`、目标 Shell 不是内嵌 Bash（例如用户 Shell 路由到 zsh/fish 的 `!` 命令）时 MUST 沿用既有 shell 环境。手输 `!` 命令的 Shell 选择与用户 Shell 启动文件行为 MUST 保持不变。

#### Scenario: 新会话加载一次并在会话内保留
- **WHEN** `OMP_OFFLINE` 下初始化脚本可读，Agent Bash 首次创建 Shell 会话并执行命令，随后在同一会话执行 `module load`
- **THEN** 首次调用已按脚本加载 Modules；后续调用直接使用该会话已有的 `module` 函数与已加载模块环境，不重复加载。

#### Scenario: 脚本不可读或加载失败
- **WHEN** 初始化脚本不可读，或加载过程失败
- **THEN** 命令仍按现有 shell 环境执行；不可读时不尝试加载，失败时不中断该命令。

#### Scenario: 其他运行模式、Shell 与平台
- **WHEN** 未启用 `OMP_OFFLINE`、目标 Shell 不是内嵌 Bash，或脚本不存在
- **THEN** 不加载该脚本，沿用既有 shell 环境；其他平台的 locale 与 Shell 默认值不变，用户 Shell 启动文件不被改写。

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

Linux 公司内网模式下，OMP MUST 对所有使用共享内存的运行文件优先使用经安全校验的 `/dev/shm/omp-<UID>/`。任何此类文件在共享内存选址、建目录、创建、打开、写入或轮转时因存储不可用而失败，MUST 回退到 `OMP_CONFIG_ROOT` 下对应位置，保留 profile 隔离。不得改用系统临时目录、当前工作目录或配置根之外的 XDG 目录。

#### Scenario: Linux 公司内网模式
- **WHEN** Linux 公司内网模式启动，个人共享内存可用，即使持久目录已有旧日志
- **THEN** 默认 profile 的非 error 运行日志写入 `/dev/shm/omp-<UID>/logs/`，命名 profile 使用其独立子目录。缓存、统计文件、临时解压及其他共享内存文件遵循同一优先级
- **AND** 配置、凭据、会话、持久收件队列和可执行原生插件保留原有持久位置

#### Scenario: 已有个人目录权限过宽
- **WHEN** 共享内存父目录可信，OMP 专属的个人根、profiles 容器或当前 profile 目录是本人拥有的真实目录，权限恰为 `0750` 或 `0755`
- **THEN** 仅将该目录收紧为 `0700` 并重新校验，成功后继续使用共享内存。不递归更改内容，不修改共享挂载点、链接目标或其他用户目录

#### Scenario: 共享内存校验或创建失败
- **WHEN** 共享内存缺失、父目录不可信、路径为符号链接、所有者不符、权限无法安全收紧，或运行文件所在子目录不可创建
- **THEN** 对受影响的文件使用个人持久目录，默认 profile 日志写入 `OMP_CONFIG_ROOT/logs/`，其他文件保留相应子目录及文件名，已可用的共享内存路径仍优先使用

#### Scenario: 运行中发生写入故障
- **WHEN** 共享内存已通过启动校验，但写入或轮转时出现空间耗尽、只读或权限错误
- **THEN** 受影响的写入方切换至配置根下的对应位置，安全重试未完成的操作，后续日志可继续记录。下次启动重新优先尝试共享内存
- **AND** 不重放已接纳的任务，不复制活跃 SQLite 文件或拆分主库与 WAL、SHM 文件，不把数据损坏当成目录故障

#### Scenario: 两处均不可用
- **WHEN** 共享内存与配置根均无法完成写入
- **THEN** 提供脱敏且去重的错误提示，不循环重试同一次写入，不将失败报告为成功。WeLink 保留待处理 ZIP，后续按原有机制重试

#### Scenario: 普通模式及其他平台
- **WHEN** 未启用公司内网模式、仅传入 `--offline` 或在非 Linux 平台运行
- **THEN** 除公司内网模式的 error 运行日志遵循下述同盘规则外，保持原有目录选择和权限行为

#### Scenario: 内网错误日志与聊天记录同盘
- **WHEN** 公司内网模式下主程序或后台服务写入 error，含共享内存正常、重启后或使用命名 profile 的情况
- **THEN** 两类 error 文件 MUST 直接写到对应 profile 的聊天记录所在持久文件系统，不经过共享内存。默认使用同盘的 OMP_CONFIG_ROOT/logs/；会话目录实际另挂磁盘时以会话盘为准。后台自身无会话的错误以后台所属 profile 的会话存储为准
- **AND** 不混写其他 profile，清空共享内存后仍可查看已写入的错误

#### Scenario: 会话盘不可写或无法确认同盘
- **WHEN** 内网 error 无法写入符合要求的持久目录
- **THEN** MUST 提供脱敏、去重的存储失败提示，不改写共享内存、临时目录或其他磁盘，不递归记录故障，不阻塞业务

### Requirement: 原生产物缓存位置

OMP 的原生 addon 与 WASM grammar MUST 跟随 `OMP_CONFIG_ROOT`、profile 与 XDG 缓存位置。可执行 addon MUST NOT 放在可能以 `noexec` 挂载的 `/dev/shm`；grammar 目录 MUST 与 `pi-utils` 的 grammar 路径解析一致。

#### Scenario: 配置根、profile 与内网缓存
- **WHEN** 设置了 `OMP_CONFIG_ROOT` 或 profile，或在 Linux 公司内网模式运行
- **THEN** 已解压的 addon 位于持久或 XDG 缓存根；启用内网缓存时，grammar 目录使用 `/dev/shm/omp-<用户编号>`，并与 `getNativeGrammarsDir()` 指向同一位置。

### Requirement: 会话所有权租约由 daemon 协调

OMP MUST 通过 omp daemon 协调跨进程的会话 ID 所有权和活动项目移动。同一 daemon 下，所有 profile 共用 `session:<id>` 租约；一个会话 ID 同时只能由一个持有者占用，即使各 profile 的会话目录不同。不同 `OMP_CONFIG_ROOT` 各自使用独立的 daemon，不支持跨配置根共用同一会话目录（例如将 `PI_CODING_AGENT_DIR` 指向同一目录）。这种配置下不保证跨进程写入互斥，也不要求 OMP 自动检测或拒绝启动。

daemon 可用时，其他持有者重复索取同一会话 ID MUST 被拒绝，项目移动 MUST 先冻结相关写入者再发布新路径，连接丢失或 broker 报错时写入 MUST 失败关闭，MUST NOT 退化为无保护写入。没有可达 daemon 时，索取只在本进程 realm 内生效，并在 daemon 出现后补登记；此时 MUST NOT 声称具备跨进程保护。OMP MUST NOT 创建、探测或降级到磁盘上的会话所有权租约目录，既有此类目录 MUST 被忽略。

#### Scenario: daemon 可用时两个进程竞争同一会话
- **WHEN** 同一 daemon 下、同一 profile 的两个 omp 进程先后写入同一会话 ID
- **THEN** 第一个进程持有 daemon 租约；第二个进程的索取被拒绝并按既有规则移到新的会话文件，不会混写同一日志。

#### Scenario: 不同 profile 显式指定相同的会话 ID
- **WHEN** 一个 profile 的未保存草稿已占用某个会话 ID，另一个连接到同一 daemon 的 profile 通过 `--session-id` 指定该 ID
- **THEN** 第二次启动提示该 ID 已被占用，即使两个 profile 使用独立的会话目录。

#### Scenario: 没有可达 daemon
- **WHEN** daemon 不可达而进程写入会话
- **THEN** 该进程只在自身 realm 内记录索取，并在 daemon 出现后补登记；在此之前没有跨进程文件锁，也不会创建磁盘租约目录。

#### Scenario: 租约连接丢失
- **WHEN** 已连接 daemon 的租约在写入期间连接丢失或 broker 返回错误
- **THEN** 会话写入失败关闭并报告错误，不回退到无锁写入或新的磁盘租约目录。

### Requirement: 常用能力的运行默认值

OMP MUST 默认跳过启动设置向导、关闭语言服务和 AI 辅助提交；用户仍可手动打开向导或开启相关功能。顾问名单和子代理委托沿用上游规则，不按内外网另设委托默认值。

OMP 的全局自动压缩阈值 `compaction.thresholdPercent` MUST 默认为 `80`（上下文窗口的 80%）。

#### Scenario: 默认启动和显式启用
- **WHEN** 用户用默认设置启动，或显式开启语言服务或 AI 辅助提交
- **THEN** 默认不自动进入向导或启用上述能力；AI 辅助提交的开关同时约束 `/commit` 和 Eval 的提交入口。

#### Scenario: 批量修改的最后一项失败
- **WHEN** 已启用语言服务和写后诊断，同一批写入或编辑的最后一项失败，前面已保存的文件存在检查错误
- **THEN** OMP MUST 保留最后一项的失败原因，并将前面已保存文件的诊断交给代理；未交付的诊断不得视为已展示，后续检查仍须提示

### Requirement: 同名技能优先级

OMP 自动发现技能时，MUST 在已启用的来源中按技能名称去重，不比较内容。优先级从高到低为：随包内置技能、项目 `.omp/skills/`（就近优先）、当前 Profile 的用户技能、Codex、其他来源。其他来源之间沿用原有优先级。技能列表、命令补全和实际调用 MUST 使用同一版本，MUST NOT 为同名的低优先级版本生成带来源前缀的别名。

#### Scenario: 内置技能与外部技能同名
- **WHEN** 项目、Codex 和 OMP 软件包都提供 `jch-grill-me`，且内容不同
- **THEN** 补全中只有一个 `/skill:jch-grill-me`，调用时使用内置版本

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

### Requirement: 内网默认知识 MCP

公司内网模式 MUST 默认发现名为 `knowledge` 的 HTTP MCP 服务器，地址为 `http://10.239.93.104:9333/mcp`；普通模式 MUST NOT 注入该服务器。用户或项目配置的同名服务器 MUST 优先。

#### Scenario: 内网与普通模式
- **WHEN** 以公司内网模式启动，或以普通模式启动
- **THEN** 内网模式向 MCP 发现结果加入 `knowledge`；普通模式不加入；同名的高优先级配置覆盖内置项。

#### Scenario: 通过文本命令查看内网服务
- **WHEN** 用户在内网的打印或 RPC 模式使用 `/mcp list`、`/mcp test knowledge`、`/mcp resources` 或 `/mcp prompts`
- **THEN** 命令 MUST 在本地处理，识别默认知识服务，尊重同名覆盖和禁用设置；单个服务配置无效时，清单仍显示其他服务的可用结果并指出失败项

### Requirement: 主会话后台任务上限

OMP MUST 默认限制每个主会话同时运行至多 32 个后台任务，含派生任务，并允许调低上限。通过 `/maxconcurrency` 临时设置子代理上限时，共享后台额度 MUST 取原后台额度与临时值中的较大值；临时设置失效后恢复原额度。

#### Scenario: 临时提高并发
- **WHEN** 用户执行 `/maxconcurrency 100` 且没有其他后台任务占用名额
- **THEN** 当前主会话允许 100 个后台任务同时运行，第 101 个被拒绝。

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

#### Scenario: 请求诊断与写入时机
- **WHEN** 模型拒绝请求，或运行中出现警告和错误
- **THEN** 普通模式的请求诊断文件沿用上游行为，内网模式不保存请求正文。内网默认只记录警告和错误，可通过 `OMP_LOG_LEVEL` 调整级别。普通和内网模式均批量发送 debug、info，warn、error 立即发起异步发送并带上此前待发记录，不等待写盘。

#### Scenario: 前台启动与可恢复错误
- **WHEN** 前台仍在启动，包括后台已经在线的情况
- **THEN** MUST 不为运行日志连接或等待后台、访问日志文件或缓存待发记录；忽略 debug、info、warn 日志。可恢复错误在已就绪的交互界面简短提示，否则写标准错误流，不重复输出，不污染协议输出

#### Scenario: 无法启动
- **WHEN** 启动因错误终止，即使后台或日志盘不可用
- **THEN** MUST 先恢复终端，再向标准错误流一次性输出脱敏的失败阶段、原因、可获得的关联异常与调用堆栈、版本、平台、工作目录及已知故障位置和处理建议，非零退出。无需开启调试，不输出密钥、口令、令牌或请求正文

#### Scenario: 运行中连接变化与拥塞
- **WHEN** 前台启动完成，已有可用的后台连接
- **THEN** 仅后台 MUST 负责运行日志文件写入。前台异步发送，后台自身直接交给同一写入逻辑，保留来源进程、时间和已有会话标识
- **AND** 未连接或断线时前台不存不补，不为日志单独连接；重连只发送新记录。积压有界，优先舍弃低级别，退出不等写盘。业务操作不等待日志发送或磁盘

#### Scenario: 多进程、跨日和容量边界
- **WHEN** 同一 profile 下多次启动、多个进程跨日或后台重启后持续写入
- **THEN** 每个 logs 目录内运行日志 MUST 按需使用 debug、info、warn、error 与 omp、daemon 组合的八个固定文件名（如 error_omp.log），每服务最多四个，不按日期、进程或序号另存副本
- **AND** 每个文件含换行最多 20 MiB。追加后恰好达到上限不清理；下一次追加将超限时，MUST 先保留末尾 10 MiB 内的完整记录，再追加新记录。单条超限时保留带截断标识的有效记录，不拆开多字节字符或留下半行

#### Scenario: 查看与升级
- **WHEN** 查看最近日志、生成当日诊断报告或收集指定会话的记录
- **THEN** MUST 从当前 profile 的分级文件及适用回退位置按记录时间合并，保持原有日期、会话、脱敏与输出大小限制，不因文件名变化漏掉其他进程或混入其他会话的专属记录
- **AND** 升级不删除旧日志；后台将已停止写入的已知旧版运行日志移出 logs，跳过仍活跃的旧进程和无关文件。聊天记录、独立请求诊断及原生崩溃报告不属于八个运行日志文件

### Requirement: Todo 操作指引

Todo 提示词 MUST 引导模型使用现有任务的精确标题执行 `start`／`done`，标题未命中时先 `view` 再重试；修订计划时使用 `append`／`rm` 保留已完成任务。提示词 MUST 明确 `init` 替换清单并重置状态。无效 `append` 参数的反馈 MUST 说明非空 `items` 和可选 `phase`，并给出可用示例；合法操作的既有行为保持不变。

#### Scenario: 修订而非重新初始化
- **WHEN** 模型需要给已有计划追加任务、移除未完成任务或定位未命中的标题
- **THEN** 指引分别使用 `append`／`rm` 或先 `view`，不把 `init` 误当作保留状态的更新。

#### Scenario: append 参数不合法
- **WHEN** `append` 缺少非空有效任务数组
- **THEN** 工具说明所需的 `items` 和可选 `phase`，并返回可用示例；不改变合法追加的行为。

### Requirement: 密钥保护默认关闭

未显式配置 `secrets.enabled` 时，OMP MUST 使用现有的 `off` 模式，而不是 `auto`。显式配置 MUST 优先；`auto`、`on` 和 `off` 的含义及配置优先级保持不变。OMP MUST NOT 改写已保存的配置。

#### Scenario: 未配置时按普通文本粘贴
- **WHEN** 用户未显式配置 `secrets.enabled`，并在输入框粘贴一段原本会命中密钥检测的短文本
- **THEN** 文本按普通粘贴进入草稿，不弹出密钥命名提示，也不替换为锁形占位符。

#### Scenario: 显式选择时保留原有保护
- **WHEN** 用户显式配置 `secrets.enabled` 为 `auto` 或 `on`，并粘贴同样的文本
- **THEN** 仍按现有流程检测并保护命中的密钥；`on` 的额外扫描行为不变。

### Requirement: `--pi` 九工具与 Tern 浏览器

OMP MUST 接受仅本次启动生效的无值参数 `--pi`。需求模式以外，主会话白名单 MUST 固定为 `read`、`bash`、`edit`、`write`、`task`、`wait`、`eval`、`todo`、`grep`，仅通过 `task` 和 `wait` 派工与等待，不提供 `ask`、`vibe_*` 或其他通信工具。`todo` MUST 沿用普通会话的启用设置和任务进度管理行为。`grep` MUST 作为独立工具提供，沿用普通会话的启用设置和文件内容搜索行为，不额外开放 `glob` 或 `find` 工具。`eval` MUST 按已有配置支持 Tern 浏览器，不因 PI 开放其他可选扩展能力。模型选择、审批、网络策略与普通启动一致。仅 `/requirements` 可临时替换这份名单。

#### Scenario: 九工具启动
- **WHEN** 在普通环境、仅指定 `--offline`、启用 `OMP_OFFLINE` 或两者并用时以 `--pi` 启动
- **THEN** 主会话默认只有上述九个工具；不自动启用 `--max-context`，不改变已有网络策略或工具审批。

#### Scenario: 主会话直接搜索文件内容
- **WHEN** 在 `--pi` 主会话中用 `grep` 按文本或正则表达式搜索项目文件
- **THEN** 无需通过 `bash`，即可获得匹配文件、行号和内容；显式关闭 `grep` 时不向主会话提供该独立工具。

#### Scenario: 主会话跟踪待办
- **WHEN** 在 `--pi` 主会话中用 `todo` 创建待办并逐项完成
- **THEN** 进度随操作更新，查看清单能区分已完成和剩余任务；显式关闭 `todo` 时不向主会话提供该工具。

#### Scenario: 在 Tern 中操作网页
- **WHEN** 浏览器已启用、Tern 可用，用户要求 PI 主代理在 Tern 打开网页并操作页面
- **THEN** 主代理能通过 `eval` 在指定的 Tern 页面读取内容、点击和输入；浏览器未启用时不擅自开启，目标不可用时不以其他浏览器冒充成功。

#### Scenario: 工具面、计划模式和结构化输出覆盖被拒绝
- **WHEN** 将 `--pi` 与 `--no-tools`、`--tools`、`--plan-yolo` 或 `--output-schema` 组合，无论顺序
- **THEN** 启动在创建会话前报参数冲突；不能为结构化输出给主会话额外添加 `yield`。

#### Scenario: `--` 之后的 `--pi`
- **WHEN** `--pi` 出现在 `--` 之后
- **THEN** 它作为普通消息文本处理，不启用 PI 的工具、短提示、手动技能或扩展限制。

### Requirement: `--pi` 技能仅手动调用且不加载扩展

在 `--pi` 下，主代理和子代理 MUST NOT 收到自动推荐的技能清单或自动加载技能正文。用户 MUST 仍能通过 `/skill:` 补全并手动调用可用技能，显式禁用技能或技能命令的选择仍有效。PI MUST NOT 加载用户、项目或命令行指定的扩展模块及扩展钩子；不修改安装内容或持久设置。

#### Scenario: 手动调用与刷新
- **WHEN** 有可用技能，用户先发送普通消息，再通过 `/skill:` 选择一个技能，随后刷新技能或切换会话
- **THEN** 普通消息不带技能目录或自动选择的技能正文；显式指定技能来源、模型知道 `skill://` 地址或派工预设技能均不代替用户手动选择。手动调用只引入所选技能，不扩大工具权限。刷新后仍仅手动调用。

#### Scenario: 近期历史换用 PI 启动
- **WHEN** 普通会话刚使用过某模型，用户立即用 `omp -c --pi` 恢复并继续使用该模型，或在切换模型后返回
- **THEN** 实际请求使用本次 PI 的基础提示、工具和手动技能策略，不沿用旧请求里的工具定义或技能清单。反向恢复也按本次启动处理；普通会话按原方式恢复时不改变缓存行为。

#### Scenario: 扩展不能绕过 PI
- **WHEN** 配置了扩展，或将 `--pi` 与 `--extension`、`-e`、`--trusted-extension` 或 `--hook` 组合
- **THEN** 配置的扩展不运行；显式请求加载扩展或钩子时在执行扩展代码前提示参数冲突，不注册其命令、工具或钩子。

### Requirement: 面向产品使用者的系统提示

OMP MUST 在发给模型的非空系统提示首尾明确：用户是产品使用者和决策者，不应假定用户编写了代码或文档。

#### Scenario: 自定义或精简系统提示
- **WHEN** 用户使用普通启动、`--pi`、自定义系统提示或提示模板
- **THEN** 在选定的提示内容生效后，首尾仍保留上述身份要求；已有相同要求的端点不重复添加。

### Requirement: `--pi` 较短基础系统提示

`--pi` MUST 将基础系统提示替换为内置的较短提示 `pi.md`；除技能仅供手动调用、扩展及其钩子不加载外，规则、项目上下文文件、追加提示、模型与网络策略等 MUST 与相同条件下的普通启动一致。`--pi` MUST NOT 隐式设置 `--no-skills`、`--no-rules` 或 `--no-context-files`，也 MUST NOT 自行对系统指令总长度设上限，或因为 `--skill`/`--skills` 等输入超限而拒绝启动。显式 `--system-prompt` 或 `--system-prompt-template` MUST 按普通优先级取代短提示；`--append-system-prompt` 按普通规则生效。

#### Scenario: 默认使用短提示
- **WHEN** 在普通环境、仅指定 `--offline`、启用 `OMP_OFFLINE` 或两者并用时以 `--pi` 启动
- **THEN** 基础系统提示为较短的 `pi.md`；规则、项目上下文、`APPEND_SYSTEM.md`、模型与网络策略保持不变；不自动附加技能清单，不因 PI 本身限制系统指令总长度。

#### Scenario: 显式提示覆盖短提示
- **WHEN** 将 `--pi` 与 `--system-prompt` 或 `--system-prompt-template` 组合，无论顺序
- **THEN** 显式提示按普通优先级生效，不再使用 `pi.md`，且不报参数冲突。

#### Scenario: 普通启动保持兼容
- **WHEN** 未指定 `--pi`，包括只设置 `--max-context` 时
- **THEN** 保留既有工具、提示词、技能发现、扩展及钩子、项目上下文和工作模式行为；不带任一参数时也不改变模型窗口和恢复策略。

### Requirement: `--pi` 为未声明工具的子代理提供五个基础工具

从 `--pi` 会话派生且未声明 `tools` 的内置或自定义子代理，OMP MUST 默认只授予 `read`、`bash`、`edit`、`write`、`grep`，并继续执行现有设置过滤和工具审批。该默认授权 MUST NOT 增加 `todo`、`eval`、`task`、`wait`、通信能力或其他工具。显式启用的结构化结果协议继续使用其专用 `yield`；它不是默认工具。子代理 MUST 复用主会话默认使用的 `pi.md` 短基础提示，且该提示不得引导子代理调用未授予的工具。子代理自身的角色指令、任务上下文与结果协议 MUST 保持；主会话显式提示覆盖不继承给子代理。

#### Scenario: 未声明工具的子代理获得基础工具
- **WHEN** 从 `--pi` 会话派生未声明 `tools` 的子代理，例如 `task`、`sonic` 或同样未声明 `tools` 的自定义代理，且未要求结构化结果
- **THEN** 子代理仅获得五个基础工具中通过现有设置过滤的工具，可直接用 `grep` 搜索文件内容，收到短基础提示及自己的角色和任务上下文，不获得待办、浏览器、再次派工、等待或通信能力；PI 主会话仍使用九工具白名单。

#### Scenario: 在 PI 中恢复普通会话的子代理
- **WHEN** 以 `--pi` 恢复普通会话中未声明 `tools` 的子代理
- **THEN** 仅保留原授权中符合本次 PI 默认名单及设置的工具；原有 `grep` 在启用时保留，不为原先未获授权的任务补发工具。

#### Scenario: 恢复时原自定义子代理已删除或改名
- **WHEN** 用户以 `--pi` 恢复中断的子任务，找不到原自定义子代理的定义
- **THEN** OMP MUST 按派工时保存的角色指令继续，保留任务上下文与结果协议，仍使用本次 PI 的基础提示和适用的工具限制。
- **AND** 旧记录无法可靠还原原角色时，保留记录，明确提示原因并停止恢复该子任务，不以空角色或其他角色代替。

#### Scenario: 显式工具或其他模式不使用该默认值
- **WHEN** 子代理显式声明 `tools`（含 `tools: []`），或启动时未指定 `--pi`
- **THEN** 工具解析和基础提示沿用各自现有行为，不补发五个基础工具，也不切换子代理基础提示；现有代理广告和显式点名规则不变。PI 的手动技能与扩展限制不因此失效。

### Requirement: 公司内网停用本地模型性能统计

OMP 在公司内网模式下 MUST 停用按模型和服务等级汇总的本地性能统计，覆盖主会话、子代理和经运行时服务访问存储的会话。该行为沿用 `isCompanyOffline()`，与平台、配置目录、共享内存状态及是否开启 WeLink 无关。

#### Scenario: 回答完成和进程退出
- **WHEN** 以 `OMP_OFFLINE=1` 运行，模型返回带有输出用量和耗时的回答，随后关闭会话或退出
- **THEN** 不收集性能样本，不在内存聚合、排队或向 `model_perf` 写入，退出时也不补写
- **AND** 正常保留回答、用量、费用和会话记录，`omp stats` 保持原有行为

#### Scenario: 查看模型和切换模型
- **WHEN** 内网用户打开模型选择界面或查询模型性能，即使存在历史记录
- **THEN** 返回空的本地性能结果，不查询 `model_perf`，不使用历史实测生成速度或首 Token 延迟参与展示、比较或排序
- **AND** 仍可选择和切换模型，保留模型目录自带的速度信息

#### Scenario: 已有统计库或局部损坏
- **WHEN** 内网模式下 `stats.db` 有可导入历史，或 `agent.db` 可正常打开但读取性能数据会报错
- **THEN** 不启动性能历史导入，不为该功能读取 `stats.db` 或推进导入标记，不产生性能读写导致的重复警告
- **AND** 不因停用清除已有统计或替换数据库，不屏蔽其他存储错误，配置与凭据位置保持不变

#### Scenario: 普通模式与单次离线参数
- **WHEN** 未启用公司内网模式，包括仅传入 `--offline`，或使用同一配置目录重新进入普通模式
- **THEN** 保留普通模式原有采样、历史导入、持久化和展示行为
- **AND** 同时启用公司内网模式与 `--offline` 时仍停用本地模型性能统计

### Requirement: 文件系统调度线程上限

普通和公司内网模式下，单个进程的文件系统调度线程池 MUST 独立于通用异步调度线程池，默认按可用并行度分配且最多 16 个调度线程。显式设置有效的 `TOKIO_WORKER_THREADS` 时仍 MUST 遵守 16 的上限。此限制不改变搜索结果数量、子代理配额或其他独立阻塞任务的线程数。

#### Scenario: 高核心数机器同时搜索文件名和内容
- **WHEN** 在 32 个逻辑处理器的机器上并发搜索文件名和文件内容
- **THEN** 两类搜索共用不超过 16 个文件系统调度线程，仍能返回匹配的文件和文本，并可取消搜索

#### Scenario: 显式指定线程数
- **WHEN** 分别以 `TOKIO_WORKER_THREADS=4` 和 `TOKIO_WORKER_THREADS=32` 启动进程并执行搜索
- **THEN** 文件系统调度线程数分别为 4 和 16，不改变通用异步调度线程池的配置

### Requirement: Linux 内网交互会话的程序更新提醒

OMP MUST 仅在 Linux 内网模式（`OMP_OFFLINE=1`）的编译版交互界面启用检查。启动时不增加文件访问，5 分钟后首次检查，之后每 5 分钟异步检查一次。仅在本地显示黄色警告，不打断输入或任务，不自动退出或重启。

#### Scenario: 程序已替换
- **WHEN** 发布路径指向另一非空普通文件且至少有一个执行位，即使内容相同
- **THEN** 每轮均显示以下提醒

```text
⚠ OMP 已更新，请尽快重启！
  继续使用旧版本可能导致运行异常。
  请等任务完成，在输入框为空时按 Ctrl+D 退出。
  重启 omp 后，/resume 只能恢复已保存的会话。
```

#### Scenario: 发布文件暂不可用
- **WHEN** 发布路径缺失，或替换文件为非普通文件、空文件或没有执行位
- **THEN** 每轮只提示“⚠ OMP 程序文件暂不可用，请暂勿退出，等待更新完成。”

#### Scenario: 无需提醒
- **WHEN** 文件身份相同、上轮检查未完成或发生其他读取错误
- **THEN** 静默跳过本轮，下轮重新判断

### Requirement: OMP 每日使用上报

OMP MUST 仅在未设置 `OMP_OFFLINE` 时，由主会话实际向模型发送本机用户的输入触发当天一次异步上报。统计不得进入启动路径，不增加启动工作或阻塞消息、退出。不得依赖用户选择 CodeAgent 模型或启用共享。

#### Scenario: 启动和无人操作
- **WHEN** 启动、恢复会话、停留在输入框、执行后台维护、子代理运行或模型自动重试
- **THEN** 不因这些行为初始化统计、读取统计状态、查询工号、启动计时器或发送统计请求；不把历史消息算作新使用。

#### Scenario: 当日首次使用及跨日
- **WHEN** 用户首次实际发出消息，之后连续发送、重开会话或跨天继续使用
- **THEN** 先交付业务消息，再异步处理统计；同一用户本机当天只尝试一次，切换配置目录或配置档案也不会再次上报。跨日后等待下一次实际发送，不在零点主动唤醒，不补报过去日期。

#### Scenario: 取消或被拦截
- **WHEN** 用户消息在送达模型前被取消或拦截
- **THEN** 不上报，不占用当天的上报名额。

#### Scenario: WeLink 群消息
- **WHEN** WeLink 群消息被转交主会话
- **THEN** 群消息可正常启动或继续任务，但不作为本机用户的使用上报。

#### Scenario: 显式停用上报
- **WHEN** 设置 `OMP_OFFLINE`，包括值为 `1`、`0` 或空字符串
- **THEN** 不采集或发送使用统计。

#### Scenario: 单次模型离线
- **WHEN** 未设置 `OMP_OFFLINE`，但传入 `--offline` 或启用模型离线设置
- **THEN** 只影响模型使用，符合条件的主会话消息仍可触发上报。

### Requirement: OMP 最小上报协议与失败隔离

OMP MUST 遵循以下协议，固定发送 `OMP`：`POST http://10.242.201.214:8317/software-usage`，JSON 对象严格只有三个非空字符串：`account`（工号，保留字母和前导零）、`product`（`OMP` 或 `秒启工具箱`）、`version`（软件版本）。不得在查询串、附加请求头或正文另带日期、平台、设备标识、凭据或业务信息。直连、不跟随重定向；成功返回 HTTP 204，无正文。中心按接收时的中心本地自然日、工号（ASCII 大小写不敏感）、软件名称去重，版本不参与去重。

#### Scenario: 取值与边界
- **WHEN** 后台处理上报
- **THEN** 使用当前软件版本，并按系统登录名格式推断工号：仅接受 ASCII 字母、数字、下划线，必须包含数字，并排除常见通用账号。不额外验证公司身份，符合格式的普通本机账号也可能被上报。不读取模型密钥；登录名不符合条件或版本不可用时跳过，不用占位值或其他身份替代。

#### Scenario: 请求失败或进程退出
- **WHEN** 状态读写失败、中心不可用、请求超时、被重定向、返回错误或退出时请求未完成
- **THEN** 静默放弃，不提示、不输出到终端或协议流、不改变业务结果与退出码，不立即重试、不排队、不等待退出。下一自然日正常使用仍可触发。
