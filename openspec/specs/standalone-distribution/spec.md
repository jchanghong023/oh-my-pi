# standalone-distribution Specification

## Purpose

让 Linux glibc x64 和 Windows x64 用户无需预装 Bun 即可从 CNB 安装和更新独立版，保留可用的安装产物，并能在终端查明失败原因。

## Requirements

### Requirement: CNB 独立安装及校验

OMP MUST 提供从公开 CNB 来源安装 Linux glibc x64 或 Windows x64 独立版的入口。默认来源为 `jchanghong/bin` 的 `omp` 发布，允许指定其他公开来源，无需预装 Bun。安装和更新失败时 MUST 在终端报告原因，不另写专属安装日志。Windows 独立版自更新 MUST 沿用 CNB 发布信息判断是否有更新并校验附件，仅在实际下载时选择来源。此变更不影响独立安装脚本、Linux 更新或 OMP 其他网络请求。

#### Scenario: 校验产物和跳过未更新的附件
- **WHEN** 用户安装或更新独立版，且已有安装时比较平台附件的更新时间和本地可执行文件的修改时间
- **THEN** 首次安装或附件较新时下载并校验产物后再替换；附件未更新时跳过下载，但安装器仍检查 PATH。同一标签下重新上传的较新附件即使版本号相同，也可触发更新。
- **AND** Linux 卸载后仅遗留未占用的锁文件时，重新安装 MUST 不依赖替换已有程序所需的锁工具；不得干扰正在进行的更新。

#### Scenario: 仅检查 Windows 独立版更新
- **WHEN** 用户执行 `omp update --check` 检查 Windows 独立版更新
- **THEN** 只用 CNB 发布信息判断是否有更新，不请求 EXE 下载地址或内网更新时间接口，不新增本地更新时间记录。

#### Scenario: Windows 更新下载来源
- **WHEN** Windows 独立版自更新需要下载 `omp.exe`
- **THEN** 若 `JCHTOOLS_UPDATE_SOURCE` 的值为 `CNB`，沿用原 CNB 下载；否则仅用普通 HTTP 直接请求 `http://10.242.201.214:47863/omp.exe`，无需新增配置项或界面。该内网请求 MUST 显式禁用代理，不依赖代理例外，不跟随重定向，不回退公网。

#### Scenario: Windows 内网下载校验和失败处理
- **WHEN** Windows 独立版从内网下载 `omp.exe`
- **THEN** 仅接受 HTTP 200，流式写入临时文件；文件大小和 SHA-256 均与 CNB 发布信息一致后，才按现有安全替换流程安装。404 表示文件不可用，503 表示暂不可用。连接或读取失败、超时、文件校验失败或替换前取消时，保留原程序并清理临时文件，下次可重试。

#### Scenario: 以北京时间显示附件发布时间
- **WHEN** CNB 安装脚本或更新命令报告附件发布时间
- **THEN** 终端按北京时间（UTC+08:00）显示。附件时间比较和文件修改时间仍使用原始时间点。

#### Scenario: Windows 更新使用系统自动代理
- **WHEN** Windows 上的 `omp update` 请求 CNB 元数据、附件重定向或 CNB 下载地址，且未配置显式代理、静态系统代理未命中、目标不在绕过范围内
- **THEN** 向 Windows 查询该目标的系统自动代理，使用解析得到的 HTTP(S) 代理。查询不可用时继续按已有请求路由处理。

### Requirement: 从指定 Git 版本安装 Fork

使用 `--source --ref <版本>`（Windows：`-Source -Ref <版本>`）时，安装器 MUST 从指定分支、标签或提交构建并安装本 Fork 及匹配的运行依赖。未指定版本的源码安装仍使用上游 npm 包。

#### Scenario: 安装指定版本
- **WHEN** 安装成功，临时源码已清理
- **THEN** 从其他目录运行 `omp` 能启动所选版本的 Fork

