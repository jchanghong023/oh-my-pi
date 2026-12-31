# Tasks

## 1. 修复 `%bun add` 在编译版 omp 的失败

- [x] 1.1 `packages/coding-agent/src/eval/js/package-installer.ts` 优先使用 PATH 上的真实 `bun`，无 `bun` 时保留 `BUN_BE_BUN` 重入回退；缺少 Bun 命令行的失败提示安装 bun 后重试。
- [x] 1.2 在 `packages/coding-agent/test/eval/js-package-environment.test.ts` 覆盖有 PATH bun、无 PATH bun 回退和缺少 Bun 命令行失败提示。

## 2. 调整 `--pi` eval 描述

- [x] 2.1 只修改 `packages/coding-agent/src/fork/prompts/pi/tools/eval-main.md`：补充截止时间/自动后台说明、`%environment` 仅 JS、`%pip install` 安装位置。
- [x] 2.2 在 `packages/coding-agent/test/tools/eval-description.test.ts` 的 PI 用例断言上述说明，普通启动断言不受影响。

## 3. 验证与记录

- [x] 3.1 运行相关测试与 `bun run fmt:ts`、`bun run check`；确认普通启动的 eval 描述未变化。
- [x] 3.2 在 `packages/coding-agent/CHANGELOG.md` 的 `[Unreleased]` 记录用户可见变化。
