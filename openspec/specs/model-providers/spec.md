# model-providers Specification

## Purpose

让普通模式 Windows 用户可显式选择额外模型，让公司内网用户复用已有认证和角色默认值，并明确向量回退的适用条件。

## Requirements

### Requirement: 首响应分级等待

普通启动和指定 `--max-context` 时，支持逐次调整首响应等待时间的通道（包括 Anthropic 直连和 Codex WebSocket）MUST 对同一次请求按尝试次数分级等待。默认前 3 次各等 60 秒，第 4–5 次各等 120 秒，第 6–9 次各等 300 秒，第 10 次起各等 900 秒。等待时间表不额外授予重试次数。显式首响应超时优先；显式流空闲超时是分级默认值的下限。

#### Scenario: 暂时没有首个有效响应
- **WHEN** Anthropic 直连使用默认超时和重试设置，请求未收到有效响应或只收到保活消息
- **THEN** 首次等待 60 秒后可重试，连续首响应超时最多尝试 10 次，耗尽后向调用方报告错误。用户主动取消不触发超时重试。

#### Scenario: Codex 在指定窗口下持续恢复
- **WHEN** 启用 `--max-context`，主代理或子代理通过 Codex WebSocket 重试尚未完成的对话
- **THEN** 遵循 `bounded-context-recovery`：首次超时只原样重试一次，仍失败则先缩减再续办。首响应的分级等待按同一次未完成请求的累计尝试次数计算，临时缩减或重新连接不得重置等待级别。本地预检不计次数。成功后下一次请求从首级开始，显式超时仍优先。

#### Scenario: 单独指定等待时间
- **WHEN** 用户已指定首响应超时，或该通道未采用分级等待
- **THEN** 分别按显式值或该通道原有超时策略处理，不统一改为 60 秒。

### Requirement: Codex 订阅跨会话缓存实验

`OMP_CODEX_SHARED_CACHE` MUST 默认关闭。设置 `OMP_CODEX_SHARED_CACHE=1` 启动 OMP 时，使用 Codex 订阅通道且未禁用缓存的所有会话 MUST 使用当前安装标识作为请求体的缓存键 `prompt_cache_key` 和请求头的缓存路由 `session-id`。同一配置根下的项目和 Profile 共用安装标识；不要求不同配置根或不同系统用户共用。该开关只改变请求的缓存标识和路由，不保证服务端命中、提速或节省额度。

#### Scenario: 未设置或关闭实验
- **WHEN** 启动时未设置该变量，或将其设为 `0` 后重启，包括重新打开实验期间保存的会话
- **THEN** 沿用原有会话、分支和子请求的缓存规则，不从历史会话恢复实验开关。

#### Scenario: 删除或新建会话后再次提问
- **WHEN** 启用实验，输入 `hello`，确认执行 `/delete` 或执行 `/new`，再输入 `hello`
- **THEN** 两次请求的缓存键和缓存路由相同，但会话和对话线程编号不同。第二次请求不包含上次的对话历史，也不续接上次的回答。
- **AND** `/delete` 仍删除原会话及附件，`/new` 仍保留原会话。

#### Scenario: 重启或并发使用
- **WHEN** 启用实验，在同一安装下重启 OMP，或在多个终端、项目或 Profile 中同时使用 Codex
- **THEN** HTTP 请求、WebSocket 连接（含预连接）及 Codex 远端上下文压缩使用相同的缓存路由，模型请求使用相同的缓存键。各独立会话的连接状态、历史、回答续接和账号选择仍按原规则隔离。

#### Scenario: 显式禁用缓存或使用其他通道
- **WHEN** 开启实验但该请求已显式禁用缓存，或使用非 Codex 订阅通道
- **THEN** 不应用共享标识，沿用该请求原有的缓存和路由行为。

### Requirement: CodeAgent 工号登录

普通模式 MUST 支持通过 `/login` 选择 CodeAgent 并输入工号，使用内置 `codeagent/deepseek-v4.1-flash-1017`。不得读取 Windows 注册表凭据，包括未登录或认证被拒绝时。

#### Scenario: 保存工号
- **WHEN** 用户在 `/login` 中选择 CodeAgent 并输入工号
- **THEN** 去除首尾空白后保存，拒绝空工号。保存时不向服务发起请求。

#### Scenario: 共享登录与同网关自定义型号
- **WHEN** 用户启用账号共享服务，或为 CodeAgent 增加使用原公司网关的其他型号
- **THEN** CodeAgent 工号 MUST 可按通用账号共享和迁移规则使用，不限定在保存工号的设备上。同一公司网关的其他 CodeAgent 型号 MUST 可复用已保存的工号，无需逐个登录。
- **AND** 改用其他网关地址时 MUST NOT 自动提供本机或共享的工号，即使型号与内置型号同名。用户为该地址单独提供的凭据仍可使用。

