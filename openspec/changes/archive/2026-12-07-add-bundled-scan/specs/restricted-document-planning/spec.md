# Spec Delta

## MODIFIED Requirements

### Requirement: 内置需求模式沿用 Vibe

fork MUST 内置 `/requirements`，无需额外安装或配置，沿用 `/vibe` 的补全、进入、退出、会话恢复和显示，可附带首条任务，不新增界面。`/vibe`、`/requirements`、`/solution`、`/team` 在同一会话内 MUST 互斥。

`/requirements` MUST 复用上游 Vibe 的内置主代理和派工方式，新派发的只读查证工作者仅允许内置 `scan`，不再允许新派发 `scout`。模式提示词 MUST 沿用 Vibe 的方式，在每轮用户输入前追加。标准 OpenSpec 工具和技能保持不变。

#### Scenario: 进入、恢复与退出
- **WHEN** 用户进入 `/requirements`，随后切换会话并恢复，最后退出模式
- **THEN** 附带的首条任务只提交一次，恢复和退出沿用 `/vibe`；进入和恢复提示标明 `/requirements` 与只读 `scan`，退出提示标明退出的是 `/requirements`，不得误报为普通 `/vibe`。未附带任务时等待用户输入。其他既有工作模式的提示不变。

#### Scenario: 需求模式新派发查证工作者
- **WHEN** 主代理在 `/requirements` 调用 `vibe_spawn` 派发 `cli: "scan"` 或尝试派发 `cli: "scout"`
- **THEN** `scan` 使用随包定义和快速查证预算，通过原有 Vibe 结果通道交回报告；`scout` 不会被启动。旧会话和历史工作者保留原类型，不因新派工名单而改名或重新派工。

### Requirement: 需求提示词引导 DFT 访谈和按需查证

模式提示词 MUST 内联 `jch-grill-me` 的中文访谈规则及 Q1/Q2 示例。主代理 MUST 接续当前对话并沿用已确认的决定，每轮提出所有前置条件已满足的业务决策，逐题编号并给出建议答案。主代理 MUST 从 DFT 开发人员审读需求的视角，优先追问影响适用范围、异常场景或验收的细节，并在成稿前检查每项验收标准是否可验证。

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

### Requirement: 需求模式保持主代理工具与 MCP 访问边界

`/requirements` 活跃时，对主代理开放的模型工具 MUST 限于现有 `read`、可用时的 `todo`、原生 `write` / `edit` 和派工工具 `vibe_spawn`、`vibe_send`、`vibe_wait`、`vibe_list`、`vibe_kill`。工具注册、刷新或重新选择 MUST NOT 扩大该名单。Cursor 的原生 MCP 资源接口 MUST NOT 让需求模式主代理绕过 `read` 直接列举或读取资源。不得新增工具、改变原有 `read` 的行为或放宽写入范围。

#### Scenario: 调研期间添加或刷新 MCP 服务
- **WHEN** 用户在 `/requirements` 活跃期间添加并连通 MCP 服务，或服务工具列表刷新
- **THEN** 用户仍可管理服务；主代理不获得新增 MCP 工具。`scan` 仍可使用该服务已启用、已获授权且明确标为只读的工具，写入、删除及未标为只读的工具不开放。退出 `/requirements` 后，正常生效的工具选择和更新不丢失。

#### Scenario: Cursor 在需求模式请求原生 MCP 资源
- **WHEN** Cursor 在启用 `/requirements` 的主会话中通过原生接口请求列出或读取 MCP 资源，是否要求下载到磁盘均同样适用
- **THEN** 主会话不通过该接口向 Cursor 提供资源列表或内容。`scan` 已获授权的只读 MCP 能力及其他工作模式原有的 Cursor 资源行为不变。

### Requirement: 方案模式限制文档写入与工具权限

`/solution` MUST 沿用 `/requirements` 的主代理工具白名单及原生 `write` / `edit`；查证工作者仍使用只读 `scout`。以会话主工作目录所在 Git 仓库根为项目根，无 Git 时用主工作目录。执行层 MUST 仅放行实际路径匹配 `docs/areq/<ir-id>/sr-dependencies.json` 或 `docs/areq/<ir-id>/<sr-id>/{proposal,design,tasks,test-plan,spec}.md` 的创建或更新；两种编号目录只要求各一级非空，不校验编号格式或内容。主代理仍 MUST 只写本次确认的 IR。

#### Scenario: 原生工具写入已允许路径
- **WHEN** 实际目标匹配上述两种方案路径之一
- **THEN** 原生工具允许创建或更新文件并保留预览及 Diff，SR 目录不必匹配自动编号。

#### Scenario: 拒绝越界目标
- **WHEN** 任一实际目标是 `requirements.md`、源码、`openspec/`、不允许的深度或文件名，或通过链接、路径恢复、`/add-dir` 指往允许范围外
- **THEN** 整次调用被拒绝，不创建目录、不修改文件；删除和移动仍被拒绝。

#### Scenario: 工具变化不扩大权限
- **WHEN** 方案模式中刷新或重新选择工具，或 Cursor 请求原生资源读取、直接文件修改
- **THEN** 仅原有方案模式主代理白名单继续生效；`scout` 仍只有已授权的只读能力；退出后恢复原有工具选择。
