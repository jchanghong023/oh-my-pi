# Design

## Context

`/team` 通过工作模式名单约束 `vibe_spawn`，由 Vibe 运行时解析内置代理并持久化工作者类型。动机见 `proposal.md`。

## Goals / Non-Goals

**Goals:** 新派审使用 `minireviewer`，首次审查和后续复审仍向主代理返回结构化结论。

**Non-Goals:** 不修改通用 `/vibe` 或 `/requirements` 可派工的类型，不迁移历史会话。

## Decisions

- 将 `minireviewer` 作为独立工作者类型贯通模式名单、运行时解析和持久化校验。保留历史 `reviewer` 类型的读取和恢复，不在 `/team` 中继续开放新派工。直接把 `reviewer` 映射到新代理会混淆新派工与已有会话。
- 两类审查工作者复用同一路径输出结构化结论；不修改代理模板或派审、验收流程。

## Risks / Trade-offs

- 新派工可用但重启后无法恢复，或续审丢失结构化结果：覆盖新旧记录恢复和首次、后续审查结论。
