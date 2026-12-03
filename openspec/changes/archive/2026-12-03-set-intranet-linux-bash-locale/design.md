# Design

## Context

`bash-executor.ts` 将命令环境覆盖交给 `buildNonInteractiveEnv`，并通过 `useUserShell` 为手输 `!` 路径传入 `inheritLocale: true`。Agent 的交互式 Bash PTY 则用同一构建器生成默认环境变量列表，移除仍等于默认值的变量后再启动 PTY；变更默认值也会改变这一比较基准。动机见 `proposal.md`。

## Goals / Non-Goals

**Goals:** 在共享环境构建器的现有 locale 分支中加入内网默认值，不改调用者；保留 `!` 的继承路径与 Agent 交互式 Bash PTY 移除默认注入值的行为。

**Non-Goals:** 不修改 shell 启动文件、`!` 路径、PTY 环境清理逻辑或 Windows Python 编码设置；不自动探测、安装或回退系统 locale。

## Decisions

- 在 `non-interactive-env.ts` 从 `@oh-my-pi/pi-utils` 导入 `isCompanyOffline`，仅在现有 `pinLocale && !hasLocaleEnvValue(overrides, platform)` 分支内判断 `platform === "linux" && isCompanyOffline()`，命中时直接设 `LANG` 和 `LC_ALL` 为 `en_US.UTF-8`；否则保留原 macOS／通用分支。共享判定读取 OMP 进程的 `OMP_OFFLINE`，而不是命令覆盖或 `--offline`。
- 不在 Bash 执行器或 csh 命令入口单独注入 locale：前者会分离环境生成与 PTY 清理的比较基准，后者无法涵盖经其他命令间接启动的 csh。继续让原守卫处理显式覆盖与终端继承。

## Risks / Trade-offs

- 目标主机未提供 `en_US.UTF-8` 时，设置变量不等同于安装 locale → 在目标 Linux 环境确认 locale 可用并验证脚本；不为此扩大实现范围。
- `en_US.UTF-8` 的排序和格式不必与 `C.UTF-8` 相同 → 只在 Linux 公司内网模式改变默认值，需要原行为的命令仍可显式指定 locale。
