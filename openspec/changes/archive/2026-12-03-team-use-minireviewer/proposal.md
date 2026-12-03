# Proposal

## Why

`/team` 当前把有风险的代码改动交给 `reviewer`。本次改用已有的 `minireviewer`，让审查聚焦于指定范围内可采取行动的问题。

## What Changes

- 将 `/team` 的审查代理从 `reviewer` 替换为 `minireviewer`；派工提示同步使用新类型。
- 保持按风险派审、必要时复审、独立测试验收的规则不变。

## Capabilities

### New Capabilities

### Modified Capabilities

- `specialist-team-mode`：更新 `/team` 的内置代理名单和代码审查派工类型。

## Impact

仅影响 `/team` 的代理名单和派工提示；不修改审查代理本身、其他模式或测试验收流程。
