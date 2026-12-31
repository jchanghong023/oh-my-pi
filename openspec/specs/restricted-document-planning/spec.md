# restricted-document-planning Specification

## Purpose

芯片可测试性设计（DFT）的业务同学可以通过 `/requirements` 围绕当前 IR 澄清使用场景、适用范围、验收标准和证据，并将经确认的正式需求文档保存到当前项目的 `docs/areq/<ir-id>/requirements.md`。

## Requirements

### Requirement: 内置需求模式沿用 Vibe

fork MUST 内置 `/requirements`，无需额外安装或配置，沿用 `/vibe` 的补全、进入、退出、会话恢复和显示，可附带首条任务，不新增界面。`/vibe`、`/requirements`、`/solution`、`/team` 在同一会话内 MUST 互斥。

`/requirements` MUST 复用上游 Vibe 的内置主代理和派工方式，新派发的只读查证工作者仅允许内置 `scan`，不再允许新派发 `scout`。模式提示词 MUST 沿用 Vibe 的方式，在每轮用户输入前追加。标准 OpenSpec 工具和技能保持不变。

#### Scenario: 进入、恢复与退出
- **WHEN** 用户进入 `/requirements`，随后切换会话并恢复，最后退出模式
- **THEN** 附带的首条任务只提交一次，恢复和退出沿用 `/vibe`；进入和恢复提示标明 `/requirements` 与只读 `scan`，退出提示标明退出的是 `/requirements`，不得误报为普通 `/vibe`。未附带任务时等待用户输入。其他既有工作模式的提示不变。

#### Scenario: 需求模式新派发查证工作者
- **WHEN** 主代理在 `/requirements` 调用 `vibe_spawn` 派发 `cli: "scan"` 或尝试派发 `cli: "scout"`
- **THEN** `scan` 使用随包定义和快速查证预算，通过原有 Vibe 结果通道交回报告；`scout` 不会被启动。旧会话和历史工作者保留原类型，不因新派工名单而改名或重新派工。

### Requirement: 需求模式限制可写目录

`/requirements` MUST 使用原生 `write` / `edit`，只允许创建或更新当前项目的 `docs/areq/<ir-id>/requirements.md`，模式提示词 MUST 说明写入边界。以会话主工作目录所在的 Git 仓库根为项目根，无 Git 仓库时用主工作目录。工具 MUST 只校验路径结构：`docs/areq/` 下恰好一级编号目录，文件名为 `requirements.md`；Windows 上该固定文件名按 ASCII 大小写不敏感匹配，Unix 上保持大小写敏感；不校验编号格式或正文。

执行层 MUST 检查实际目标，包括解析后的符号链接及多文件补丁中的每个路径。`/add-dir` 不得扩大可写范围。工具名、描述、参数以及原生 Diff、预览和历史回放 MUST 保持不变。其他模式的写入行为不变。

#### Scenario: 目录内写入和编辑
- **WHEN** 在 `/requirements` 中调用原生 `write` 或 `edit`，且实际目标匹配项目内的 `docs/areq/<ir-id>/requirements.md`
- **THEN** 原生工具正常写入或编辑，并按原生方式显示结果。

#### Scenario: 拒绝目录外写入或编辑
- **WHEN** 任一实际目标不匹配，包括旧 `requirements/` 下的文件、缺少编号目录、多一层目录、文件名不同，或符号链接把实际目标带出允许路径（包括 `docs/` 指向项目外且 `areq/` 尚不存在）；附加目录和 `openspec/` 也不符合规则
- **THEN** 工具拒绝整次调用，不创建目录、不修改文件。

### Requirement: 需求提示词引导 DFT 访谈和按需查证

模式提示词 MUST 内联 `jch-grill-me` 的中文访谈规则及 Q1/Q2 示例。主代理 MUST 接续当前对话并沿用已确认的决定，每轮提出所有前置条件已满足的业务决策，逐题编号并给出建议答案。用户回答后重新判断哪些决策可问。主代理 MUST 从 DFT 开发人员审读需求的视角，优先追问影响适用范围、异常场景或验收的细节，并在成稿前检查每项验收标准是否可验证。

主代理 MUST 用 `read` 查阅位置已知的资料，将需要搜索或独立核实的事实交给只读 `scan`，不得询问用户本可查证的事实。提示词 MUST 要求最多同时运行两个 `scan`，按实际查证需要派工。项目资料不足时，`scan` MAY 按权限用 `knowledge_search` 查询已发布的知识库，用命中的 `ref` 调用 `knowledge_fetch` 补读原文，或搜索获准访问的网络来源。查证结果 MUST 附出处，并遵守离线设置和来源权限。内网资料只可提交到获准接收该资料的服务。

