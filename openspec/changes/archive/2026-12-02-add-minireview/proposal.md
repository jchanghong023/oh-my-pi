# Proposal

## Why

用户需要一种比 `/review` 更聚焦的审查：只看值得修且较可能触发的真实缺陷，以及有证据、能实际删减的复杂度。不必为了这些发现改变常规审查的变更范围或工作流程。

## What Changes

- 新增 `/minireview`，复用 `/review` 的交互菜单、目标选择、参数、diff 过滤、并行分工和输出格式，改用独立的 `minireviewer` 子代理。
- 只报告变更新引入、值得修、且在受支持场景中触发概率为中等或更高的已证实缺陷。
- 报告有具体删减方案的过度设计、过度修改、过度测试和过度防御；更小的方案仍须满足功能、兼容性和必要验证要求。
- 不改变 `/review`、`reviewer`、`/annotate` 或现有的审查行为。

## Capabilities

### New Capabilities

### Modified Capabilities

- `personal-commands`: 增加 `/minireview` 的调用行为和两类发现的报告门槛。

## Impact

审查准则仅写入提示词。为使独立命令显示完全相同的菜单，只增加必要的命令注册和子代理路由，不复制或改写审查流程。不新增外部依赖，不改变现有命令的调用接口。
