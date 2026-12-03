# Proposal

## Why

Linux 上的 Agent Bash 当前默认向子进程传递 `C.UTF-8`，不适合用户所述内网 csh 脚本场景。按用户提供的验证结果，目标环境中的脚本可在 `en_US.UTF-8` 下运行；将该默认值限定在 Linux 公司内网模式，避免改变其他环境。

## What Changes

- Linux 公司内网模式下，Agent Bash 在命令未显式指定 locale 时，将子进程的 `LANG` 和 `LC_ALL` 默认设为 `en_US.UTF-8`。
- 保留显式 locale 的优先级、手输 `!` 命令的终端 locale 继承行为，以及其他模式和平台的现有默认值。单独使用 `--offline` 不触发变更。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `fork-runtime`：增加 Linux 公司内网模式下 Agent Bash 的默认 locale 及其适用边界。

## Impact

运行代码仅改动 `packages/coding-agent/src/exec/non-interactive-env.ts`；沿用已有公司内网模式开关，无新增配置、依赖或接口。目标 Linux 主机须已提供 `en_US.UTF-8`；OMP 不安装系统 locale。
