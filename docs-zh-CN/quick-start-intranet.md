# OMP Fork 内网快启

## 网络与分发

内网没有互联网，不能直接访问 CNB、npm 或其他公网源。发布物需由有外网权限的机器下载后人工传入内网，再复制到目标机的 `PATH` 目录运行（Linux 为 `omp`，Windows 为 `omp.exe`）。内网机器有内部局域网和浏览器，可访问内网 HTTP(S) 服务，但不能访问公网。

以下安装器和 `omp update` 仅适用于能访问 CNB 的机器；红区按“红区”一节人工传入并运行二进制。

## 安装与更新

Fork 仅从公开的 [CNB Releases](https://cnb.cool/jchanghong/bin/-/releases) 分发 Windows x64 和 Linux glibc x64 预编译二进制，不提供 npm 或源码安装。外网侧安装和更新均匿名访问 CNB，自定义更新源也须公开；内网侧不访问 CNB。在 [fork 源码](https://cnb.cool/jchanghong/oh-my-pi)目录中运行下列安装器。

Linux（glibc x64）：

```sh
sh scripts/install.sh --binary
```

Windows x64（PowerShell）：

```powershell
.\scripts\install.ps1 -Binary
```

默认使用 CNB 的 `omp` 发布；也可用 Linux `--ref <tag>` 或 Windows `-Ref <tag>` 指定已有版本标签。独立二进制可用 `omp update --check` 检查，再用 `omp update` 更新；设置 `OMP_OFFLINE` 时两者均不可用。包管理器安装需改用 fork 安装器。完成后用 `omp --version` 核对 PATH 实际命中的版本。

安装器和更新器发起的 CNB 发行元数据、下载跳转和安装包下载均跳过 TLS 证书校验。替换前继续校验安装包和适用的校验和。其余运行时 TLS 边界见[运行规格](../openspec/changes/migrate-fork-features-to-new/specs/fork-runtime/spec.md#requirement-https-证书策略的适用范围)。

### 嵌入式 SDK

CNB 的 `omp` 发布提供 `omp-sdk-win32-x64.zip`（需 AVX2）和 `omp-sdk-linux-x64.zip`（glibc 2.17 baseline）。这两包用于编译宿主，不是 CLI 安装包。把宿主入口放在解包目录内，[按上游 SDK 示例导入](../README.md#sdk--embed-in-node)，用 `omp-sdk.json` 指定的 Bun 版本运行 `bun scripts/compile-sdk-host.ts <entry.ts> <output>`；Windows 输出以 `.exe` 结尾，编译使用包内预编译 native addon。

## 红区

在 CentOS 7 上，把人工传入的 `omp-linux-x64` 复制为 `PATH` 上的 `omp`。红区没有互联网，安装器和 `omp update` 都无法访问 CNB。红区必配 `OMP_OFFLINE` 和 `OMP_CONFIG_ROOT`：下面两行 `setenv` 可放入 `.cshrc`，其余命令在 tcsh 终端执行。代理就绪后再运行 `omp`：

```tcsh
setenv OMP_OFFLINE 1
setenv OMP_CONFIG_ROOT "$HOME/omp-data"
ma dmas_ide
ide agent
cd /path/to/project
omp
```

### 环境变量与数据

- `OMP_CONFIG_ROOT`：持久数据目录，存放配置、凭据和会话。
- 红区 Linux 的性能数据使用 `/dev/shm/omp-<UID>`，包括模型目录缓存 `agent/models.db`、统计和日志。JS eval 的 `bun` 占位脚本和 WebKit 主程序仍使用原有的可执行路径。其他环境沿用原有目录规则。

红区模式会暂时关闭 OMP 的 Web Search 和 Browser 工具，不影响机器浏览器访问内部局域网系统。可以让 Agent 用 `read` 读取可达的内网 HTTP(S) 地址，`fetch.enabled` 默认开启，并遵循你的显式设置。

红区默认关闭终端程序状态通知（OSC 7501），防止不兼容的终端把 `7501…state=working…` 显示成输入。旧版或曾手动开启时，可运行 `omp config set terminal.programStatus false`，然后重启 OMP。

## 黄区

### 从 CNB 一键安装最新版

无需提前下载文件、克隆源码或安装 Bun。打开对应终端，复制下面**对应的一整块命令**，粘贴并按回车。命令从 CNB 下载并执行 fork 安装器；安装器从 [`omp` 发布](https://cnb.cool/jchanghong/bin/-/releases)下载当前平台的独立版，校验后安装。只运行下面需要的一个入口。

Windows 使用系统代理；Linux Bash 使用 `https_proxy` / `HTTPS_PROXY` 等代理环境变量，`no_proxy` / `NO_PROXY` 指定直连地址。未配置代理时直接连接 CNB。若企业代理拦截 HTTPS，下载安装器前须配置系统信任的企业根证书。

#### Windows x64：打开终端

1. 以准备使用 OMP 的 Windows 用户登录，按 **Win + X**，选择普通的 **终端**（较旧的 Windows 可能显示 **Windows PowerShell**），不要选择“管理员”入口。安装默认写入当前用户目录和该用户的 PATH；若用另一管理员账户的凭据提升权限，安装器配置的是管理员账户自己的安装目录和 PATH，不能替当前用户配置 PATH。
2. 点击 Windows 终端标签栏 `+` 旁的下拉箭头，选择对应终端。找不到选项时，可按 **Win + R**，输入 `pwsh`（需已安装 PowerShell 7）、`powershell`（Windows PowerShell 5.1）或 `cmd`，再按回车。

**Windows 升级不用先退出 OMP。** 有新版时，可以直接运行下面任一 Windows 安装命令。安装器不会结束正在运行的 OMP 进程：它会先移开旧的 `omp.exe`，再把校验后的新版放到原路径。已有会话继续运行旧版，从该安装路径新启动的 OMP 使用新版。如果文件占用导致无法移开旧文件，安装器会保留旧版并提示关闭占用程序后重试。

#### PowerShell 7

```powershell
& ([ScriptBlock]::Create((Invoke-WebRequest -UseBasicParsing -TimeoutSec 60 -ErrorAction Stop 'https://cnb.cool/jchanghong/oh-my-pi/-/git/raw/main/scripts/install.ps1').Content)) -Binary
```

#### Windows PowerShell 5.1

```powershell
& {
    $tls = [Net.ServicePointManager]::SecurityProtocol
    try {
        [Net.ServicePointManager]::SecurityProtocol = $tls -bor [Net.SecurityProtocolType]::Tls12
        & ([ScriptBlock]::Create((Invoke-WebRequest -UseBasicParsing -TimeoutSec 60 -ErrorAction Stop 'https://cnb.cool/jchanghong/oh-my-pi/-/git/raw/main/scripts/install.ps1').Content)) -Binary
    } finally {
        [Net.ServicePointManager]::SecurityProtocol = $tls
    }
}
```

#### 命令提示符（CMD）

这一行直接粘贴到 CMD，不需要先手动切换到 PowerShell：

```bat
powershell.exe -NoProfile -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12; & ([ScriptBlock]::Create((Invoke-WebRequest -UseBasicParsing -TimeoutSec 60 -ErrorAction Stop 'https://cnb.cool/jchanghong/oh-my-pi/-/git/raw/main/scripts/install.ps1').Content)) -Binary"
```

#### Linux Bash（glibc x64）

打开 Bash 终端，粘贴整段（需要 `curl`）：

```bash
(
    set -e
    installer=$(mktemp)
    trap 'rm -f -- "$installer"' EXIT
    curl -q -fsSL --proto '=https' --proto-redir '=https' --max-time 60 \
        'https://cnb.cool/jchanghong/oh-my-pi/-/git/raw/main/scripts/install.sh' -o "$installer"
    bash "$installer" --binary
)
```

安装完成后，新开一个终端运行 `omp --version`。Linux 如果提示安装目录不在 `PATH`，按安装器输出的命令设置后再检查版本。

### 环境变量与认证

- `OMP_CONFIG_ROOT`：可选，指定持久数据目录。
- `ASCEND_API_KEY`：仅使用 Ascend 时设置。
- Windows 上使用 CodeAgent 时，令牌从当前用户注册表读取。认证失败后 OMP 会重新读取一次，供后续请求使用，不会自动重试当前请求。见 [CodeAgent 认证规格](../openspec/changes/migrate-fork-features-to-new/specs/model-providers/spec.md#requirement-windows-codeagent-模型)。

## 常用 fork 入口

- **界面**：按 `Ctrl+Shift+O` 或输入 `/display`，按「详细 → 精简 → 纯聊天 → 紧凑」循环；也可用 `/display detailed` 或 `/display concise` 直达。
  - `/display clean`：专注对话，不显示工具和思考。
  - `/display compact`（默认）：对话区与纯聊天相同，输入框上方显示当前状态和目标、最近工具输出及本轮 Diff。`Ctrl+O` 优先展开本轮 Diff。
  - `Shift+Tab` 切换计划模式。
- **内网协作**：`/collab2 1234` 开房，`/collab2 join 1234` 加入。仅在可信隔离内网使用。`OMP_OFFLINE` 为 `1`、`true`、`yes` 或 `on` 时连接 `10.239.93.104:9333`（忽略首尾空白及大小写），否则连接 `127.0.0.1:9333`。双方须连接同一服务器。
- **画布**：`/sketch` 手绘或贴图标注。红区按提示手动打开本机地址；结果作为 PNG 加入草稿，手动发送，附加前可按 `Esc` 取消。
- **隔离与确认**：`omp -P work` 隔离配置与会话；`omp --approval-mode always-ask` 要求确认工具标记的危险操作；`/workspace` 仅提醒写入范围，不是沙箱。
- **需求与知识**：在项目目录启动 OMP，用 `/skill:openspec-propose` 起草变更。项目尚未初始化时，可在会话中请 Agent 初始化 OpenSpec。内置技能默认直接调用 `openspec` 工具，关闭 Bash 后仍可使用；工作流遵循上游 schema，并按普通技能发现规则列出。`omp openwiki code --init` 生成仓库 Wiki；要让 Agent 查询已有 Wiki，先运行 `omp config set openwiki.tools.enabled true`。
- **编排**：用 `/loopn` 循环提交一条或多条指令；[Goal Autopilot](../openspec/changes/migrate-fork-features-to-new/specs/spec-driven-orchestration/spec.md#requirement-无人值守目标的生命周期) 用于无人值守长任务。

更多见[个人命令规格](../openspec/changes/migrate-fork-features-to-new/specs/personal-commands/spec.md)、[已批准需求](../openspec/changes/migrate-fork-features-to-new/specs/)与[上游快捷键](../docs/keybindings.md)；fork 绑定以上述差异为准。
