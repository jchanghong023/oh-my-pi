# Oh My Pi（OMP）派生版

[English](https://github.com/jchanghong023/oh-my-pi/blob/main/README.md) · 简体中文

[OMP 新手使用指南](https://github.com/jchanghong023/oh-my-pi/blob/main/fork-docs/OMP%E6%96%B0%E6%89%8B%E4%BD%BF%E7%94%A8%E6%8C%87%E5%8D%97.md) — 首次启动与模型登录。

## 安装

本派生版的独立程序无需预装 Bun，在 [CNB 发布页](https://cnb.cool/jchanghong/bin/-/releases)的 `jchanghong/bin` 仓库发布，默认标签为 `omp`。

> **请使用可信的发布来源和网络。** 独立版安装器和 `omp update` 请求 CNB 发布时会跳过 TLS 证书验证。它们会按发布信息校验程序的大小和 SHA-256，但这不能确认发布者身份：能拦截请求的人可以同时替换程序和发布信息。

### Windows x64

独立版要求处理器（虚拟机则是虚拟 CPU）支持 x86-64-v3 指令集，包括 AVX2。CNB 不提供 Windows 基础指令集版。请使用 PowerShell 7 或 Windows PowerShell 5.1；下面的命令会在 5.1 下临时启用 TLS 1.2。

```powershell
$ompInstaller = & {
    $desktop = $PSVersionTable.PSEdition -eq 'Desktop'
    if ($desktop) { $tls = [Net.ServicePointManager]::SecurityProtocol }
    try {
        if ($desktop) { [Net.ServicePointManager]::SecurityProtocol = $tls -bor [Net.SecurityProtocolType]::Tls12 }
        [scriptblock]::Create((Invoke-WebRequest -UseBasicParsing -TimeoutSec 60 -ErrorAction Stop 'https://cnb.cool/jchanghong/oh-my-pi/-/git/raw/main/scripts/install.ps1').Content)
    } finally {
        if ($desktop) { [Net.ServicePointManager]::SecurityProtocol = $tls }
    }
}
& $ompInstaller -Binary
```

### Linux / WSL x64

需要使用 glibc 的发行版和 `curl`，不支持 Alpine 等使用 musl 的发行版。用安装脚本替换已有程序时，还需要支持 `--fcntl` 的 `flock` 或带 `fcntl` 模块的 Python。两者都没有时，脚本保留原程序和已校验的下载文件，不会强行替换。

```sh
curl -q -fsSL --proto '=https' --proto-redir '=https' --max-time 60 \
  'https://cnb.cool/jchanghong/oh-my-pi/-/git/raw/main/scripts/install.sh' -o omp-install.sh &&
  sh ./omp-install.sh --binary
```

安装后重开终端，运行 `omp --version`。如果 Linux 找不到 `omp`，按安装器提示设置 `PATH`。

### 离线 CentOS 7 x64

在能联网的机器上从 `omp` 发布下载 `omp-linux-x64`，再传入离线机器的个人目录。按[新手使用指南中的 CentOS 7 步骤](https://github.com/jchanghong023/oh-my-pi/blob/main/fork-docs/OMP%E6%96%B0%E6%89%8B%E4%BD%BF%E7%94%A8%E6%8C%87%E5%8D%97.md#4-红区内网-linuxc-shell--tcsh)添加执行权限并配置启动命令。更新时先退出 OMP，再用可信的新文件替换；卸载时删除该文件及自己添加的别名。

### 其他发布来源或源码安装

- 要从其他公开 CNB 发布安装或更新独立版，在当前终端将 `PI_UPDATE_REPOSITORY` 设为 `owner/repository` 或 `owner/repository@tag`。运行安装器时，`--binary --ref <tag>`（Windows：`-Binary -Ref <tag>`）只覆盖标签，不切换仓库。`PI_BUILD_URL` 不生效。
- 要从 Git 构建本派生版，把 `--binary` 换成 `--source --ref main`（Windows：`-Source -Ref main`）。需要 Git、Bun 1.4.4 或更高版本、项目指定的 Rust 工具链（含 Cargo）和 C/C++ 编译环境（Windows 需要 MSVC 和 Windows SDK，macOS 还需 Ninja）。构建结果安装到独立版目录。可把 `main` 换成分支、标签或提交；更新时用目标版本重跑命令。只传 `--source` / `-Source` **不带版本**会安装上游 npm 包，不是本派生版。上游包管理器入口见[上游安装说明](https://github.com/can1357/oh-my-pi#install)。

## 更新

OMP 启动时不检查更新。独立版用 `omp update --check` 检查，用 `omp update` 安装。公司内网模式（`OMP_OFFLINE=1`）禁用这两个命令；`--offline` 只改变本次运行的模型设置，不会开启公司内网模式。

Windows 从 CNB 获取发布信息，但默认通过 HTTP 直接从公司内网下载 `omp.exe`，失败时不自动改走公网。要改从 CNB 下载，在 PowerShell 先运行 `$env:JCHTOOLS_UPDATE_SOURCE = 'CNB'`，再运行 `omp update`。这不会改变 `omp update --check` 或安装脚本的行为。Linux 从 CNB 下载。

安装、更新或卸载前，请保存工作并退出其他 OMP 会话。如果 Windows 正在运行 WeLink 后台转发，请先执行 `omp yellow-welink stop`。Windows 安装器和更新命令只有得到你的同意，才会结束目标安装目录内的 OMP 进程；否则程序仍在运行时不会替换。Linux 上已打开的会话会继续使用旧版，直到重启。

## 卸载

Linux 运行 `sh ./omp-install.sh --uninstall`；Windows 按上文载入 `$ompInstaller` 后运行 `& $ompInstaller -Uninstall`。

独立版默认位于 Linux 的 `~/.local/bin/omp` 或 Windows 的 `%LOCALAPPDATA%\omp\omp.exe`。若安装时设置过 `PI_INSTALL_DIR`，卸载时请设为同一目录。无论是否找到独立版，脚本都会尝试卸载 Bun 和 npm 全局安装的 `@oh-my-pi/pi-coding-agent`，即使它们是另行安装的。**要保留全局包，请勿运行卸载脚本，只手动删除独立版可执行文件。** 其他安装方式请用原来的包管理器卸载。Windows 仅在安装目录已移除、且安装器记录了用户 `PATH` 条目的归属时移除该条目。

**不打算删除资料，就不要确认清理。** 默认卸载保留会话、设置、凭据、缓存和 Git 工作树。确认清理或加上 `--purge`（Windows：`-Purge`）会删除**整个状态目录**，包括嵌套目录及工作树中未提交的改动。清理范围为 `~/.omp`（或家目录下由 `PI_CONFIG_DIR` 指定的目录），Linux 上还包括 `$XDG_DATA_HOME`、`$XDG_STATE_HOME` 和 `$XDG_CACHE_HOME` 下已有的 `omp` 目录。请先备份。若使用自定义资料目录，要跳过状态清理，请在运行卸载的同一终端将 `OMP_CONFIG_ROOT` 设为该路径。Windows 上状态目录或任一上级目录为链接（包括目录联接）时拒绝清理，即使程序已被卸载。
