## MODIFIED Requirements

### Requirement: CNB 独立安装及校验

OMP MUST 提供从公开 CNB 来源安装 Linux glibc x64 或 Windows x64 独立版的入口。默认来源为 `jchanghong/bin` 的 `omp` 发布，允许指定其他公开来源，无需预装 Bun。安装和更新失败时 MUST 在终端报告原因，不另写专属安装日志。Windows 独立版自更新 MUST 沿用 CNB 发布信息判断是否有更新并校验附件，仅在实际下载时选择来源。此变更不影响独立安装脚本、Linux 更新或 OMP 其他网络请求。

#### Scenario: 校验产物和跳过未更新的附件
- **WHEN** 用户安装或更新独立版，且已有安装时比较平台附件的更新时间和本地可执行文件的修改时间
- **THEN** 首次安装或附件较新时下载并校验产物后再替换；附件未更新时跳过下载，但安装器仍检查 PATH。同一标签下重新上传的较新附件即使版本号相同，也可触发更新。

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

### Requirement: 手动更新及内网禁用

OMP MUST 不在启动时自动检查更新；普通模式支持手动检查和通过 `omp update` 原位更新独立安装，使用 CNB 发布信息检查和校验 CNB 独立版更新。公司内网模式（`OMP_OFFLINE=1`）停用全部 `omp update` 入口，包括插件更新与插件更新检查。

#### Scenario: 公司内网执行插件更新
- **WHEN** 公司内网模式下执行 `omp update --plugins` 或 `omp update --plugins --check`
- **THEN** 命令以非零状态拒绝，不查询插件更新、不下载或修改已安装插件；普通模式保持原有插件更新行为。

#### Scenario: 更新后同步已安装的 Browser Relay
- **WHEN** 普通模式成功更新独立安装，且 Browser Relay 已安装
- **THEN** 尝试同步已安装的 Browser Relay；同步成功时使用更新后的资源，同步失败时记录警告，二进制更新仍生效。

#### Scenario: 下载进度
- **WHEN** 普通模式在终端执行 `omp update` 并下载独立版
- **THEN** 终端显示已接收字节和总字节的实时进度；输出不是终端时只显示阶段提示，不写进度控制字符。
