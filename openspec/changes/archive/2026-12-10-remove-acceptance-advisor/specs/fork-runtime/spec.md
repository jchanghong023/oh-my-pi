# Spec Delta

## ADDED Requirements

### Requirement: 内置顾问名单

OMP MUST 保留 Advisor 的现有显式开关。Advisor 开启且未配置非空自定义 `advisors` 名单时，OMP MUST 只运行 1 个内置默认顾问，不因 `/vibe`、`/team`、`/requirements` 或 `/solution` 增加第二个内置顾问；该默认顾问不接收主代理的思考内容（`includeReasoning: false`）。非空自定义名单 MUST 原样生效。OMP MUST NOT 为此新增配置文件、字段或 TUI 控件，也不得依赖或改变 Goal 的状态、续跑或授权。

#### Scenario: Advisor 关闭

- **WHEN** Advisor 未开启或被显式关闭
- **THEN** 不运行任何顾问。

#### Scenario: 无自定义名单时只运行内置默认顾问

- **WHEN** Advisor 已开启，且没有非空自定义名单，包括只配置共享指令的情况
- **THEN** 只运行原有的第 1 个内置顾问，其行为、模型选择、工具和提示词保持不变；`/vibe`、`/team`、`/requirements`、`/solution` 均不额外注入验收顾问或其他内置顾问。

#### Scenario: 自定义名单原样生效

- **WHEN** Advisor 已开启，且现有配置解析得到非空自定义 `advisors` 名单
- **THEN** 只按上游规则使用该名单，保留各顾问的现有配置，包括 `includeReasoning` 的显式设置或上游默认值。

## REMOVED Requirements

### Requirement: 内置双顾问

**Reason**: 第 2 个内置顾问（验收顾问）连同收尾复核、10 分钟提醒间隔和无人值守授权注入一并删除干净；双顾问、验收授权及待发提醒语义不再存在。

**Migration**: 只使用原有第 1 个内置默认顾问；非空自定义 `advisors` 名单继续原样生效；`/team` 的独立验收工作者机制不受影响（验收顾问本来就不替代它）。
