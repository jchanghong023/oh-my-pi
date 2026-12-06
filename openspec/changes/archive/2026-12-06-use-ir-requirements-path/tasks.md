# Tasks

## 1. 路径与保存流程

- [x] 1.1 将 `plan-mode-guard.ts` 的需求写入根改为 `docs/areq/`，保留项目根解析；检查实际路径，拒绝 `docs/` 或 `areq/` 被链接重定向（包括 `areq/` 尚未创建）。在现有 TypeScript `write` / Magic Edit 路径门禁及 Rust 原生 `edit` 的整批写前校验中，按路径组件匹配一级编号目录和 `requirements.md`，保留原生权限、预览及其他模式行为。不新增配置、通用匹配器或编号校验。
- [x] 1.2 仅修改 `src/work-modes/requirements.md` 的目标路径与保存措辞：缺少 IR 编号时向用户确认；展示完整稿件和实际路径并获准后保存。保留原有访谈、派工和授权流程，不迁移旧稿。同步 `docs-zh-CN/work-modes.md` 的两条保存说明及 coding-agent 的 `[Unreleased]` 更新记录，不修改上游 `docs/`。核对提示词、说明、规格使用同一路径。

## 2. 定向验证

- [x] 2.1 调整现有 `requirements-writer.test.ts` 和原生编辑恢复测试中 fork 自有需求路径的夹具。覆盖首次保存、合法编辑、旧路径、文件名和目录深度错误、`docs/` 跳转且 `areq/` 缺失，以及同一补丁混合合法与不匹配路径时零写入；检查已有目录外限制、路径恢复和退出后的行为仍有效。运行 `bun test packages/coding-agent/test/vibe/requirements-writer.test.ts`（使用包含本次 Rust 改动的原生绑定），并用 `bun run test:rs -E 'test(requirements_mode_checks_staged_recovery_targets)'` 验证实际恢复目标；按仓库规则执行 `bun run fmt` 和 `bun run check`，不运行全量测试。
