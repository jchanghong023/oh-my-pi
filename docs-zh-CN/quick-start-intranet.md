# OMP Fork：项目简介与内网快启

## 1. 与上游的差异和贡献

截至 2026-11-22，本 Fork 的 `main`（`28fdf1a48d`）比上游 `main`（`e1a9f4b41d`）领先 **1,573 个提交**（含合并提交），落后 0 个。`jchanghong023` 向上游提交了 **81 个 PR**。

## 2. 项目哲学

做一个个人开箱即用的 Agent：从红区 CentOS 7 到黄区 Windows 和自己的 Linux 机器，都用同一个 OMP。**默认零配置**：无需手写 OMP 配置文件，红区特殊环境优化。

## 3. 下载

[CNB Releases](https://cnb.cool/jchanghong/bin/-/releases) 的 `omp` 发布提供 Windows x64 和 Linux glibc x64 独立版。红区从能访问 CNB 的机器下载后手工传入。黄区能访问 CNB 时，直接用第 5 节的命令。

## 4. 红区快速使用

**安装（CentOS 7 / tcsh）**。进入存放 `omp-linux-x64` 的目录，执行：

```tcsh
mkdir -p "$HOME/.local/bin"
install -m 755 ./omp-linux-x64 "$HOME/.local/bin/omp"
setenv PATH "$HOME/.local/bin:$PATH"
omp --version
```

**启动**。先执行到 `ide agent`，等代理就绪，再把 `/path/to/project` 换成你的项目目录，执行最后两行：

```tcsh
setenv OMP_OFFLINE 1
setenv OMP_CONFIG_ROOT "$HOME/omp-data"
ma dmas_ide
ide agent
cd /path/to/project
omp
```

三行 `setenv` 可放入 `~/.tcshrc`。红区更新时重新传入二进制并执行安装命令。OMP 的搜索和浏览器工具停用，可让 Agent 用 `read` 读取可访问的内网 HTTP(S) 地址。

## 5. 黄区快速使用

Windows 打开普通终端，用你平时运行 OMP 的账号。Windows 和 Linux 都只需复制对应的一段。

**PowerShell 7**

```powershell
& ([ScriptBlock]::Create((Invoke-WebRequest -UseBasicParsing -TimeoutSec 60 -ErrorAction Stop 'https://cnb.cool/jchanghong/oh-my-pi/-/git/raw/main/scripts/install.ps1').Content)) -Binary
```

**Windows PowerShell 5.1**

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

**CMD**

```bat
powershell.exe -NoProfile -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12; & ([ScriptBlock]::Create((Invoke-WebRequest -UseBasicParsing -TimeoutSec 60 -ErrorAction Stop 'https://cnb.cool/jchanghong/oh-my-pi/-/git/raw/main/scripts/install.ps1').Content)) -Binary"
```

**Linux Bash（glibc x64，需 curl）**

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

安装后重新打开终端，进入项目目录：

```text
omp --version
omp
```

检查有没有新版，或直接更新：

```text
omp update --check
omp update
```

- Linux 找不到 `omp` 时，执行安装器输出的 PATH 设置命令。
- Windows 升级时可保留运行中的会话。安装器提示文件占用时，退出占用程序后重试。
- `OMP_CONFIG_ROOT` 可选，指定配置、凭据和会话目录。仅在使用 Ascend 时设置 `ASCEND_API_KEY`。Windows CodeAgent 自动读取当前用户的注册表凭据。

### 其他安装入口

已下载源码且能访问 CNB 时，在源码目录运行：

- Linux：`sh scripts/install.sh --binary`
- Windows：`.\scripts\install.ps1 -Binary`

固定版本时分别加 `--ref <tag>` 或 `-Ref <tag>`。

**把 OMP 嵌入自己的程序**。从 CNB 下载 `omp-sdk-win32-x64.zip`（需要 AVX2）或 `omp-sdk-linux-x64.zip`（glibc 2.17）。解包后，用 `omp-sdk.json` 指定的 Bun 版本运行：

```text
bun scripts/compile-sdk-host.ts <entry.ts> <output>
```

Windows 的输出文件名以 `.exe` 结尾。

## 6. 本 Fork 的主要功能

| 命令 | 用途 |
| --- | --- |
| `/display` | 切换详细、精简、纯聊天和紧凑模式。默认紧凑 |
| `/collab2 1234` / `/collab2 join 1234` | 在可信内网开房或加入。双方须连接同一服务器 |
| `/sketch` | 手绘或贴图标注，结果进入草稿，由你发送 |
| `omp -P work` | 用独立档案启动，隔离配置和会话 |
| `omp --approval-mode always-ask` | 本次会话默认对写入和执行请求确认 |
| `/workspace` | 提醒 Agent 限定写入范围 |
| `/skill:openspec-propose` | 起草 OpenSpec 变更。项目未初始化时，可先在会话中请 Agent 初始化 |
| `omp openwiki code --init` | 生成代码 Wiki。用 `omp config set openwiki.tools.enabled true` 开启会话内查询 |
| `/loopn "检查" "复核"` | 循环提交指令，按 `Esc` 停止 |
| `/goal-autopilot <目标>` | 启动无人值守目标 |

## 7. 常用快捷键和内置命令

| 按键或命令 | 用途 |
| --- | --- |
| `Ctrl+Shift+O` | 循环切换显示模式 |
| `Shift+Tab` / `/plan` | 切换计划模式 |
| `Ctrl+O` | 展开工具详情，紧凑模式优先展开本轮改动 |
| `Esc` | 中断当前操作 |
| `/new` / `/resume` | 新建或恢复会话 |
| `/tree` | 查看并切换会话分支 |
| `/copy` | 选择并复制对话内容 |

更多见[安装与更新规格](../openspec/specs/standalone-distribution/spec.md)、[个人命令规格](../openspec/specs/personal-commands/spec.md)和[上游快捷键](../docs/keybindings.md)。
