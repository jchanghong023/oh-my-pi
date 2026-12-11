# Spec Delta

## ADDED Requirements

### Requirement: `/goal-autopilot` 命令参数与普通目标一致

终端 MUST 保留 `/goal-autopilot` 命令及其参数集（无参切换、`<objective>`、`set/show/pause/resume/drop/budget`）。除本 delta 的续跑差异要求外，它的可观察行为（生成的目标、状态迁移、预算处理、拒绝条件）MUST 与同一输入的 `/goal` 相同；它不得再提供自动审批、表单自动作答或完成复核门。

#### Scenario: 用目标创建并推进

- **WHEN** 用户使用 `/goal-autopilot <目标>` 创建目标并继续执行、暂停、恢复、查看或删除
- **THEN** 目标的正文、状态和用量上限与使用 `/goal` 创建时相同，后续命令的结果也相同

#### Scenario: 参数与各状态冲突情形一致

- **WHEN** 用户对 `/goal-autopilot` 使用无参、`set`、`show`、`pause`、`resume`、`drop` 或 `budget` 任一形式，或在 goal 被禁用、处于计划模式、已有活跃目标、目标为空、预算无效，或目标处于暂停、预算耗尽或已完成窗口时调用它
- **THEN** 每种情形的成功或拒绝结果与同一输入给 `/goal` 时相同，包括：活跃或预算耗尽时裸目标被拒而 `set` 可替换，暂停时裸目标与 `set` 均被拒、无参打开菜单

#### Scenario: 禁用工具时拒绝提交正文

- **WHEN** 在 `--no-tools` 会话试图通过任一命令创建目标
- **THEN** 不创建目标，也不把目标正文作为普通消息提交

#### Scenario: 运行中提交与补充输入按普通规则

- **WHEN** 使用 `/goal-autopilot` 的目标运行期间，用户在工具批次执行中提交补充消息、在流式输出或压缩期间提交目标命令，或对话开着时发送草稿
- **THEN** 补充消息的送达时机、目标命令的提交去向和草稿处理与同一情形下 `/goal` 完全相同；不按完整工具批次排队，也不注入自动编排指令

#### Scenario: 完成判定按普通 goal 处理

- **WHEN** 模型进入完成判定，或通过 goal 工具恢复一个已暂停的目标
- **THEN** 目标按普通 `/goal` 的完成与恢复行为处理，首次完成调用即完成并产生相同的预算报告，不要求额外的复核轮次

### Requirement: autopilot 目标自动续跑放宽停滞与待办拦截并延迟十秒

对带 autopilot 来源标记且 active 的目标，终端空闲时 MUST 自动续跑；上一轮没有工具活动或与上一轮工具调用和结果完全相同 MUST NOT 抑制下一轮；剩余待办全部为 blocked MUST NOT 拦截续跑，调度时与计时器触发时都不得以此为门禁。续跑延迟 MUST 为 10 秒。普通 `/goal` 目标的停滞判定、延迟和检查保持原样。

#### Scenario: 无工具活动的一轮后仍续跑

- **WHEN** autopilot 目标的一轮自动续跑只产生了文本回复、没有任何工具调用
- **THEN** 空闲后仍允许下一轮自动续跑，不因本轮无活动被压制

#### Scenario: 连续相同工具轮次后仍续跑

- **WHEN** autopilot 目标连续两轮的工具调用与结果完全相同
- **THEN** 空闲后仍允许下一轮自动续跑，不因重复活动被压制

#### Scenario: 待办全部 blocked 时仍续跑

- **WHEN** autopilot 目标运行时剩余待办全部标记为 blocked
- **THEN** 续跑照常调度并在计时器触发时发出，不以待办状态拦截

#### Scenario: 十秒延迟窗口内可被打断

- **WHEN** autopilot 目标一轮结束并进入续跑延迟，用户在 10 秒内输入内容、暂停目标或让会话忙碌
- **THEN** 本次续跑被取消，即使用户删空了草稿或正在等待本地命令的确认；延迟届满且仍空闲、无输入时才发出

#### Scenario: 既有门禁继续生效

- **WHEN** autopilot 目标已完成、被手动暂停、达到显式预算上限，或会话不空闲、压缩或有草稿输入
- **THEN** 不发出续跑消息，与普通 goal 的门禁结果一致

### Requirement: autopilot 续跑消息可见并以用户角色送达模型

autopilot 目标的续跑消息 MUST 在终端以用户消息样式可见地显示；送入模型的消息转换 MUST 把这类消息作为 `role: "user"` 消息，消息记录 MUST 仍保留 `customType: "goal-continuation"` 自动标记以便与真人输入区分。普通 `/goal` 目标的续跑消息保持隐藏显示和原有转换结果。

