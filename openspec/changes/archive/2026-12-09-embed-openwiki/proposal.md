# Proposal

## Why

OMP 已移除旧版内置 Wiki；指定版本的 OpenWiki 虽提供官方 OMP 集成，但该集成需要另装 OpenWiki 和 Node.js。将仓库 Wiki 和本地查看器随 OMP 交付，同时不让未使用该功能的会话背负额外提示词或工具。

## What Changes

- 新增且仅新增一个内置技能 `/skill:openwiki`。保留指定上游版本的仓库 Wiki 技能功能，包括生成、更新、续跑、页面证据校验和已连接工作区检索；用户手动调用后才加载正文，不自动触发，不增加任何模型工具。
- 新增且仅新增一个 OpenWiki 命令 `omp openwiki visualize`。保留上游查看器的关系图和 Markdown 阅读、实时刷新、自定义路径与端口、禁止自动打开浏览器及静态导出；不启动模型会话。
- 固定上游源码 `langchain-ai/openwiki@2fa8776fdb2e96a8d0b7f7b2fb3f38306ee5af39`，所需代码、许可证、运行依赖和浏览器资源全部随同一个 OMP 发行包交付，不另发 OpenWiki 包或资源包；用户无需另装 OpenWiki、Node.js 或其他包。查看和导出均不依赖公网 CDN。
- 不恢复旧版 OpenWiki 的生成类 CLI，不引入上游独立 CLI 的个人知识连接器、后台生成和定时工作流；不自动修改项目指令文件。

## Capabilities

### New Capabilities

- `openwiki`: 手动调用的仓库 Wiki 技能、可接续的生成与更新，以及独立的本地只读查看器。

### Modified Capabilities

## Impact

- 涉及 `packages/coding-agent` 的内置技能、CLI 分派、OpenWiki 核心与资源打包；不新增模型工具、外部 MCP 配置或运行时安装步骤。
- 生成和更新沿用当前 OMP 会话的模型与凭据；已有 Wiki 查询和查看器不需要额外模型请求。正常生成只写仓库 `openwiki/`。
- 不改变现有内置工作流、独立版安装或公司内网模式的规定。
