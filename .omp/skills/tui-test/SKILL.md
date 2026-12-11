---
name: tui-test
description: "Use tui-test only for real PTY/ConPTY acceptance of OMP that in-process InteractiveMode tests cannot cover. Prefer the fork's in-process tests first."
---

# tui-test（fork 包装）

本文件只说明在本仓库何时用 tui-test；tui-test 的通用 API 不在此复述。

## 何时用

- 仅当需要验证真实 PTY/ConPTY 行为（尺寸、粘贴、鼠标等），且现有测试覆盖不到时，用 `bun run dev` 启动后做本机验收；不得为此编译完整二进制。
- `tui-test` 是可选的本机验收工具，不是强制测试入口。

## 何时优先进程内测试

- TUI 显示和交互验证优先复用现有进程内真实 `InteractiveMode` 测试（`test/helpers/mode-terminal.ts`、`test/interactive-terminal-e2e.test.ts`），用 `bun test` 运行；Windows 同样适用（规则见根 `AGENTS.md`「测试与检查命令」）。

## 如何启动被测进程

```sh
tui-test --session <name> run --cwd <repo> --cols 120 --rows 36 -- bun run dev
```

由 tui-test 自行启动被测进程；会话结束时关闭。

## 去哪查 API

- 命令与选项：运行 `tui-test agent-context` 获取确切名称。
- 上游技能全文参考：`tui-test` 自带文档/帮助（`tui-test --help` 及语言绑定文档）。
