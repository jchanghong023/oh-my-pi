# Proposal

## Why

fork 在上游单顾问之外增加了第 2 个内置顾问（验收顾问，`builtin_acceptance`）：Advisor 开启且无非空自定义名单时，`/vibe` 和 `/team` 会多运行一位验收顾问，在主代理收尾时复核验收证据、每 10 分钟最多提醒一次继续未完成的工作，并向主代理注入“当前任务无人值守推进”的授权。现在明确删除干净：不再需要这一套双顾问、收尾复核和授权注入逻辑，`/vibe` 与 `/team` 只保留上游原有的第 1 个默认顾问。

## What Changes

- **BREAKING** 删除第 2 个内置顾问（验收顾问）：移除 `Acceptance` 内置顾问的注册、提示词（`prompts/advisor/acceptance.md`）和 `builtin_acceptance` 专用运行路径。Advisor 开启且无非空自定义名单时，只运行原有第 1 个默认顾问，不再按 `/vibe`、`/team` 额外注入验收顾问。
- 删除验收顾问的专属行为：主代理收尾复核、同一任务 10 分钟提醒间隔、待发提醒定时器，以及 `<acceptance-authorization>` 无人值守授权注入；同时删除会话层仅为验收顾问服务的接线（模式开关、用户输入、运行结束、后台任务收尾、ESC 取消待发提醒等回调）。
- 保持不变：上游默认顾问的行为、模型选择（`advisor` 角色）、工具和提示词不变；非空自定义 `advisors` 名单原样生效；Advisor 显式开关不变；`/requirements`、`/solution` 不受影响（它们本来就不启用验收顾问）；`/team` 的独立验收工作者机制不变（验收顾问本来就不替代它）。
- 删除专用测试 `acceptance-advisor-continuation.test.ts`，并清理其他测试中对验收顾问的引用和 mock。
- 同步权威文档：删除 `openspec/specs/fork-runtime/spec.md` 的“内置双顾问”要求（见 specs delta）、`USER_FEATURES.md` 的 UF-61、`docs-zh-CN/work-modes.md` 的双顾问段落，并在 coding-agent 的 `CHANGELOG.md` `[Unreleased]` 增加删除条目、移除已过时的双顾问描述。

## Capabilities

### New Capabilities

（无）

### Modified Capabilities

- `fork-runtime`：删除“内置双顾问”Requirement 及其全部 Scenario（双顾问运行、验收授权、收尾复核、10 分钟提醒间隔、任务结束取消提醒、无问题时沉默、自定义名单原样生效）；改为只保留上游单顾问规则。

## Impact

- `packages/coding-agent/src/session/session-advisors.ts`：删除 `ACCEPTANCE_ADVISOR`、`BUILTIN_ADVISORS` 中的第二位、验收复核/提醒/授权的全部状态与方法，以及默认顾问与验收顾问共用的分支逻辑（`acceptance` 布尔、`acceptanceOnly` 构建参数等）。
- `packages/coding-agent/src/session/agent-session.ts`、`packages/coding-agent/src/modes/controllers/input-controller.ts`：删除仅为验收顾问存在的调用点；注意区分与上游顾问自动续跑共享的基础设施（不得误删）。
- `packages/coding-agent/src/prompts/advisor/acceptance.md`：整文件删除。
- 测试：删除 `packages/coding-agent/test/acceptance-advisor-continuation.test.ts`；清理 `advisor-tool-call-loop-guard.test.ts`、`test/helpers/tcodingagen16.ts` 等处的验收顾问 mock/注释。
- 文档：`openspec/specs/fork-runtime/spec.md`（归档时经 delta 生效）、`USER_FEATURES.md` UF-61、`docs-zh-CN/work-modes.md`、`packages/coding-agent/CHANGELOG.md`；历史归档变更文档（`openspec/changes/archive/2026-12-02-*`）不改。
- 不新增配置字段、TUI 控件或依赖；不改动上游 `docs/`，不改 Goal 状态、续跑或授权逻辑（验收顾问的授权注入随之删除）。

交付验收见[任务清单](tasks.md)。
