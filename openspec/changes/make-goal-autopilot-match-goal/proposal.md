# Proposal

## Why

Fork 的 `/goal-autopilot` 无人值守实现侵入了上游 `/goal`、`ask`、审批和完成判定，其改动分散在会话、终端和工具多条路径上，导致这些上游功能与合并点不再一致。本次先把它们恢复为上游合并点 `466650e` 的原样（已完成），再在此基础上给 `/goal-autopilot` 目标加一层最小的续跑行为：自动续跑不再被停滞判定和待办阻塞拦下，续跑消息在终端可见并以用户消息身份送达模型，`ask` 对这类目标关闭，目标提示词每次都原样带上无人值守指令块。普通 `/goal` 的行为、提示词和工具集保持不变；旧无人值守的审批代办、表单自动作答和完成复核门不恢复。旧会话与兼容处理不在本次范围内。

## What Changes

- **BREAKING** `/goal-autopilot` 的语义改为“与 `/goal` 相同的命令和参数，再加续跑层行为”：不再自动处理本地工具审批、不再在 `ask` 表单上强加 60 秒超时或自动采用推荐答案、目标完成不要求先过模型复核；同时，autopilot 目标的自动续跑采用放宽规则（见下），不再与普通 `/goal` 的续跑判定完全相同。
- `/goal-autopilot` 目标的自动续跑放宽：上一轮没有工具活动、或连续两轮工具调用与结果相同，都不抑制下一轮续跑；剩余待办全部为 blocked 时仍允许续跑（调度时和计时器触发时都不检查）；续跑定时器延迟由 800ms 改为 10 秒，延迟期内用户输入、手动暂停等既有取消条件照常生效。普通 `/goal` 的停滞判定、待办检查现状和 800ms 延迟保持不变。
- 续跑消息可见性与角色：autopilot 目标的续跑消息在终端以用户消息样式可见地显示，不再使用 `display: false` 的隐藏提交；模型消息转换时，这类续跑消息以 `role: "user"` 送达模型，消息记录仍保留 `customType: "goal-continuation"` 自动标记，OMP 内部可与真人输入区分。普通 `/goal` 的续跑消息保持隐藏与原转换结果。
- `ask` 工具只对 autopilot 目标关闭：autopilot 目标为 active 时 `ask` 不在工具集中（系统提示词按工具缺席切换对应指引）；暂停、完成、删除、预算耗尽后恢复；用 `/goal-autopilot set` 替换时保持关闭，用普通 `/goal` 替换后恢复。普通 `/goal` 与无目标会话的 `ask` 不受影响，上游原生的 `ask.timeout` 行为不变。
- 目标提示词原样带指令块：每次为 autopilot 目标渲染目标提示词（建目标上下文、每轮续跑、预算触顶提醒）时，都把用户目标与一段固定的无人值守指令文字原样一起发送，不改写、不缩写；普通 `/goal` 的提示词模板不追加该块。
- 目标标记：为区分目标来源，在 `Goal` 对象上增加一个可选的 autopilot 来源标记，由 `/goal-autopilot` 命令创建/替换时写入，随目标记录持久化，普通 `/goal` 创建的目标不带标记；五点续跑差异全部以该标记为条件，标记字段会随目标事件公开。
- `/goal` 与 `/guided-goal` 恢复为与上游合并点 `466650e` 一致的行为和代码路径，含运行中（streaming/compacting）目标提交的去向、补充输入的普通排队语义和 `ask` 开着时草稿的处理；`ask` 恢复为上游原样（删除强加超时、自动回答、未答去重和过期中止等旧 fork 逻辑），仅新增上述对 autopilot 目标的工具关闭条件。
- `/task-goal set/clear/config` 只在终端 Team/Vibe 主会话可用；退出模式时清除内存目标并取消监督/续办，查看工作者时保留主会话目标及其工具限制。保留独立监督、复核设置、中文阶段和缺项续办指令块；进行中屏蔽 `ask`，结束屏蔽后沿用原有工具选择。
- 删除旧 autopilot 专有实现（会话编排、请求授权上下文、专用提示词、审批自动通过和完成复核门），不留残留引用；本次新增的续跑差异只落在标记、调度分支、消息转换、工具谓词与状态转移后的工具集刷新、续跑消息的渲染与提交管道和一个静态指令块文件上。
- 终端与 RPC 远程界面使用同一会话工具过滤：带标记的活跃目标不向模型提供 `ask`，包括同名扩展工具。暂停、完成、删除或预算耗尽只撤销过滤，不改变原有工具选择。RPC 的目标操作、续跑调度和消息形态保持不变。
- 测试只修改现有测试文件（适配期望或在现有文件中增补与新续跑行为对应的用例），不新增测试文件。
- 同步清理更新记录中已失效的旧承诺并新增本次 BREAKING 记录，同步更新规格、用户功能清单和内网快速指南中与旧行为相关的描述。

