# Tasks

## 1. 默认 locale

- [x] 1.1 按 `design.md` 仅在 `packages/coding-agent/src/exec/non-interactive-env.ts` 接入 `isCompanyOffline()` 并修改现有 locale 分支；在 `packages/coding-agent/CHANGELOG.md` 的 `Unreleased` 记录用户可见变更。更新 `non-interactive-env.test.ts` 的定向用例，独立控制内网判定，不依赖运行测试的宿主模式；验证内网 Linux 的两个默认变量、显式 `LC_*` 覆盖、继承路径不注入，以及普通 Linux、macOS 和 Windows 的既有默认值。运行 `bun test packages/coding-agent/test/non-interactive-env.test.ts`。

## 2. 执行路径验收

- [x] 2.1 运行 `bun test packages/coding-agent/test/bash-executor.test.ts packages/coding-agent/test/tools/bash-interactive.test.ts`。在装有 `en_US.UTF-8` 和 csh/tcsh 的目标 Linux 环境用实际入口执行短探针：`OMP_OFFLINE=1` 下由 Agent Bash 启动 csh 并检查子进程的 `LANG`、`LC_ALL`；再确认显式 locale 仍优先、手输 `!` 仍继承终端、单独使用 `--offline` 仍得到 `C.UTF-8`。如使用仓库规定的 CentOS 7 WSL 验收环境，只通过 Git 更新源码。报告未能实际覆盖的环境或场景。
