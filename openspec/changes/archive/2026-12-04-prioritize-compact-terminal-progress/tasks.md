# Tasks

## 1. 普通终端紧凑布局

- [x] 1.1 将普通终端的差异放入待办前的独立槽位，保留 `compact` 活动区、其他显示模式和 Tern 的布局。在 `interactive-terminal-e2e.test.ts` 通过可见内容验证对话、差异、待办、活动状态和输入框的顺序，并核对切换显示模式不会重复展示差异；在 `packages/coding-agent/CHANGELOG.md` 的未发布区记录用户可见变化。
- [x] 1.2 复用终端槽位绘制结果为差异计算剩余行，预览和展开共用预算；无剩余行时让出空间且不抢翻页键。扩展同一终端测试：在多文件差异、满载活动区和多行草稿同屏时，验证固定窗口下待办增长和换行会压缩差异；缩矮窗口后验证待办摘要、活动状态及草稿仍可见，差异可缩至零行，空间恢复后无需重做编辑即可再次查看并滚动。

## 2. 集成验收

- [x] 2.1 运行 `bun test packages/coding-agent/test/interactive-terminal-e2e.test.ts packages/coding-agent/test/interactive-mode-activity-line.test.ts`，验证实际终端画面的顺序与空间分配，以及现有 `Ctrl+O`、翻页、输入框方向键、`/tree` 回跳和 Tern 活动行行为；按仓库规则完成格式、静态检查和 fork 改动范围验收。
