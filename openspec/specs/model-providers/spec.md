# model-providers Specification

## Purpose

让普通模式 Windows 用户可显式选择额外模型，让公司内网用户复用已有认证和角色默认值，并明确凭据刷新和向量回退的适用条件。

## Requirements

### Requirement: CodeAgent 工号登录

普通模式 MUST 支持通过 `/login` 选择 CodeAgent 并输入工号，使用内置 `codeagent/deepseek-v4.1-flash-1017`。不得读取 Windows 注册表凭据，包括未登录或认证被拒绝时。

#### Scenario: 保存工号
- **WHEN** 用户在 `/login` 中选择 CodeAgent 并输入工号
- **THEN** 去除首尾空白后保存，拒绝空工号。保存时不向服务发起请求。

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

#### Scenario: 上下文按模型限制
- **WHEN** 内网模式选择 `company/Qwen3.8-27B` 或其他 `company` 聊天模型
- **THEN** 前者上限为 262144 token；其他聊天模型默认为 204800 token，有专门限制者以对应规则为准。

### Requirement: 会话记忆向量模型

会话记忆 MUST 默认使用多语言向量模型。公司模式仅在记忆已启用、启动时已加载可用的本地公司认证快照且无显式向量设置时允许使用公司文本向量服务；不为选用默认服务单独联网探测认证。不得向显式配置的其他向量地址发送公司凭据。聊天服务的 base URL MUST NOT 隐式决定向量地址；自定义向量地址 MUST 只使用显式向量凭据，MUST NOT 回退通用聊天密钥；官方 OpenRouter 地址沿用现有托管解析。配置解析与环境变量回退 MUST 遵守同一规则。

#### Scenario: 使用公司默认向量服务时临时过载
- **WHEN** 符合公司默认向量条件且公司服务临时过载
- **THEN** 一次操作至多请求四次；显式向量设置不被公司默认值覆盖。

#### Scenario: 使用显式配置的其他向量地址
- **WHEN** 公司模式下启用了会话记忆且已加载可用的本地认证快照，但用户显式配置了其他向量地址
- **THEN** 显式地址优先，发往该地址的请求不携带公司默认凭据。

#### Scenario: 聊天地址不改变向量路由
- **WHEN** 仅设置了聊天服务的 base URL，未显式配置向量地址、模型或凭据
- **THEN** 向量请求不因聊天地址改写，仍按默认本地模型或公司默认条件选择，也不发送聊天服务凭据。

#### Scenario: 自定义向量地址不使用通用聊天凭据
- **WHEN** 用户显式配置了其他向量地址，环境中只有通用聊天服务密钥
- **THEN** 发往该地址的请求不携带通用聊天密钥；只有显式向量凭据可用；官方 OpenRouter 地址不受影响。
