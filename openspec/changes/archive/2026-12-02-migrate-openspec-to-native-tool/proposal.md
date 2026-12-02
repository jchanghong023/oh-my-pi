# Proposal

## Why

内置 OpenSpec 工作流目前通过 Bash 调用 `omp openspec`，再由该命令启动子进程。将这些操作迁到 OMP 的内置工具后，禁用 Bash 也能使用 OpenSpec 工作流。

## What Changes

- 新增默认可用的顶层 `openspec` 工具，权限与内置 `read` 相同；所有动作直接调用，不设置审批或确认步骤。
- 支持初始化、查询、新建变更、查看状态、获取工件指引、验证和归档。以结构化参数和结果直接调用随包核心函数，不接受任意命令，不经过 CLI、Bash 或子进程。工件正文仍由原生 `write` / `edit` 写入。
- 所有内置 OpenSpec 技能及相关引用改为直接使用 `openspec` 工具。
- **BREAKING**：删除 `omp openspec` 子命令及其调用方，不留兼容入口或 CLI 回退。不迁移 Shell 补全等终端专用功能。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `bundled-workflows`：将内置 OpenSpec 的操作入口从子命令迁至内置工具，规定权限、执行方式和禁用 Bash 时的工作流行为。

## Impact

影响内置工具注册、随包 OpenSpec 核心与资源打包、内置技能和面向用户的入口说明。依旧无需单独安装 OpenSpec 或 Node.js；其他内置工作流不变。
