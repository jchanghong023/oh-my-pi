# Spec Delta

## ADDED Requirements

### Requirement: 密钥保护默认关闭

未显式配置 `secrets.enabled` 时，OMP MUST 使用现有的 `off` 模式，而不是 `auto`。显式配置 MUST 优先；`auto`、`on` 和 `off` 的含义及配置优先级保持不变。OMP MUST NOT 改写已保存的配置。

#### Scenario: 未配置时按普通文本粘贴
- **WHEN** 用户未显式配置 `secrets.enabled`，并在输入框粘贴一段原本会命中密钥检测的短文本
- **THEN** 文本按普通粘贴进入草稿，不弹出密钥命名提示，也不替换为锁形占位符。

#### Scenario: 显式选择时保留原有保护
- **WHEN** 用户显式配置 `secrets.enabled` 为 `auto` 或 `on`，并粘贴同样的文本
- **THEN** 仍按现有流程检测并保护命中的密钥；`on` 的额外扫描行为不变。