#### Scenario: 项目没有源码或本地资料不足
- **WHEN** 用户提出议题，项目为空或只有其他需求文档，查证所需资料可从获准访问的知识库或网络取得
- **THEN** 主代理读取位置已知的相关资料，按需派只读 `scan` 查找其余证据，同时最多运行两个 `scan`。访谈可在没有源码和 OpenSpec 的项目中开展。

#### Scenario: 查证已发布的知识库内容
- **WHEN** `scan` 需要查询知识库，且相关工具已获授权
- **THEN** `scan` 用 `knowledge_search` 搜索。需要补读上下文时，用命中的 `ref` 调用 `knowledge_fetch`，并在结果中附出处。

#### Scenario: 访谈中发现需要核实的事实
- **WHEN** 某个问题依赖尚未查证的事实，但还有独立的待决事项
- **THEN** 主代理派 `scan` 补查，只推迟依赖这些事实的问题，本轮继续提出其他已满足前置条件的问题。

#### Scenario: 按内联格式继续访谈
- **WHEN** 用户回答本轮的部分或全部问题
- **THEN** 主代理沿用已确认的决定，按随提示词提供的 Q1/Q2 格式提出仍待确认且前置条件已满足的问题，并逐题给出建议答案。

#### Scenario: 成稿前核对验收标准
- **WHEN** 业务决策已澄清，主代理准备形成正式需求文档
- **THEN** 主代理检查每项验收标准能否根据相应证据验证。

### Requirement: 需求模式仅保存已确认的稿件

走完决策树并达成共识后，主代理 MUST 从当前对话上下文获取 IR 编号并形成正式需求文档。保存 MUST 以用户确认当前正文和目标路径为前提。目标为当前项目的 `docs/areq/<ir-id>/requirements.md`，由原生工具保存，缺少目录时一并创建。无法保存或未获确认时，稿件留在对话中。旧需求稿不自动迁移。

#### Scenario: 项目尚无需求目录
- **WHEN** 当前对话已确定 IR 编号，用户确认正文和合法路径，且 `docs/areq/` 或编号目录不存在
- **THEN** 工具直接创建所需目录并保存已确认的版本，即使项目没有 `openspec/`，也无需初始化 OpenSpec 或再次询问。

#### Scenario: 未确认
- **WHEN** 当前对话无法确定 IR 编号、用户未确认当前正文和目标、取消确认，或只确认了此前版本
- **THEN** 主代理不发起写入。

### Requirement: 需求模式保持主代理工具与 MCP 访问边界

`/requirements` 活跃时，对主代理开放的模型工具 MUST 限于现有 `read`、可用时的 `todo`、原生 `write` / `edit` 和派工工具 `vibe_spawn`、`vibe_send`、`vibe_wait`、`vibe_list`、`vibe_kill`。工具注册、刷新或重新选择 MUST NOT 扩大该名单。Cursor 的原生 MCP 资源接口 MUST NOT 让需求模式主代理绕过 `read` 直接列举或读取资源。不得新增工具、改变原有 `read` 的行为或放宽写入范围。

#### Scenario: 调研期间添加或刷新 MCP 服务
- **WHEN** 用户在 `/requirements` 活跃期间添加并连通 MCP 服务，或服务工具列表刷新
- **THEN** 用户仍可管理服务；主代理不获得新增 MCP 工具。`scan` 仍可使用该服务已启用、已获授权且明确标为只读的工具，写入、删除及未标为只读的工具不开放。退出 `/requirements` 后，正常生效的工具选择和更新不丢失。

#### Scenario: Cursor 在需求模式请求原生 MCP 资源
- **WHEN** Cursor 在启用 `/requirements` 的主会话中通过原生接口请求列出或读取 MCP 资源，是否要求下载到磁盘均同样适用
- **THEN** 主会话不通过该接口向 Cursor 提供资源列表或内容。`scan` 已获授权的只读 MCP 能力及其他工作模式原有的 Cursor 资源行为不变。

### Requirement: PI 会话切换和恢复需求模式

`--pi` 主会话 MUST 支持通过 `/requirements` 进入、恢复和退出需求模式。激活期间 MUST 沿用需求模式原有工具白名单、访谈、查证和文档确认规则，替换而非叠加 PI 工具；不开放浏览器。模式切换 MUST 保留本次启动的基础提示、技能和扩展策略以及已启用的上下文上限和恢复策略。此例外 MUST NOT 解禁其他受限模式或解除 `--no-tools` 限制。