#### Scenario: 终端里能看到续跑消息

- **WHEN** autopilot 目标的续跑延迟届满并发出续跑消息
- **THEN** 终端转录中出现该续跑消息，样式与用户发送的消息一致，而不是隐藏消息；不提供只适用于真人消息的编辑、重试、回退或分叉操作

#### Scenario: 模型以用户角色收到续跑消息

- **WHEN** 模型请求组装到一条 autopilot 续跑消息
- **THEN** 该消息在模型上下文中是 user 角色；会话记录里它的 customType 仍是 `goal-continuation`，不会被当成真人输入处理

### Requirement: `ask` 只对 active 的 autopilot 目标关闭

autopilot 目标为 active 时，`ask` MUST 不出现在模型的可用工具集中，系统提示词中以工具在场为条件的指引随之切换；目标暂停、完成、删除或预算耗尽后 `ask` MUST 恢复（无其他关闭条件、例如进行中的 `/task-goal` 时才实际在场）。用 `/goal-autopilot set` 替换后保持关闭，用普通 `/goal set` 替换后恢复。普通 `/goal` 目标和无目标会话的 `ask` 行为不变。

#### Scenario: active 时模型没有 ask 工具

- **WHEN** autopilot 目标处于 active 且模型准备下一轮请求，包括 RPC 远程界面切入已保存的活跃目标或扩展提供了同名工具
- **THEN** 工具集中没有 `ask`，模型不会发起表单等待，也不会收到超时自动答案

#### Scenario: 状态变化后 ask 恢复

- **WHEN** autopilot 目标被暂停、完成、删除，或预算耗尽进入预算受限状态
- **THEN** 仅撤销 autopilot 造成的限制；原本选中的 `ask` 重新可用，原本未选中的仍不出现

#### Scenario: 替换命令决定是否继续关闭

- **WHEN** 用 `/goal-autopilot set` 替换当前目标，或用 `/goal set` 替换当前 autopilot 目标
- **THEN** 前者新目标仍关闭 `ask`，后者新目标恢复 `ask`

#### Scenario: 恢复与重开后重新关闭

- **WHEN** autopilot 目标从暂停恢复、预算受限时调高预算回到 active，或带标记的 active 目标在会话关闭重开后恢复
- **THEN** `ask` 再次不可用，与目标刚创建时一致

### Requirement: autopilot 目标提示词原样带无人值守指令块

每次为 autopilot 目标渲染目标提示词（建目标上下文、每轮续跑、预算触顶提醒）时，MUST 把用户目标与固定的无人值守指令块原样一起发送，文字不得改写、缩写或调整；普通 `/goal` 目标的提示词 MUST NOT 包含该块。

#### Scenario: 建目标与每轮续跑都带原样指令块

- **WHEN** 用 `/goal-autopilot` 创建目标，以及后续每一轮自动续跑组装提示词
- **THEN** 发给模型的目标提示词中同时出现用户目标原文和指令块原文，逐字一致

#### Scenario: 预算触顶提醒同样带原样指令块

- **WHEN** autopilot 目标达到显式预算上限并发出预算触顶提醒
- **THEN** 提醒中同时出现用户目标原文和指令块原文，逐字一致

#### Scenario: 普通 goal 提示词不带指令块

- **WHEN** 用 `/goal` 创建目标并续跑，预算触顶时同理
- **THEN** 提示词保持上游基线内容，不出现该指令块

## REMOVED Requirements

### Requirement: 无人值守目标的生命周期

**Reason**: 旧无人值守生命周期（自动编排领域通知、压缩恢复编排、工具批次后补充输入提升等）随旧专有实现一并删除，不恢复；本次 autopilot 只保留上文的最小续跑差异。旧会话与兼容处理不在本次范围内。

**Migration**: 需要目标推进时直接使用 `/goal` 的全部参数；需要终端空闲后自动续跑时使用 `/goal-autopilot`，其续跑行为按上文要求。旧版自动审批、复核门和表单自动作答不再提供。

### Requirement: 无人值守审批和表单接口

**Reason**: 自动处理本地审批和表单超时作答是旧 fork 对上游审批与 `ask` 的扩展；恢复上游原行为后，该授权模式不再存在。

**Migration**: 审批由用户当场确认，`ask` 表单按普通规则填写或按上游 `ask.timeout` 设置处理；autopilot 目标下 `ask` 直接不可用，不得再依赖 60 秒自动采用推荐或无推荐时自动放行。
