# Tasks

## 1. 内置代理和预算

- [x] 1.1 从 `scout.md` 复制并注册内置 `scan`，保持模型、只读工具、读取选项与输出定义不变，只调整名称和停止搜索的提示；在 `packages/coding-agent/CHANGELOG.md` 的 `[Unreleased]` 记录使用方式。用现有 Task 测试确认无同名配置时可以派发 `scan`，且没有替换 `scout`。
- [x] 1.2 给 `scan` 增加默认软预算 4，保留现有解析优先级；扩展 `packages/coding-agent/test/task/executor-soft-budget.test.ts`，验证第 4 次提醒、第 6 次停止探索，显式覆盖和 `0` 仍生效，未启用终态限制的代理继续沿用现有预算行为。

## 2. 只报告的终态轮

- [x] 2.1 从 `scan` 的既有预算停止路径接入一次收尾轮；该轮不向模型提供工具定义，并在本地跳过流式准备、推测执行与工具派发。用 `packages/agent/test/agent-loop.test.ts` 的流式测试覆盖回复夹带工具调用：报告保留，没有工具执行或下一次请求；同一工具在常规轮仍可执行。
- [x] 2.2 从该轮提取报告，仍走普通 `task` 结果；默认返回文本，启用结构化时直接校验 JSON。用 `executor-soft-budget.test.ts` 的预算测试夹具覆盖文本、合法 JSON、无效 JSON、提前完成与已取消的路径，确认没有 `yield` 依赖、无额外修复请求，且失败未被标为有效结果；复用 `packages/coding-agent/test/task/executor-yield-loop.test.ts` 检查现有硬终止和结构化收尾路径未受影响。

## 3. 需求模式使用 Scan

- [x] 3.1 将 `/requirements` 的新派工从 `vibe_spawn(cli: "scout")` 切换到内置 `scan`，同步派工名单、模式提示、进入／恢复提示及工作者持久化解析；保留原来的两代理并发规则、已授权只读 MCP、写入边界和旧 `scout` 历史。验证 `/requirements` 接受 `scan`、拒绝新派 `scout`，首轮及续轮沿用 `scan` 的预算并经现有 Vibe 通道交回报告，`scan` 不获得写工具或未标只读的 MCP，其他工作模式的派工不变；更新 `test/vibe/spawn-model-role.test.ts`、`test/interactive-mode-vibe-toggle.test.ts` 和直接受影响的 Vibe／`/tan` 调用方断言。

## 4. 集成检查

- [x] 4.1 修改完成后运行 `bun run fmt:ts` 和 `bun run check`，再按实际变更运行上述用例及直接受影响的调用方测试，不跑全量套件；确认默认 `scan` 从现有 `task` 返回报告，启用结构化后仍走原结果字段。