#### Scenario: 从 PI 进入需求访谈
- **WHEN** 以 `omp --pi` 或 `omp --pi --max-context` 启动，输入 `/requirements`，可附带第一条需求
- **THEN** 进入原有需求访谈，附带的任务只提交一次；不带任务时等待输入。主代理仅可使用需求模式已有的读写、可用的待办及专用派工工具，查证只派只读 `scan`，不保留 `bash`、`eval`、`task`、`wait` 或 Tern 操作能力。
- **AND** 仅在确认正文和路径后可保存项目内 `docs/areq/<ir-id>/requirements.md`；工具刷新、压缩、自动重试和手动调用技能均不扩大权限。

#### Scenario: 项目资料不足时查证知识库
- **WHEN** 在 PI 需求模式中，已连接的知识库服务提供已授权、已启用且明确只读的工具，或用户刷新该服务
- **THEN** `scan` 可在原有授权范围内查证并交回出处；主代理不获得服务工具或原生资源访问权，`scan` 不获得写入或未声明只读的工具。显式禁用服务时不自动启用。

#### Scenario: 重试等待期间切换模式
- **WHEN** 启用 `--max-context`，主代理正在等待重试时进入或退出 `/requirements`
- **THEN** 切换前尚未发出的续跑作废，迟到的结果不触发旧任务重启；旧访谈不能在退出后调用 PI 的浏览器，退出时查证工作者一并停止。本次上限仍对新任务有效。

#### Scenario: 回退至进入工作模式前的普通对话
- **WHEN** 用户在工作模式中通过 `/tree` 回到进入模式前的普通对话
- **THEN** OMP MUST 退出工作模式并恢复本次进入前的可用工具，遵守本次启动限制和用户的工具选择

#### Scenario: 恢复的会话与原启动方式不同
- **WHEN** 用 `omp -c --pi --max-context` 恢复原本从普通启动进入的需求会话，再输入 `/requirements` 退出
- **THEN** 恢复时不重放首条任务，仍按需求模式限制工作；退出后停止该模式工作者，恢复本次 PI 的九工具白名单及按配置可用的 Tern，仍按当前模型窗口和本次上传上限工作。
- **WHEN** 用 `omp -c` 恢复原本从 PI 进入的需求会话，再退出需求模式
- **THEN** 恢复时仍遵守需求模式权限；退出后使用本次普通启动的工具，不因历史记录沿用 PI 限制或旧的上下文上限。

#### Scenario: 不扩大其他工作模式的支持范围
- **WHEN** 在 PI 会话尝试进入或恢复 `/vibe`、`/team`、`/solution`，或在显式 `--no-tools` 会话尝试进入 `/requirements`
- **THEN** 沿用原有限制，不因新增 PI 需求模式入口取得其他工具或权限。

### Requirement: 方案模式先查找已有 IR 需求稿

OMP MUST 内置终端命令 `/solution`，复用 `/requirements` 的补全、进入、退出、会话恢复和可选首条任务。主代理 MUST 按用户输入先在项目的 `docs/areq/` 找到并读取实际存在的 `requirements.md`，从其所在目录确定 IR；找不到或不能确定时先询问，不生成方案。命令不要求输入 IR 编号，不进行程序匹配或持久化 IR 绑定。

#### Scenario: 按用户线索找到需求稿
- **WHEN** 用户给出需求标题、描述、文档路径或编号等线索
- **THEN** 主代理先确定并读取对应的需求稿，再讨论该 IR 的 SR；没有明确对应文档时先询问，不拆分或写入。

#### Scenario: 恢复方案会话
- **WHEN** 用户切换会话再恢复，最后输入不带参数的 `/solution`
- **THEN** 恢复沿用现有工作模式，不重新提交首条任务；状态标明 `/solution`；再次输入命令退出并恢复原工具。

### Requirement: 方案模式拆分并保存 SR 文档

`/solution` MUST 以已保存的 IR 为输入，按可独立实施和验收的成果拆成至少一个 SR。主代理 MUST 自动生成新编号，从 `SR-001` 起按当前 IR 内已有最大序号顺延，保留已有 SR 的编号。MUST 先确认拆分、依赖、完整文档和实际保存路径，再用原生工具按需创建或更新获准的 SR 文档与依赖清单。不执行实施任务或测试计划。

