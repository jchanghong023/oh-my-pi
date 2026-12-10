# Design

## Context

验收顾问是 fork 在 `packages/coding-agent/src/session/session-advisors.ts` 中实现的第二位内置顾问，仅在 `/vibe` 或 `/team` 开启且没有非空自定义 `advisors` 名单时运行。它与上游默认顾问共用顾问运行时（runtime、advise 工具、yield queue、catchup 等待），但有一套专属状态机：收尾复核、10 分钟提醒间隔、待发提醒定时器和 `<acceptance-authorization>` 授权注入。接线分布在 `session-advisors.ts`（定义与状态机）、`agent-session.ts`（host 回调与调用点）、`input-controller.ts`（ESC 取消待发提醒）三处及测试 mock。

约束（来自 proposal 与更新后的 spec）：只删除验收顾问相关内容；上游默认顾问、自定义名单、Advisor 开关、catchup/yield/auto-resume 等共享基础设施、工作模式本身均不变。

## Goals / Non-Goals

**Goals:**

- 删除干净：验收顾问的注册、提示词、专属状态机、授权注入、全部接线、专用测试和文档描述一并删除，不留“默认关闭但代码还在”的死路径。
- 保持上游单顾问行为逐字节不变：默认顾问的模型选择、提示词、工具、cadence、advise 路由和自动续跑逻辑不受影响。

**Non-Goals:**

- 不改动 `/vibe`、`/team`、`/requirements`、`/solution` 的工作模式行为本身（仅去掉验收顾问注入）。
- 不改动 Goal、自定义 advisors 名单解析、AdvisorCatchup 事件、`waitForCatchup` 等共享基础设施。
- 不处理历史 transcript 中可能存在的验收提醒卡片（那是已送达的历史消息，删除代码不回溯改写历史）。

## Decisions

- **顾问名单简化为上游形态**：`#resolveAdvisorRuntimeDescriptors` 删除 `#acceptanceVibeEnabled` 分支和 `acceptanceOnly` 参数，roster 只剩“自定义名单或 `[DEFAULT_ADVISOR]`”；删除 `BUILTIN_ADVISORS`、`ACCEPTANCE_ADVISOR`、slug 三元判断。`setAcceptanceVibeEnabled` 及 `AgentSession.setVibeModeState` 中的同步调用一并删除。备选方案是保留开关但恒为 false——会留下死代码，与“删除干净”矛盾，故不采用。
- **提示词与 advise 路由去分支**：删除 `prompts/advisor/acceptance.md` 及导入，`systemPrompt` 恒为 `prompt.render(advisorSystemPrompt, ...)`；advise 回调的 `acceptance ? #stageAcceptanceAdvice : #routeAdvice` 改为恒走 `#routeAdvice`；`beginUpdate` 的 `!acceptance &&` 条件、`onTurnSuccess` 的 finish-review 调用、turn-end 回调中对验收顾问的特殊派发（仅任务未完成时以 `dispatch: false` 捕获）与构建时的 objective 种子捕获逻辑全部删除。
- **删除整个验收状态机**：删除 `AcceptanceTask`/`AcceptanceReview` 类型、五项 `#acceptance*` 字段、相关常量（slug、10 分钟间隔、recheck 文案、authorization 文案），以及 `onAcceptanceUserInput`、`cancelAcceptanceTask`、`cancelPendingAcceptanceTask`、`applyAcceptanceAuthorization`/`stripAcceptanceAuthorization`、`onPrimaryRunSettled`、`onAcceptanceJobTreeSettled`、`#invalidateAcceptanceReview`、`#tryAcceptanceReview`、`#isCurrentAcceptanceReview`、`#stageAcceptanceAdvice`、`#finishAcceptanceReview`、`#armAcceptanceRetry`、session-advisors 侧 `#canReviewAcceptance` 等全部方法；host 接口的 `canReviewAcceptance` 与 `deliverAcceptanceReminder` 同步删除。`prepareForHeadlessAdvisorDrain` 去掉取消调用和 slug 排除，对所有顾问统一 `flushHeld()`。
- **AgentSession 只删验收专用件，共享件保留**：删除 `#canReviewAcceptance`、`#deliverAcceptanceReminder`、host 回调、`onJobSettled` 的验收订阅、上下文变换中的授权调用、四处 `onAcceptanceUserInput` 调用、运行结束的 `onPrimaryRunSettled` 调用、`cancelPendingAcceptanceTask` 公开包装及其在 `abort()` 中的调用。`#lastTurnSettledCleanly` 同时被恒定等待者续跑逻辑使用，保留；`#promptAgentInitiatedMessage` 为共享代码，保留。
- **ESC 行为回归上游链路**：`input-controller` 删除 `cancelPendingAcceptanceTask()` 分支后，空闲时按 ESC 直接落入原有的草稿保护/双击 ESC 动作分支；不再有“吞掉一次 ESC 取消待发提醒”的行为。这是删除验收顾问的预期后果，写入 CHANGELOG。
- **测试清理而非改写**：删除 `acceptance-advisor-continuation.test.ts` 整文件（其保护的契约已不存在）；删除测试 helper（`tcodingagen16.ts`）中的 `cancelPendingAcceptanceTask` mock 及会话句柄类型中的对应成员；`advisor-tool-call-loop-guard.test.ts` 中仅为验收顾问让路的注释/mock 清理，保留其原有守护断言。
- **不新增任何替代机制**：不加配置开关、不保留“可重新启用的验收顾问”入口；`fork-runtime` spec 以一条新的“内置顾问名单”Requirement 取代被删除的“内置双顾问”，确保删除后的单顾问契约仍有 spec 覆盖。

## Risks / Trade-offs

- [残留引用导致编译失败] → `bun run check` 类型检查兜底；验收标准包含全仓 grep 无 `acceptance advisor` 相关符号残留（授权文案、slug、提示词文件名等）。
- [误删共享基础设施] → 逐项核对：`#lastTurnSettledCleanly`、`#promptAgentInitiatedMessage`、catchup 等待、yield queue、`#routeAdvice`、auto-resume 抑制标志均被上游/共享路径使用，删除前先确认调用方清单，只删验收专用调用。
- [ESC 空闲行为变化] → 明确列入 BREAKING 删除说明；无待发提醒可取消，落入既有双击 ESC 逻辑是正确回退。
- [已保存会话 transcript 中的授权消息] → 授权为 per-call 上下文消息，不落盘为正式消息；`stripAcceptanceAuthorization` 随状态机一并删除后无残留处理需求（apply 阶段以全仓 grep 复核）。
- [公开 API 面] → `cancelPendingAcceptanceTask` 出现在 `AgentSession` 与测试会话句柄类型上；删除时同步删除类型成员并以全仓搜索确认无 SDK/RPC 调用方。

## Migration Plan

无数据迁移。代码为单次删除变更，回滚即还原该提交；已运行的会话重启后生效。文档与 CHANGELOG 在同一次变更内同步更新，归档时由 specs delta 将主 spec 的“内置双顾问”替换为“内置顾问名单”。