#### Scenario: 缺少构建工具
- **WHEN** 本机缺少必要编译工具
- **THEN** 明确指出所缺工具并报告失败，不替换可用安装、不改装其他版本

### Requirement: 安装占用与部分失败

安装和更新 MUST 在占用或替换失败时保护可用安装。Linux 安装器检查 PATH，缺少安装目录时提供手动指引，不修改 Shell 启动文件；Windows 安装器写入 PATH 失败时须报告部分完成。Windows 上独立安装脚本和 `omp update` 在候选产物校验通过后、移动文件前 MUST 检查目标安装目录内的 OMP 进程（不含更新器自身）。只要有符合范围的进程，就 MUST 先列出并询问，即使旧文件可以直接改名；只有用户明确同意并结束这些进程后，才继续替换。

#### Scenario: 旧会话或旧程序仍在运行

- **WHEN** Linux 检测到旧会话运行，或 Windows 检测到目标安装目录内有 OMP 进程而用户拒绝强制结束或环境无法交互提问
- **THEN** Linux 提示重启；Windows 不结束进程、不替换，提示正常退出后重试

#### Scenario: 替换失败或 Windows PATH 写入失败

- **WHEN** 文件替换失败，或 Windows 安装器尝试写入 PATH 但未成功
- **THEN** 替换失败时尽量保留旧版或已校验的新文件；PATH 写入失败时保留可用安装并报告部分完成，不宣称全部成功

#### Scenario: 用户同意后强制结束并循环重试

- **WHEN** Windows 上候选产物校验通过后发现目标安装目录内有 OMP 在运行，或首次移动失败才遇到占用，且用户明确同意强制结束进程
- **THEN** 只结束目标安装目录内符合范围的 OMP 进程（包括仍在运行的旧版映像），再执行或重试替换；后续重试沿用本次确认，不结束其他目录中的进程。只有确认安装文件已替换且目标目录内没有其他符合范围的 OMP 进程，两项均满足，才结束循环并报告成功

#### Scenario: 强制结束失败时报告原因并继续

- **WHEN** 强制结束进程失败、未找到符合范围的进程，或非 omp 程序占用目标
- **THEN** 控制台显示目标路径、涉及的进程信息和结束失败原因，然后继续重试；不把失败原因静默略过

### Requirement: 手动更新及内网禁用

OMP MUST 不在启动时自动检查主程序更新；普通模式支持手动检查和通过 `omp update` 原位更新独立安装，使用 CNB 发布信息检查和校验 CNB 独立版更新。公司内网模式（`OMP_OFFLINE=1`）MUST 停用主程序更新和更新检查。本 Fork 完全不修改插件功能；插件安装、更新及更新检查 MUST 沿用上游行为，不受主程序更新限制。

#### Scenario: 公司内网检查或更新主程序
- **WHEN** 公司内网模式下执行 `omp update` 或 `omp update --check`
- **THEN** 命令以非零状态拒绝，不检查、下载或替换主程序。

#### Scenario: 公司内网仅更新插件或检查插件更新
- **WHEN** 公司内网模式下执行 `omp update --plugins` 或 `omp update --plugins --check`
- **THEN** 分别按上游行为更新插件或仅检查插件更新，不触发主程序更新或检查。

#### Scenario: 公司内网安装或更换插件
- **WHEN** 公司内网模式下通过 `omp plugin install` 或 `omp install` 首次安装插件，或从在线源或本地目录替换已安装插件
- **THEN** 按上游规则处理安装与替换，不因公司内网模式额外拒绝。

#### Scenario: 更新后同步已安装的 Browser Relay
- **WHEN** 普通模式成功更新独立安装，且 Browser Relay 已安装
- **THEN** 尝试同步已安装的 Browser Relay；同步成功时使用更新后的资源，同步失败时记录警告，二进制更新仍生效。

#### Scenario: 下载进度
- **WHEN** 普通模式在终端执行 `omp update` 并下载独立版
- **THEN** 终端显示已接收字节和总字节的实时进度；输出不是终端时只显示阶段提示，不写进度控制字符。
