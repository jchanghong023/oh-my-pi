# openwiki Specification

## Purpose

让用户只安装 OMP 就能创建和维护当前项目的仓库知识库，也能在本机查询、浏览或导出已有 Wiki，无需重新生成内容。

## Requirements

### Requirement: 通过 JavaScript Eval 使用内置 OpenWiki

OMP MUST 允许已启用 JavaScript Eval 的会话直接调用结构化的 `openwiki({...})`。此调用仅作用于会话工作目录所在的 Git 工作树。OMP MUST NOT 为 OpenWiki 新增模型工具。`/skill:openwiki` 提供可手动加载的操作说明。

#### Scenario: 直接执行 OpenWiki 调用
- **WHEN** 已启用 JavaScript Eval 的会话提交合法的 `openwiki({...})`
- **THEN** 在当前项目执行调用，沿用现有操作审批和只读计划模式，不要求先提交 `/skill:openwiki`。

### Requirement: 仓库 Wiki 的可接续维护

OMP MUST 支持当前 Git 工作树 Wiki 的初始化、增量更新、指定文档语言和中断接续。生成沿用当前 OMP 会话的模型和凭据。OMP MUST 遵守 `.openwikiignore`，只修改 `openwiki/` 中与操作有关的文件，不修改源码、项目代理指令或定时工作流。

#### Scenario: 首次生成
- **WHEN** 用户手动要求从当前仓库的源码和测试生成 Wiki
- **THEN** OMP 按页生成可导航的 Wiki，根据源码依据保存和校验每页的事实声明与进度；只有所有必需页面及索引、来源记录等收尾状态写入成功后才报告成功。

#### Scenario: 中断后再次调用
- **WHEN** 生成中断后，用户在同一仓库手动要求继续，且来源仍符合已保存计划
- **THEN** 已完成的页面不重新生成，OMP 从未完成部分继续；如果来源变化使计划失效，先重新规划，不沿用失效计划。

#### Scenario: 增量更新和无变化
- **WHEN** 用户手动要求更新已有 Wiki
- **THEN** OMP 检查来源变更及已有事实声明的证据，只处理需更新内容；保留仍有效的声明，并对需要复核的声明进行确认、修订或撤销。没有需处理的变化时报告无需更新。

### Requirement: 查询已有 Wiki 不触发生成

OMP MUST 支持当前项目 Wiki 的本地排序搜索、按页和锚点读取及查看记录的来源。检索本身 MUST NOT 启动生成、写文件或调用独立模型服务。

#### Scenario: 查询已有页面或未命中
- **WHEN** 用户手动请求查询当前仓库的 Wiki
- **THEN** OMP 返回命中的页面或章节出处，未命中时明确说明；没有 Wiki 时不创建文件，不自动转入生成。

#### Scenario: 当前项目加入了关联 Wiki 工作区
- **WHEN** 当前项目加入了关联 Wiki 工作区
- **THEN** Eval 搜索和读取仍只作用于当前项目，不读取全局工作区配置，并拒绝显式的跨仓库或工作区选择。

### Requirement: 与上游等效的独立查看命令

OpenWiki 的唯一新增 CLI 子命令 MUST 为 `omp openwiki visualize [path] [--port <port>] [--no-open] [--export <dir>]`。浏览模式 MUST 只读，导出模式 MUST 只写指定输出目录。两种模式均 MUST 提供上游的交互式关系图、Markdown 阅读和图表渲染，不启动模型会话，不需要模型凭据或公网资源。

#### Scenario: 在本机查看并实时刷新
- **WHEN** 用户直接运行 `omp openwiki visualize`，或指定 Wiki 目录和端口运行
- **THEN** 命令从 `./openwiki` 或指定目录加载 Wiki，只在本机回环地址监听，默认端口为 `4321`，占用时按上游规则尝试后续端口并输出实际地址；默认打开浏览器，指定 `--no-open` 时不打开。支持文件监听的环境中编辑 Wiki 后刷新页面内容和关系图。

#### Scenario: 导出可独立部署的查看器
- **WHEN** 用户传入 `--export <dir>`
- **THEN** 命令只向指定目录写出静态页面、图谱数据及全部浏览器资源，不启动服务或打开浏览器；输出目录可由普通静态站点托管，功能不依赖 OMP 或公网 CDN。

#### Scenario: 非法参数或缺少 Wiki
- **WHEN** 用户未请求帮助，并对 `--export` 同时指定 `--port` 或 `--no-open`，指定无效端口、未知参数或不存在的 Wiki 目录，或运行其他 `omp openwiki` 子命令
- **THEN** 命令以非零状态说明原因，不创建 Wiki、不启动浏览、导出或生成。

#### Scenario: 请求查看器帮助
- **WHEN** 用户传入 `--help` 或 `-h`
- **THEN** 由 OMP 通用 CLI 展示 OpenWiki 命令帮助。

### Requirement: 自包含交付

OMP MUST 通过同一个 OMP 发行包交付 OpenWiki 代码、运行依赖、许可证及查看器资源，不另发 OpenWiki 安装包、插件或资源包。不得在启动或首次调用时下载或安装依赖。独立版 MUST NOT 要求另装 OpenWiki、Node.js、包管理器或独立运行时；普通本地 Git 工作树的基本维护不以外部 Git 程序为前提。

#### Scenario: 干净环境使用发行产物
- **WHEN** 用户运行没有预装 OpenWiki、Node.js、包管理器或 Git 命令的 OMP 独立版，目标是普通本地 Git 工作树
- **THEN** 手动技能可使用 OMP 已配置的模型生成 Wiki，也可查询已有 Wiki；无公网网络时仍能完成本机查看和静态导出，两种查看页面均能加载全部本地资源。
