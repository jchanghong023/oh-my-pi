# Tasks

## 1. 限定 `--pi` 子代理默认值

- [x] 1.1 从 `main.ts` 的 `--pi` 启动分支沿现有会话和 `task/structured-subagent.ts` 派工选项传递模式标记；在 `task/executor.ts` 仅为未声明 `tools` 的子代理补上 `read`、`bash`、`edit`、`write`。不得用通用受限标记推断 `--pi`，不得改写代理定义。沿用工具过滤、审批及显式结构化返回。以模型实际收到的工具验证：未声明时获得四项中的可用项；显式列表（含空列表）、普通模式和非 `--pi` 的受限会话保持原行为。
- [x] 1.2 通过现有基础提示组装入口复用 `prompts/system/pi.md`，让默认四工具子代理不显示 `task`/`wait` 用法；保留子代理角色和任务上下文、主会话原提示及显式覆盖优先级。沿用现有会话记录保存已生效的工具和提示，不迁移旧会话。以派工后的模型请求验证提示和工具一致；在 `packages/coding-agent/CHANGELOG.md` 的 `[Unreleased]` 记录用户可见行为。

## 2. 验证派工链路

- [x] 2.1 复用 `test/sdk-subagent-chat.test.ts` 的本地模拟模型夹具，覆盖默认子代理、显式指定工具与普通会话的对照，以及设置过滤和显式结构化返回；运行新增用例及 `test/pi-launch-prompt.test.ts`，确认主会话仍为六工具。执行 `bun run fmt:ts` 和 `bun run check`，不跑全量测试。
