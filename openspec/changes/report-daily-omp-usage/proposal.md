# Proposal

## Why

模型共享用量不能反映直接使用 OMP 的人员和使用天数。公司内网需要按工号累计实际使用日期，同时避免影响启动和消息处理。

## What Changes

- 用户实际发出消息后异步上报，每天一次；启动、后台活动和统计失败均不干扰使用。
- 只向既有 CodeAgent 中心发送工号、软件名称、软件版本。告知用途、字段和可见范围，不采集对话。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `fork-runtime`：增加公司内网运行期间的使用上报及故障隔离要求。

## Impact

仅涉及 OMP 用户消息入口与内网请求。秒启工具箱变更 `add-software-usage-on-codeagent-port` 负责接收、去重和展示；不改模型路由、凭据或共享限额。
