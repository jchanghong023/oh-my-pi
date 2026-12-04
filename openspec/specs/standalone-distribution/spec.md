# standalone-distribution Specification

## Purpose

让 Linux glibc x64 和 Windows x64 用户无需预装 Bun 即可从 CNB 安装和更新独立版，保留可用的安装产物，并能查明安装阶段及失败原因。

## Requirements

### Requirement: CNB 独立安装及校验

OMP MUST 提供从公开 CNB 来源安装 Linux glibc x64 或 Windows x64 独立版的入口。默认来源为 `jchanghong/bin` 的 `omp` 发布，允许指定其他公开来源，无需预装 Bun。

#### Scenario: 校验产物和跳过未更新的附件
- **WHEN** 用户安装或更新独立版，且已有安装时比较平台附件的更新时间和本地可执行文件的修改时间
- **THEN** 首次安装或附件较新时下载并校验产物后再替换；附件未更新时跳过下载，但安装器仍检查 PATH。同一标签下重新上传的较新附件即使版本号相同，也可触发更新。

#### Scenario: 以北京时间显示附件发布时间
- **WHEN** CNB 安装脚本或更新命令报告附件发布时间
- **THEN** 终端按北京时间（UTC+08:00）显示。安装日志同时记录 UTC 与北京时间，附件时间比较和文件修改时间仍使用原始时间点。

#### Scenario: Windows 更新使用系统自动代理
- **WHEN** Windows 上的 `omp update` 请求 CNB 元数据、附件重定向或下载地址，且未配置显式代理、静态系统代理未命中、目标不在绕过范围内
- **THEN** 向 Windows 查询该目标的系统自动代理，使用解析得到的 HTTP(S) 代理。查询不可用时继续按已有请求路由处理。

### Requirement: 安装占用与部分失败

安装和更新 MUST 在占用或替换失败时保护可用安装。Linux 安装器检查 PATH，缺少安装目录时提供手动指引，不修改 Shell 启动文件；Windows 安装器写入 PATH 失败时须报告部分完成。

#### Scenario: 旧会话或旧程序仍在运行
- **WHEN** Linux 检测到旧会话运行，或 Windows 遇到目标程序占用
- **THEN** Linux 提示重启；Windows 先尝试移开旧程序并替换，保留运行中的进程；无法替换时提示退出占用程序后重试。

#### Scenario: 替换失败或 Windows PATH 写入失败
- **WHEN** 文件替换失败，或 Windows 安装器尝试写入 PATH 但未成功
- **THEN** 替换失败时尽量保留旧版或已校验的新文件；PATH 写入失败时保留可用安装并报告部分完成，不宣称全部成功。

### Requirement: 手动更新及内网禁用

OMP MUST 不在启动时自动检查更新；普通模式支持手动检查和通过 `omp update` 从 CNB 原位更新独立安装，公司内网模式停用全部 `omp update` 入口，包括插件更新与插件更新检查。

#### Scenario: 公司内网执行插件更新
- **WHEN** 公司内网模式下执行 `omp update --plugins` 或 `omp update --plugins --check`
- **THEN** 命令以非零状态拒绝，不查询插件更新、不下载或修改已安装插件；普通模式保持原有插件更新行为。

#### Scenario: 更新后同步已安装的 Browser Relay
- **WHEN** 普通模式成功更新独立安装，且 Browser Relay 已安装
- **THEN** 尝试同步已安装的 Browser Relay；同步成功时使用更新后的资源，同步失败时记录警告，二进制更新仍生效。

#### Scenario: 下载进度
- **WHEN** 普通模式在终端执行 `omp update` 并下载独立版
- **THEN** 终端显示已接收字节和总字节的实时进度；输出不是终端时只显示阶段提示，不写进度控制字符。

### Requirement: 独立安装日志及保留

安装 MUST 提供独立日志，记录阶段、平台、版本、耗时和错误，默认使用调试级别。

#### Scenario: 清理旧安装日志
- **WHEN** 清理历史安装日志
- **THEN** 按最近 20 次和 5 天清理，跳过仍在运行的安装。
