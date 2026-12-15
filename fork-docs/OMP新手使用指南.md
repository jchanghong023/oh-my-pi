# OMP 新手使用指南

OMP 可以在项目目录里回答问题、读写文件和运行命令。第一次使用，先选[安装方式](#3-下载)，再试着[提一个问题](#6-本-fork-的主要功能)。

[用手机操作 OMP](#welink-使用指南) · [常用快捷键和命令](#7-常用快捷键和命令)

## 1. 与上游的差异和贡献

截至 2026 年 12 月 15 日，`jchanghong023` 已向上游[提交 116 个 PR](https://github.com/can1357/oh-my-pi/pulls?q=is%3Apr+author%3Ajchanghong023+created%3A%3C%3D2026-12-15)。本 Fork 有 285 次独有提交，上游另有 50 次提交尚未同步。对比整个仓库，共有 1,618 个文件不同，新增 171,469 行，删除 18,634 行。

## 2. 项目哲学

做一个个人开箱即用的 Agent：从红区 CentOS 7 到黄区 Windows 和自己的 Linux 机器，都用同一个 OMP。**默认零配置**：无需手写 OMP 配置文件，红区特殊环境优化。

## 3. 下载

- **黄区 Windows** → [用 PowerShell 安装](#5-黄区-windowspowershell)，无需手动下载。
- **红区内网 Linux x64（CentOS 7）** → 从 [CNB Releases](https://cnb.cool/jchanghong/bin/-/releases) 的 `omp` 发布下载 `omp-linux-x64`，传入红区后[配置启动命令](#4-红区内网-linuxc-shell--tcsh)。
- **外部 Linux / WSL** → [用 Bash 安装](#外部-linux--wslbash)。

如需手动下载 Windows x64 版，在同一发布页选择 `omp-windows-x64.exe`。

## WeLink 使用指南

先在黄区 Windows 11 x64 电脑上登录 WeLink。请使用个人专用群，群里其他人发的消息也可能让 OMP 执行任务。

| 想做什么 | 发到哪个群 | 去哪里看回答 |
|---|---|---|
| 在手机上继续黄区电脑的对话 | `yellowomp`，见下方第 1 步 | 黄区终端，开启接管后也回群 |
| 把任务发到红区项目 | `redomp`，依次完成第 2、3 步 | 只在红区终端查看 |

**黄区准备**。需设置环境变量 `WELINK_DB_KEY`。请联系作者获取配置脚本，脚本仅在本地运行，不联网。

### 1. 黄区双向聊天（yellowomp）

1. 在黄区项目目录打开 PowerShell，运行 `omp --yellow-welink`。看到「WeLink 仅接收」后，群消息就能触发任务，回答只显示在电脑上。
2. 想在手机上看回答，先确认电脑能运行 `welink-cli`。在电脑的 OMP 输入框里输入 `/welink on`，看到「WeLink 接管中」后，在群里发 `/status`，核对项目目录。
3. 在群里发文字、图片或 PDF。比如发一张截图，紧接着发「请解释这条报错」。OMP 会等约 2 秒再一起处理。回复开头有 `【OMP】`，自己发消息时不要加这个前缀，否则消息会被忽略。

**仅在接管时可用的群命令**

每条命令单独发一条纯文字消息。只有 `/move` 后面可以加一个正整数编号。

| 群里发送 | 用途 |
|---|---|
| `/help` | 查看这七个命令 |
| `/pwd` | 查看当前工作目录 |
| `/list` | 按最近使用时间列出聊过的项目目录和编号 |
| `/move 3` | 切换到列表第 3 个目录，保留对话 |
| `/status` | 查看模型、目录和任务状态 |
| `/stop` | 中断当前任务。若正在等待后台任务，只停止等待 |
| `/new` | 在当前目录新建会话，保持接管 |

**切换项目**时，等任务空闲后发 `/list`，再按返回的编号发 `/move 3`。想从空白对话开始，再发 `/new`。重新接管后请先发 `/list`。

**回到电脑操作**时，在电脑的 OMP 输入框输入 `/welink off`。这会恢复电脑输入并停止回群，**群消息仍会触发任务**。要停止接收，请退出这个 OMP 会话。

用 `/welink` 查看状态。接管期间电脑仍可中断任务、确认权限。任务完成时若处于接管状态，回答就会发到群里，包括之前在电脑上发起的任务。

### 2. 黄区后台转发（redomp）

要把任务发往红区，先确认黄区电脑上的 GreeneTrans 客户端可以正常上传。在 PowerShell 运行以下命令，确认服务已启动、群名为 `redomp`。

```powershell
omp yellow-welink start
omp yellow-welink status
```

关闭 PowerShell 后仍会转发。群消息约 5 秒后自动上传。发附件时，先确认黄区 WeLink 已下载文件。

- 查看进度用 `omp yellow-welink status`。显示「上传成功」后，还需在红区确认结果。
- 停止转发用 `omp yellow-welink stop`。停机期间收到的群消息不会补发。

### 3. 红区收件与执行（--welink）

按第 4 节启动 IDE 代理后，把示例路径换成你的个人 NFS 目录，在红区项目目录执行以下命令。

```tcsh
setenv OMP_OFFLINE 1
setenv OMP_CONFIG_ROOT "/tmpdata/your-account/omp-data"
omp --welink
```

终端底部出现「WeLink」后，在 `redomp` 群发「只回复 RED_OK」。红区终端出现 `RED_OK` 就说明收件成功。**红区不会回群**，也不支持上面的七个群命令。

支持 Markdown、TXT、图片和 PDF。任务进行中收到的消息会补充到当前任务。退出红区 OMP 会停止收件，黄区转发需单独停止。

## 4. 红区内网 Linux（C Shell / tcsh）

**安装**。进入 `omp-linux-x64` 所在的个人目录。已有 `~/.tcshrc` 时，用它替换下文的 `~/.cshrc`。

请勿在共享目录使用 `777`，其他用户也能改写程序。

```tcsh
chmod 777 ./omp-linux-x64
echo "alias omp '$cwd/omp-linux-x64'" >> ~/.cshrc
source ~/.cshrc
omp --version
```

**启动**。把示例路径换成你自己的 NFS 目录，用来保存配置、登录信息和会话。请选只有自己能访问的目录。

```tcsh
setenv OMP_OFFLINE 1
setenv OMP_CONFIG_ROOT "/tmpdata/your-account/omp-data"
ma dmas_ide
ide agent
```

等代理就绪，把下面的路径换成项目目录，再启动 OMP。

```tcsh
cd /path/to/project
omp
```

两行 `setenv` 可写入 `~/.cshrc`。更新时只需替换文件并重新执行 `chmod 777 ./omp-linux-x64`。

红区无法使用公网搜索、浏览器工具和在线更新。需要查看内网页面时，可以直接把链接发给 OMP。

## 5. 黄区 Windows（PowerShell）

在 PowerShell 里运行 `$PSVersionTable.PSVersion` 查看版本，选择对应的一段执行。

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

**启动**。重开终端，进入项目目录。

```powershell
omp --version
omp
```

**更新**。先退出 OMP，在 PowerShell 里用 `omp update --check` 检查版本，用 `omp update` 安装更新。

## 外部 Linux / WSL（Bash）

适用于能访问 CNB 的 x64 Linux 或 WSL 发行版，需 glibc 和 curl。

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

重开终端，运行 `omp --version` 查看版本。若找不到 `omp`，按安装提示设置 PATH。进入项目目录后运行 `omp`。

## 6. 本 Fork 的主要功能

### 第一次对话

打开 OMP，在输入框里试试这句话。

> 请用中文介绍这个项目的用途，告诉我应该先读哪个文件。先不要修改文件。

想让 OMP 看某个文件，输入 `@` 后选择文件，再写下问题。遇到报错，也可以按 `Ctrl+V` 粘贴截图。发送前请检查有没有密码或密钥。

如果希望每次写文件或运行命令前都由你确认，启动时用 `omp --approval-mode always-ask` 代替 `omp`。

### 按需要选择功能

下表中的命令都在 OMP 输入框里使用。

| 想做什么 | 怎么操作 |
|---|---|
| 只看对话 | 输入 `/display clean`，用 `/display compact` 恢复默认显示 |
| 看完整操作记录 | 输入 `/display detailed`。按 `Ctrl+Shift+O` 循环切换显示模式 |
| 给截图画标记 | 输入 `/sketch`，贴图并标注，回到输入框检查后再发送 |
| 整理需求和方案 | 用 `/requirements` 梳理需求，确认后用 `/solution` 制定方案 |
| 用 OpenSpec 记录变更 | 请 OMP 初始化 OpenSpec，再用 `/skill:openspec-propose` 起草变更 |
| 让多个助手分工 | 输入 `/team`，后面写上任务，例如 `/team 排查登录失败的原因` |
| 给当前目标追加下一项任务 | 输入 `/goal-queue` 加上下一项目标。单独输入 `/goal-queue` 查看队列 |
| 生成或修复单元测试 | 输入 `/dt`，支持 Python、Java、C/C++ 和 Go |
| 排查 Linux 中文输入问题 | 输入 `/jchime` |

### 和同事一起看对话

仅在可信内网使用。知道房号的人可以免登录查看对话并发消息，请只把房号告诉需要参与的同事。

1. 主持人输入 `/collab2 1234` 创建房间，可将 `1234` 换成自己的房号。
2. 同事输入 `/collab2 join 1234` 加入，输入 `/leave` 离开。
3. 主持人输入 `/collab2 stop` 关闭房间。

## 7. 常用快捷键和命令

| 操作 | 快捷键或命令 |
|---|---|
| 中断当前任务 | `Esc` |
| 回到之前的对话位置 | 清空输入框后连按两次 `Esc`，选错可用 `Undo` 撤销 |
| 临时切换模型 | `Ctrl+T` |
| 调整思考等级 | `Alt+E` |
| 切换计划模式 | `Shift+Tab` |
| 展开或收起操作详情 | `Ctrl+O` |
| 搜索以前输入过的内容 | `Ctrl+R` |
| 把下一条消息排队 | 在输入框按 `Ctrl+Q`。**出现审批提示时，这个键会批准操作** |
| 开始新对话 | `/new` |
| 找回当前项目的历史对话 | `/resume` |
| 给对话改名 | 例如 `/rename 登录问题排查` |
| 查看或切换对话分支 | `/tree` |
| 复制对话中的文字或代码 | `/copy` |
| 删除当前对话及其附件 | `/delete`。只想另开对话时请用 `/new` |
