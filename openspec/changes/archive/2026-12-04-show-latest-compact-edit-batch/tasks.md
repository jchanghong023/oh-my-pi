# Tasks

## 1. 紧凑差异分批

- [x] 1.1 让 `CompactFileDiff` 按调用顺序决定当前展示批次，并沿用实际文件报告的提取和去重规则。用 `compact-file-diff.test.ts` 验证：连续编辑追加；非编辑调用保留旧批；思考、失败、取消和无差异的直接编辑不替换旧批；新有效编辑替换；并行旧批结果晚到不会把旧卡片带回来。
- [x] 1.2 让实时显示和恢复共用分批规则。用同一测试文件覆盖 `bash` / `eval` 的有效与无差异报告、有序和乱序的终态后台结果、轮末仅有非编辑调用，以及恢复同轮时只合并当前批尚未持久化的结果；验证迟到结果不跨轮或跨分支归属，也不重复展示。

## 2. 终端集成

- [x] 2.1 在 `interactive-terminal-e2e.test.ts` 验证“连续改五个文件 → 非编辑工具 → 连续改三个文件”的预览和展开结果，以及新批保留展开状态但从开头显示、切换显示模式和 `/tree` 回跳后不恢复旧批；保留现有位置、行预算和翻页行为的验收。在 `packages/coding-agent/CHANGELOG.md` 的未发布区记录新的展示范围。
- [x] 2.2 运行 `bun test packages/coding-agent/test/modes/compact-file-diff.test.ts packages/coding-agent/test/interactive-terminal-e2e.test.ts` 验证收集、恢复与终端呈现一致；按仓库规则完成格式、静态检查及相关改动范围验收。