#### Scenario: 按公司网关协议调用 CodeAgent
- **WHEN** 用户选择内置 `deepseek-v4.1-flash-1017`
- **THEN** 使用网关声明的 409600 token 总上下文。OMP 通过 `max_tokens` 发送 49152 token（48K）的默认输出上限，并允许调用方设置更小的限额。若网关按请求的输出上限预留空间，默认值对应 360448 token 的输入预算。
- **AND** 使用工号作为 Bearer 凭据，不发送 `X-Auth-Token` 或 `tool_stream`。用户选择关闭思考时发送 `thinking.type: "disabled"`。
- **AND** 用量优先采用 `completion_tokens_details.reasoning_tokens`，缺失时读取 `output_tokens_details.reasoning_tokens`。思考 token 只记明细，计入网关已报告的输出用量，不重复累加。

#### Scenario: CodeAgent 流式响应诊断
- **WHEN** CodeAgent 开始返回思考、正文或工具调用的流式数据
- **THEN** 请求诊断按通用机制接收原始流事件，并更新首事件状态。

#### Scenario: CodeAgent HTTP 请求和响应转储
- **WHEN** 启用 `PI_REQ_DEBUG=1` 并向 CodeAgent 发出 HTTP 请求
- **THEN** 使用与其他模型相同的机制记录 HTTP 请求与响应，包括错误响应。

### Requirement: Windows Ascend 模型

仅 Windows 普通模式（排除公司内网离线模式和 CodeAgent 通道）MUST 提供内置 `ascend`。不得自动选为默认模型，不得打包到 `models.json`。

#### Scenario: 登录与退出
- **WHEN** 用户执行 `/login`，选择 Ascend 并输入 API Key
- **THEN** 持久化凭据，重启复用，无需手写 `models.yml`。不得从 `ASCEND_API_KEY` 读取凭据。
- **WHEN** 用户通过 `/logout` 退出 Ascend
- **THEN** 清除保存的凭据，停止使用该凭据访问服务。

#### Scenario: 同步模型列表
- **WHEN** 登录成功或触发常规模型刷新
- **THEN** 复用模型发现及缓存机制，通过 `GET https://models.ascend.huawei.com/v1/models` 同步可选型号，以成功返回的列表为准，不保留固定白名单。

#### Scenario: 调用模型
- **WHEN** 获取列表或发起对话
- **THEN** 模型发现和聊天请求使用项目通用的代理、证书校验和重定向规则。Ascend 不单独指定代理或修改 `NO_PROXY`。使用 `Authorization: Bearer <API Key>`。对话使用 `openai-completions` 调用 `POST /v1/chat/completions`，支持工具和推理。
- **WHEN** 选择任意 Ascend 型号
- **THEN** 上下文为 200000，最大输出为 32768。Qwen 全系支持文本和图片，其余默认仅文本。`qwen4-35b-a3b` 的图文请求与手动设置 `baseUrl=https://models.ascend.huawei.com/v1`、`api=openai-completions`、`authHeader=true` 的行为一致。

### Requirement: 公司模型认证

公司内网模式 MUST 复用有效的 Claude 配置调用公司模型，无需另行登录；凭据变更在重启后生效。

#### Scenario: 公司凭据无效
- **WHEN** 公司认证无效且请求依赖公司模型
- **THEN** 提示原因并让该请求失败。恢复会话、派生子代理及重试时同样保留公司模型选择，不自动换用公网模型。用户更新凭据后需重启。

### Requirement: 公司模型角色和上下文

内网使用内置公司模型列表。公司模型可用且对应角色未配置时，系统 MUST 用 `Deepseek-v4.1-Flash` 处理对话、计划和普通子任务，用 `GLM-5.3-public` 处理深度任务，用 `Qwen3.8-27B` 处理轻量任务、识图和顾问，用 `Qwen3.6-35B-A3B` 处理微型任务和提交说明。

#### Scenario: 缺省角色与显式选择
- **WHEN** 公司模型可用且用户未配置角色，或用户显式配置角色或手动选模
- **THEN** 无配置的角色采用上述默认值；显式配置或手动选择优先，不改写用户保存的模型设置。

#### Scenario: 不同角色的缺省思考强度
- **WHEN** 使用公司模型的缺省角色分配
- **THEN** 对话和普通子任务使用 `high`，计划和深度任务使用 `xhigh`，轻量任务使用 `low`，识图使用 `medium`，顾问使用 `xhigh`，微型任务关闭思考，提交说明使用 `low`。
- **AND** 仅对未配置的角色提供这些默认值，不覆盖用户的显式选择，不写入已保存的角色配置。

#### Scenario: 上下文按模型限制
- **WHEN** 内网模式选择 `company/Qwen3.8-27B` 或其他 `company` 聊天模型
- **THEN** 前者上限为 262144 token；其他聊天模型默认为 204800 token，有专门限制者以对应规则为准。

### Requirement: 会话记忆向量模型

