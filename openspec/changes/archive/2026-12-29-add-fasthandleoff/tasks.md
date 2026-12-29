# Tasks

## 1. 独立命令与精简摘要

- [x] 1.1 在现有手动交接入口接入 `/fasthandleoff [压缩重点]`，不扩展自动方法列表。在 `e2e/personal-commands/fasthandleoff.test.ts` 从 Windows 真实终端验证有无重点均可执行，命令不作为普通消息发给主模型。
- [x] 1.2 复用独立摘要流程，限定新命令的选模和长度策略。扩展同一验收文件，用可控的模型响应分别验证启用和未启用 `--max-context`、已配置和未配置 `@compress` 时的实际请求去向、重点保留、摘要不调用工具和后续主模型不变。验证已配置模型失败不会改发。
- [x] 1.3 在 `packages/coding-agent/CHANGELOG.md` 的未发布章节说明命令用途，核对命令拼写、可选重点和原命令不变。

## 2. 在原会话安全替换历史

- [x] 2.1 复用交接快照与原有文本交接记录，仅替换快照中的有效历史。在同一端到端用例文件中检查下一次请求和重新打开会话后的请求：没有近期原文回流，摘要可续办，旧记录可查，短于普通保留预算的历史也能缩减。
- [x] 2.2 在提交前用主模型同口径比较总量并校验完整摘要，复用现有成功和失败提示。覆盖 4096 与 4097 token、总量减少、相等和增加、无历史、空白或未完成摘要；核对未提交时下一次请求仍使用原历史。
- [x] 2.3 沿用取消和失效检查，验证生成中新增消息和工具结果有序、配对且仅出现一次，取消、切换会话、清空历史或另一压缩先完成后，迟到摘要均不写回。

## 3. 集成回归

- [x] 3.1 运行 `bun run e2e personal-commands/fasthandleoff`，核对终端操作、显示用量与实际后续请求；仅使用隔离配置和可控外部模型响应，不接触日常账号。
- [x] 3.2 运行 `bun test packages/coding-agent/test/agent-session-handoff.test.ts packages/coding-agent/test/modes/controllers/handoff-command.test.ts`，并按受影响用例运行 `bun run e2e bounded-context-recovery/automatic-compaction` 及压缩角色相关验收，确认普通交接、本地导出、自动压缩及原有选模条件不变。
