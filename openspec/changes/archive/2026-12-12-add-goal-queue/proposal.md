# Proposal

## Why

长任务常跨越多轮回复，`/task-goal` 还可能在主代理停止输出后继续验收。现有 `/queue` 等的是消息可投递，不是目标完成；用户要么守着终端逐个启动目标，要么提前把后续任务交给主代理。

## What Changes

- 按原命令启动首个目标，运行中用 `/goal-queue <目标>` 逐条追加。队列继承当前的 `/goal`、`/goal-autopilot` 或 `/task-goal`，不混排、不切换模式。未轮到的目标不交给主代理或监督。
- 按提交顺序接力。当前模式确认完成、收尾结束且主代理完全空闲后，只启动队首一条。`/task-goal` 必须通过首次验收及全部配置的复核。
- 用 `/goal-queue` 查看等待顺序，`/goal-queue clear` 只清空等待项。暂停或预算耗尽保留队列；手动丢弃、清除或替换当前目标时清空队列。
- 启动失败时提示原因并保留队首及后续目标，停止自动接力；`/goal-queue retry` 只重试失败的队首。
- 队列只存于当前运行会话内存，不跨会话、历史分支或重启恢复。不改变普通消息队列和三种模式各自的执行规则。

## Capabilities

### New Capabilities

- `goal-queue`：终端单模式目标排队、完成后接力、队列失效与失败重试。

### Modified Capabilities

## Impact

影响 `packages/coding-agent` 的终端命令、输入分发、目标收尾和会话空闲通知。沿用 `spec-driven-orchestration` 的无人值守续跑规则和 `session-task-goal` 的监督规则；不新增模型请求来判定完成，不引入外部依赖、存储格式或远程接口。
