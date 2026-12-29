# Proposal

## Why

用户希望腾出上下文继续工作，但 `/handoff` 会同时保留交接文档和近期原文，出现过交接前显示 27k、交接后显示 32k 的情况。需要一种只带简短摘要继续、无收益就保持原状的手动选择。

## What Changes

- 新增 `/fasthandleoff [压缩重点]`，在当前会话中优先用已配置的 `@compress` 生成续办摘要，未配置时使用当前模型。主模型不变。
- 摘要目标约 2k token，硬上限 4k。只用摘要替换交接开始时的历史，保留生成期间的新增消息和完整本地记录。
- 按相同口径比较替换前后的上下文；没有变小就不提交，并告知原因。
- 仅做实现该命令必需的改动。原有 `/handoff`、自动压缩与 `--max-context` 超限恢复保持原样。

## Capabilities

### New Capabilities

### Modified Capabilities

- `personal-commands`: 增加独立的手动快速交接命令及其生效条件。

## Impact

涉及 `packages/coding-agent` 的内置命令、现有摘要和交接流程、对应的 Windows 端到端验收及包发行说明。无需新增依赖、配置项或迁移历史会话。选择精简交接后，主模型不再直接看到旧消息的全部细节。
