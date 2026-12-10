# Tasks

行号为规划时的锚点，实施时以符号搜索为准；只删除验收顾问相关内容，不动上游共享基础设施。

## 1. 删除 session-advisors 中的验收顾问核心

- [x] 1.1 删除常量、类型、字段与提示词导入：`ACCEPTANCE_ADVISOR`、`BUILTIN_ADVISORS`、`ACCEPTANCE_ADVISOR_SLUG`、`ACCEPTANCE_REMINDER_INTERVAL_MS`、`ACCEPTANCE_RECHECK`、`ACCEPTANCE_AUTHORIZATION`、`AcceptanceTask`/`AcceptanceReview` 接口、五项 `#acceptance*` 字段、`advisorAcceptancePrompt` 导入，并删除 `prompts/advisor/acceptance.md` 文件；验证：`grep` 本文件无上述符号残留，`prompts/advisor/acceptance.md` 不存在。
- [x] 1.2 简化顾问名单解析：`#resolveAdvisorRuntimeDescriptors` 去掉 `#acceptanceVibeEnabled` 分支与 `acceptanceOnly` 参数（roster 只剩自定义名单或 `[DEFAULT_ADVISOR]`），slug 三元判断简化；`#buildAdvisorRuntime` 去掉 `acceptanceOnly` 参数及相应状态清理分支；删除 `setAcceptanceVibeEnabled` 与 `#acceptanceAdvisor` getter；验证：`grep -n "acceptanceOnly\|setAcceptanceVibeEnabled\|BUILTIN_ADVISORS" src/session/session-advisors.ts` 无命中。
- [x] 1.3 构建与运行回调去分支：advise 回调恒走 `#routeAdvice`；`systemPrompt` 恒为渲染 `advisorSystemPrompt`；`beginUpdate` 去掉 `!acceptance &&` 前提；`onTurnSuccess` 去掉 finish-review 调用；turn-end 回调去掉验收顾问特殊派发块；构建种子逻辑去掉 objective 捕获；验证：`grep -n "acceptance" src/session/session-advisors.ts` 仅剩随后任务删除的状态机引用，无构建期分支残留。
- [x] 1.4 删除验收状态机全部方法与 host 接口成员：`onAcceptanceUserInput`、`cancelAcceptanceTask`、`cancelPendingAcceptanceTask`、`#invalidateAcceptanceReview`、`applyAcceptanceAuthorization`、`stripAcceptanceAuthorization`、`onPrimaryRunSettled`、`onAcceptanceJobTreeSettled`、`#canReviewAcceptance`、`#tryAcceptanceReview`、`#isCurrentAcceptanceReview`、`#stageAcceptanceAdvice`、`#finishAcceptanceReview`、`#armAcceptanceRetry`，及 host 接口的 `canReviewAcceptance`、`deliverAcceptanceReminder`；清理全部内部调用点（rebuild、reset、模式切换、无头 drain 等处的 cancel/invalidate 调用），`prepareForHeadlessAdvisorDrain` 改为对所有顾问统一 `flushHeld()`；验证：`grep -n "Acceptance\|acceptance" src/session/session-advisors.ts` 无任何命中。

## 2. 删除 agent-session 与输入控制的接线

- [x] 2.1 删除 host 回调与上下文注入：`canReviewAcceptance`、`deliverAcceptanceReminder` 的宿主实现，`onJobSettled` 的验收订阅，上下文变换中的 `applyAcceptanceAuthorization` 调用；验证：`grep -n "Acceptance" src/session/agent-session.ts` 不再出现这些符号。
- [x] 2.2 删除全部调用点：四处 `onAcceptanceUserInput`、运行结束的 `onPrimaryRunSettled`、`setVibeModeState` 中的 `setAcceptanceVibeEnabled` 同步、`abort()` 中的取消调用、公开包装 `cancelPendingAcceptanceTask()` 及其在会话句柄类型中的成员；验证：全仓 `grep -rn "onAcceptanceUserInput\|onPrimaryRunSettled\|setAcceptanceVibeEnabled\|cancelPendingAcceptanceTask" packages/coding-agent/src` 无命中。
- [x] 2.3 删除 `#canReviewAcceptance` 与 `#deliverAcceptanceReminder`；保留共享的 `#lastTurnSettledCleanly`（恒定等待者续跑逻辑在用）与 `#promptAgentInitiatedMessage`，不得误删；验证：`bun run check` 类型检查通过。
- [x] 2.4 删除 `input-controller.ts` 中 ESC 的 `cancelPendingAcceptanceTask()` 分支，空闲 ESC 回落到既有草稿保护/双击 ESC 链路；验证：`bun run check` 通过，且空闲 ESC 行为与删除前无待发提醒时一致（读回该分支确认链路完整）。

## 3. 清理测试

- [x] 3.1 删除 `packages/coding-agent/test/acceptance-advisor-continuation.test.ts` 整文件；验证：文件不存在，全仓无对该文件的引用。
- [x] 3.2 清理剩余引用：`test/helpers/tcodingagen16.ts` 的 `cancelPendingAcceptanceTask` mock 与会话句柄类型成员；`advisor-tool-call-loop-guard.test.ts` 中仅为验收顾问让路的注释/mock（保留原有守护断言）；验证：`bun test packages/coding-agent/test/advisor-tool-call-loop-guard.test.ts` 通过。

## 4. 同步文档与变更日志

- [x] 4.1 删除 `USER_FEATURES.md` 的 UF-61 双顾问条目（或改写为与新 spec 一致的单顾问描述），并修正其期号列；验证：读回该行确认无“运行两个内置顾问”表述。
- [x] 4.2 改写 `docs-zh-CN/work-modes.md` 第 11 行双顾问段落为只保留原有默认顾问的表述；验证：读回该段确认不再提验收顾问。
- [x] 4.3 更新 `packages/coding-agent/CHANGELOG.md` 的 `[Unreleased]`：删除已过时的双顾问 Changed 条目，增加删除验收顾问的条目（说明 `/vibe`、`/team` 不再运行验收顾问、不再注入无人值守授权，空闲 ESC 回归双击 ESC 链路）；不改已发布版本段；验证：读回 `[Unreleased]` 确认条目存在且格式符合该文件惯例。

## 5. 集成验证

- [x] 5.1 运行 `bun run fmt:ts` 与 `bun run check`；验证：两条命令均无错误（Rust 门禁默认不加 `OMP_FORCE_RUST_TASKS`）。
- [x] 5.2 全仓残留扫描：`grep -rn "ACCEPTANCE_ADVISOR\|builtin_acceptance\|acceptance-authorization\|advisor/acceptance.md\|setAcceptanceVibeEnabled\|cancelPendingAcceptanceTask\|deliverAcceptanceReminder\|canReviewAcceptance\|onAcceptanceUserInput" packages docs-zh-CN USER_FEATURES.md`；验证：无命中（`openspec/changes/archive/` 历史归档与本变更目录除外）。
- [x] 5.3 只跑受影响测试：`bun test packages/coding-agent/test/advisor-tool-call-loop-guard.test.ts` 及直接受影响的顾问/会话测试文件；验证：全部通过，不扩大到全量套件。
- [x] 5.4 运行 `openspec validate` 校验本变更（含 delta spec）；验证：校验通过。

## Workflow follow-up

- 实施完成后按项目流程归档本变更，归档时确认主 spec 已以“内置顾问名单”替换“内置双顾问”。
- 归档后复读 `openspec/specs/fork-runtime/spec.md`，确认无验收顾问相关 Requirement 残留。
