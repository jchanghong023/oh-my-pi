# Tasks

## 1. 调整默认值并验证

- [x] 1.1 将 `packages/coding-agent/src/secrets/settings.ts` 中 `cfgSecretsEnabled` 的默认值从 `auto` 改为 `off`，不新增开关、不改写配置，也不修改检测规则或各模式的实现；将 `packages/coding-agent/test/acp-session-effects.test.ts` 中未配置会话的预期改为 `off`，并运行该文件，确认显式启用的会话仍独立执行凭据扫描。
- [x] 1.2 在 `packages/coding-agent/test/input-controller-smart-paste.test.ts` 用同一份合成凭据验证：未配置时原文进入草稿且不弹出命名提示；显式 `auto` 或 `on` 时仍生成临时密钥占位符。运行该文件，并运行 `packages/coding-agent/test/secrets-e2e.test.ts`，确认 `on` 的额外扫描以及旧布尔配置兼容行为不变。测试不使用真实凭据。
- [x] 1.3 在 `packages/coding-agent/CHANGELOG.md` 的 `[Unreleased]` 下记录默认关闭及显式恢复方式：设为 `auto` 可恢复此前的粘贴和 `@s:` 保护。明确关闭时粘贴的真实凭据可能以明文进入草稿并随消息发送。
