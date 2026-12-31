# Proposal

## Why

实测编译版 `omp.exe` 的 `--pi` 主会话时，`%bun add` 无法安装 JS 依赖，且 `--pi` 的 eval 工具描述没有说明截止时间与自动后台的关系、`%environment` 仅用于 JS 单元以及 `%pip install` 的安装位置。

## What Changes

- eval JS 依赖安装优先调用 PATH 上找到的真实 `bun` 执行 `add`；没有真实 `bun` 时保留原有可执行文件重入回退。安装因可执行文件不含 Bun 命令行失败时，错误信息提示在 PATH 安装 bun 后重试。
- `--pi` 的 eval 工具描述补充：到达截止时间会终止单元并丢失内核状态，长任务需调大 `timeout` 或使用 `timeout: 0`；自动后台不延长截止时间；`%environment` 仅用于 JS 单元；`%pip install` 安装到运行内核的 Python 解释器。
- 只改 `--pi` 专用提示词，不修改普通启动的提示词与帮助内容。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `upstream-bugfixes`: 记录编译版 omp 的 `%bun add` 重入失败缺陷及本地修复。
- `fork-runtime`: 补充 `--pi` eval 工具描述与行为一致的要求。

## Impact

只涉及 eval JS 依赖安装、安装失败文案和 `--pi` 的 eval 工具描述；普通模式的提示词与帮助文本、其他工具行为与权限不变。