## Capabilities

### New Capabilities

- 无。

### Modified Capabilities

- `spec-driven-orchestration`: `/goal-autopilot` 从“与 `/goal` 完全一致”改为“命令与参数同 `/goal`，另有五点续跑差异（放宽停滞与待办拦截、10 秒延迟、续跑消息可见且以 user 角色送达、`ask` 关闭、提示词原样带指令块），全部只作用于带 autopilot 标记的目标”；旧无人值守生命周期、审批和表单超时要求仍删除，不恢复。
- `session-task-goal`: 限定 Team/Vibe 主会话，退出清除目标；进行中屏蔽 `ask`，切看工作者不解除屏蔽。缺项续办追加无人值守指令块，授权固定原文不变；原表单超时要求删除。

## Impact

- 代码：`packages/coding-agent` 的 `src/goals/`（恢复 `runtime.ts`、`state.ts`、`tools/goal-tool.ts`、`index.ts`，删除 `autopilot-session.ts`、`request-context.ts` 及专用提示词；本次新增只在 `runtime.ts` 的创建输入与提示词渲染、`state.ts` 的恢复白名单上加标记相关小改）、`src/tools/ask.ts` 与其明细/UI/样式/结果提示词及表单解析中的推荐逻辑（恢复基线）、`src/tools/details/goal.ts`（`Goal` 增加可选来源标记）、`src/tools/registry.ts`（`ask` 谓词加 autopilot 与 task-goal 进行阶段条件）、新增静态指令块提示词文件、`src/session/task-goal.ts`（续办文本追加点）、计划模式与 `/task-goal` 命令入口的互斥校验、`src/session/agent-session.ts` 与会话类型、`src/session/messages.ts`（模型消息转换对 autopilot 续跑消息的 user 角色处理）、`src/session/session-tools.ts`（工具注册表变更排空方法）、`src/main.ts`（提交 details 透传）、`src/modes/rpc/wire/state.ts` 与其生成物（`rpc-wire.generated.ts`、`rpc-wire.schema.json` 及 `sdk/` 下 Go/Python/Rust 三端线协议文件，仅 `Goal.origin` 一处字段增量）、`src/modes/`（交互模式的续跑调度分支与延迟、输入与审批控制器、类型和界面）、`src/sdk.ts`，`src/extensibility/extensions/wrapper.ts`，`src/ui/composer/composer.tsx`，以及 `src/slash-commands/builtin-modes.ts` 中 `/goal-autopilot` 的入口规格（含标记传递）。
- 测试：仅修改 `packages/coding-agent/test/` 中 goal、`ask`、task-goal、审批和终端相关的现有测试文件，不新增测试文件。
- 文档：delta 位于本变更的 `specs/` 下，归档时才应用到 `openspec/specs/spec-driven-orchestration/spec.md` 与 `openspec/specs/session-task-goal/spec.md` 两份主规格（其 Purpose 的一处更新由归档步骤手动完成）；同步更新 `USER_FEATURES.md`、内网快速指南及 `packages/coding-agent/CHANGELOG.md` 未发布章节。不修改上游 `docs/`，不改写已发布更新记录。
- 验收基线：以 `466650e`（`package.json` 的 `upstreamBaseline`）为 diff 基准，goal 独有文件与基线字节一致（`Goal` 来源标记和工具谓词条件除外），混合文件中的 goal/autopilot 相关改动仅剩本提案的续跑差异（保留 task-goal 相关改动），旧 autopilot 专有标识符（`autoOrchestrate`、`LocalGoalModeState`、复核门与自动审批标识）无残留。
