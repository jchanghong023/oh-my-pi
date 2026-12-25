# Proposal

## Why

网站业务数据常在页面加载或交互后才通过网络返回。分析时应优先复用已有的网络数据，避免重复访问网站。

## What Changes

- 内置仅手动调用的 `/skill:jch-web-api`。用简短原则指导 AI 从真实网络数据回答问题，不规定页面类型、格式或探索顺序。
- 优先复用已有响应；需要时通过交互触发请求，或在授权范围内直接调用已确认的只读接口。页面结构和截图只辅助操作，不充当业务数据来源。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `bundled-workflows`: 增加手动使用的 `jch-web-api` 技能。

## Impact

限于 coding-agent 的内置技能注册、对应说明和定向验收。复用现有浏览器、计算机操作及 Eval；不新增工具、依赖、配置、后台进程、接口重放引擎或网站适配器。