会话记忆 MUST 默认使用多语言向量模型。公司模式仅在记忆已启用、启动时已加载可用的本地公司认证快照且无显式向量设置时允许使用公司文本向量服务；不为选用默认服务单独联网探测认证。不得向显式配置的其他向量地址发送公司凭据。聊天服务的 base URL MUST NOT 隐式决定向量地址；自定义向量地址 MUST 只使用显式向量凭据，MUST NOT 回退通用聊天密钥；官方 OpenRouter 地址沿用现有托管解析。配置解析与环境变量回退 MUST 遵守同一规则。

#### Scenario: 使用公司默认向量服务时临时过载
- **WHEN** 符合公司默认向量条件且公司服务临时过载
- **THEN** 一次召回、重建或补齐记忆向量时，各批次累计收到第四次过载响应后，MUST 停止本次操作的重试和后续请求；只有过载失败计入限额。显式向量设置不被公司默认值覆盖。

#### Scenario: 分批重建记忆向量
- **WHEN** 更换为公司默认向量模型，全部记忆需要分四批以上处理
- **THEN** 服务正常响应时 MUST 完成全部批次；只有全部批次处理完成后才替换旧向量，重建中断时保留旧向量。

#### Scenario: 使用显式配置的其他向量地址
- **WHEN** 公司模式下启用了会话记忆且已加载可用的本地认证快照，但用户显式配置了其他向量地址
- **THEN** 显式地址优先，发往该地址的请求不携带公司默认凭据。

#### Scenario: 聊天地址不改变向量路由
- **WHEN** 仅设置了聊天服务的 base URL，未显式配置向量地址、模型或凭据
- **THEN** 向量请求不因聊天地址改写，仍按默认本地模型或公司默认条件选择，也不发送聊天服务凭据。

#### Scenario: 自定义向量地址不使用通用聊天凭据
- **WHEN** 用户显式配置了其他向量地址，环境中只有通用聊天服务密钥
- **THEN** 发往该地址的请求不携带通用聊天密钥；只有显式向量凭据可用；官方 OpenRouter 地址不受影响。

### Requirement: OpenCode Go 免费模型筛选与排序
`opencode-go/free` MUST 仅使用当前 OpenCode Go 目录中可用、明确免费且不消耗付费套餐额度的聊天模型。首选和备用 MUST 按官方发布日期从新到旧排列，不按响应速度、能力评分或首次发现时间选择。

#### Scenario: 较新的型号不一定免费
- **WHEN** 免费聊天模型 A 比 B 发布得晚，B 响应更快，目录中还有更新的收费、消耗套餐额度、计费信息不明或非聊天型号
- **THEN** 首选 A，备用为 B，其余型号均不参与此次选择。

### Requirement: 从界面选择并保存稳定名称
用户 MUST 能在原有模型界面搜索并选择 `opencode-go/free`，可临时使用、设为默认模型或分配给角色。保存设置时 MUST 保留 `opencode-go/free`，不得用当时的实际型号代替。执行时默认采用实际模型支持的最高常规思考等级，允许通过原有界面调整；不支持调节的型号沿用原生行为。

#### Scenario: 设置后再次使用
- **WHEN** 用户在界面将 `opencode-go/free` 设为默认模型或某个角色的模型，随后重新打开设置并使用该选择
- **THEN** 界面和配置按普通模型使用 `opencode-go/free`，发给服务商的请求使用实际免费型号。界面不为该入口增加特殊显示。
- **AND** 未指定思考等级时使用该型号支持的最高常规等级；用户显式选择受支持的其他等级后，按其选择执行。

### Requirement: 免费限制只适用于 free 内部路由
`opencode-go/free` MUST 先对当前型号使用原生账号轮换和重试，仍不可用且请求可安全重发时再尝试下一免费型号。候选耗尽时 MUST 像普通模型一样返回失败。上游仍可按原有策略切到其他模型，包括付费模型。`free` MUST NOT 改写或拦截上游的选模、备用、会话恢复或辅助功能策略。

#### Scenario: 上游配置了付费备用 C
- **WHEN** `free` 的候选按顺序为 A、B，A 在原生账号重试后仍不可用，上游允许故障切换并配置了付费备用 C
- **THEN** 先尝试 B，B 成功则本次请求结束；B 也不可用时 `free` 返回失败，上游可按配置使用 C。
- **AND** 直接选择 A 时不插入 B，仍按 A 原有的备用设置处理。

#### Scenario: 上游没有可用备用
- **WHEN** A 和 B 均不可用，且上游没有可用备用
- **THEN** 请求按普通模型失败处理，`free` 不自行选择 C。

### Requirement: 目录变化后自动更新候选
原有目录刷新后，`opencode-go/free` MUST 使用更新后的候选，无需用户修改配置。没有合格候选时，入口按普通不可用模型处理。

#### Scenario: 原型号失效或免费名单为空
- **WHEN** 通过免费入口使用过 A，随后目录刷新，A 下架或转收费，并出现更新的合格型号 B
- **THEN** 再次使用该入口时请求 B，不再通过该入口请求 A，已保存的名称不变。
- **AND** 若目录中已无可确认免费的候选，`free` 自身不可用；上游照常处理缺失模型。
