# Spec Delta

## MODIFIED Requirements

### Requirement: 轮次用时和内置界面语言

终端 MUST 默认隐藏对话中的轮次用时，且允许通过 `display.showTurnTime` 显式开启。内置界面 MUST 使用英文，欢迎区保留中文使用提示、新功能标题和字体提醒；`/task-goal` 在状态区使用 `session-task-goal` 规定的中文阶段文案。

#### Scenario: 使用默认界面
- **WHEN** 用户启动默认配置的终端并完成一轮对话
- **THEN** 内置界面和欢迎区按上述语言显示，对话中不显示该轮用时。

#### Scenario: 显式开启轮次用时
- **WHEN** 用户将 `display.showTurnTime` 设为 `true` 并完成一轮对话
- **THEN** 对话中显示该轮用时。

#### Scenario: 使用会话目标监督
- **WHEN** 用户在终端设置 `/task-goal` 目标并进入执行、验收、复核、待复核、暂停或完成阶段
- **THEN** 状态区按 `session-task-goal` 显示对应的单行简短中文状态；空间不足时裁剪，不换行或挤掉既有更高优先级状态。其他内置界面语言、终端状态区布局和行数规则不变。
