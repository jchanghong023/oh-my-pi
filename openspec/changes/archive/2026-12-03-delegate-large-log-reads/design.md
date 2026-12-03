# Design

## Context

TUI 与 SDK 共用 `createAgentSession()`，因此只需在会话组装处接入。

## Goals / Non-Goals

只缩短主代理收到的日志内容；不改 TUI 界面、工具参数或底层读取。

## Decisions

1. `ReadTool` 仅在主会话当前能调用内置 `task` 时判断阈值。复用原读取来源和选择器，遇到第 1001 行即可停止探测；跳过 Cursor 编辑预读和 Spotlight 内部重读。
2. 复用 `task` 的独立审批与同步路径。Scout 只能读本次授权的日志及范围；不新增调度器或模型策略。
3. 只返回成功的报告。失败静默走原读取，不以磁盘内容代替 ACP 编辑器文本；父调用取消后不回退。

## Risks / Trade-offs

- 普通 `:raw` 命中时不再返回原文；同步汇总会增加该次读取延迟。

## Migration Plan

无配置或数据迁移。