#### Scenario: 保存一个或多个 SR
- **WHEN** 用户确认方案和保存路径
- **THEN** 每个 SR 目录分别保存 `proposal.md`（范围与原因）、`design.md`（设计）、`tasks.md`（实施任务）、`test-plan.md`（验收计划）、`spec.md`（行为规格）；IR 根保存 `sr-dependencies.json`，以 SR 编号为键、直接前置 SR 编号数组为值，无依赖为 `[]`，只引用当前 IR 下存在或本批将保存的 SR，不存在循环依赖。

#### Scenario: 追加 SR 或尚未获准保存
- **WHEN** 当前 IR 已有 SR，或用户仅确认拆分但未授权保存当前稿件
- **THEN** 新 SR 不占用已有编号或替已有 SR 重编号；未获保存授权不写入，已有文件将更新时先告知用户。

#### Scenario: 维护已有方案
- **WHEN** 用户确认更新已有 SR 的材料或依赖
- **THEN** 只更新获准的文档，保持已有编号与未授权变更的材料；依赖变更同步更新该 IR 的 `sr-dependencies.json`，保留未受影响的条目。不得保存零个 SR 的方案。

### Requirement: 仅按用户明确要求发起方案审查

仅当用户明确要求审查或检查方案时，`/solution` 主代理才 MUST 通过已有派工启动原生 `reviewer`，在任务说明中指定当前 IR 的已保存需求、SR 材料和依赖清单及审查重点。拆分、保存、更新或恢复会话 MUST NOT 自动触发审查。不得更改原生 `reviewer` 的行为，也不得以审查请求代替改稿授权。

#### Scenario: 发起审查方案
- **WHEN** 用户在 `/solution` 明确请求审查或检查方案，且当前 IR 有已保存的 SR 方案
- **THEN** 主代理派发原生 `reviewer`，据实回报覆盖缺口、材料不一致、不可验收项或依赖问题等发现；审查未完成时说明原因，不将其当作无发现。不得自动改写 SR 或依赖清单。

#### Scenario: 尚无已保存的方案
- **WHEN** 用户发起审查，但当前 IR 还没有已保存的方案
- **THEN** 提示先保存方案，不把空材料当作审查通过，也不替用户保存。

#### Scenario: 未请求审查
- **WHEN** 用户只要求拆分、保存、更新方案，或恢复已有方案会话，没有明确要求审查或检查
- **THEN** 主代理不派发 `reviewer`。

### Requirement: 方案模式限制文档写入与工具权限

`/solution` MUST 沿用 `/requirements` 的主代理工具白名单及原生 `write` / `edit`；查证工作者仍使用只读 `scout`。以会话主工作目录所在 Git 仓库根为项目根，无 Git 时用主工作目录。执行层 MUST 仅放行实际路径匹配 `docs/areq/<ir-id>/sr-dependencies.json` 或 `docs/areq/<ir-id>/<sr-id>/{proposal,design,tasks,test-plan,spec}.md` 的创建或更新；两种编号目录只要求各一级非空，不校验编号格式或内容。文档根与固定文件名的匹配 MUST 遵循宿主文件系统语义：Windows 上固定文件名按 ASCII 大小写不敏感匹配（`sr-dependencies.json` 及五个 SR 文档名），Unix 上保持大小写敏感；大小写放宽 MUST NOT 扩大允许的文件名集合。主代理仍 MUST 只写本次确认的 IR。

#### Scenario: 原生工具写入已允许路径
- **WHEN** 实际目标匹配上述两种方案路径之一
- **THEN** 原生工具允许创建或更新文件并保留预览及 Diff，SR 目录不必匹配自动编号约定。

#### Scenario: Windows 上大写固定文件名
- **WHEN** Windows 上实际目标是 `docs/areq/<ir-id>/SR-DEPENDENCIES.JSON` 或某个 SR 目录下的 `PROPOSAL.MD` 等大写固定文件名
- **THEN** 按大小写不敏感匹配允许创建或更新；Unix 上同样的大写路径仍被拒绝。

#### Scenario: 拒绝越界目标
- **WHEN** 任一实际目标是 `requirements.md`、源码、`openspec/`、不允许的深度或文件名，或通过链接、路径恢复、`/add-dir` 指往允许范围外
- **THEN** 整次调用被拒绝，不创建目录、不修改文件；删除和移动仍被拒绝。

#### Scenario: 工具变化不扩大权限
- **WHEN** 方案模式中刷新或重新选择工具，或 Cursor 请求原生资源读取、直接文件修改
- **THEN** 仅原有方案模式主代理白名单继续生效；`scout` 仍只有已授权的只读能力；退出后恢复原有工具选择。
