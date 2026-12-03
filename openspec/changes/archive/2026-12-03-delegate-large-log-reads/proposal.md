# Proposal

## Why

长日志原文挤占主代理上下文。由 Scout 总结，主代理只拿结论与证据行号。

## What Changes

- 仅当主代理启用内置 `task`，`read` 才会委托超过 1000 行的本地 `.log`。摘要遵守所选范围；委托失败时静默回退。
- **BREAKING**：普通 `:raw` 命中时也返回摘要。Cursor 编辑取原文不变。

## Capabilities

### New Capabilities

### Modified Capabilities

- `fork-runtime`：新增主代理长日志读取的委托、范围和回退约定。

## Impact

TUI 界面、工具参数和配置不变；子代理和普通 `task` 调用不受影响。
