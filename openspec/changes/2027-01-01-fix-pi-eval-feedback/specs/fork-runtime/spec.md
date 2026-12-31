# Spec Delta

## ADDED Requirements

### Requirement: `--pi` eval 描述说明截止时间与安装范围

`--pi` 主会话的 eval 工具描述 MUST 说明：到达截止时间的单元会被终止并丢失内核状态，长任务需调大 `timeout`，`timeout: 0` 可关闭截止时间；自动后台不延长截止时间。描述 MUST 说明 `%environment` 仅适用于 JS 单元、`%pip install` 安装到运行内核的 Python 解释器。以上文案只调整 `--pi` 专用提示词，不改变普通启动的提示词与帮助内容。

#### Scenario: 长单元到达截止时间
- **WHEN** 在 `--pi` 主会话中查看 eval 工具描述，并以小于实际耗时且非零的 `timeout` 运行单元
- **THEN** 描述提示该单元会在截止时间被终止并丢失内核状态，需调大 `timeout` 或设 `timeout: 0`；实际执行行为不变。

#### Scenario: Python 与 JS 同时可用
- **WHEN** 在同时启用 Python 和 JS 的 `--pi` 主会话中查看 eval 工具描述
- **THEN** 描述标明 `%environment` 仅用于 JS 单元、`%pip install` 安装到内核的 Python 解释器；普通启动的 eval 描述保持原样。
