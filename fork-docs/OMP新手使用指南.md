# OMP 新手使用指南

**这份指南只介绍你能用到的功能、操作步骤和实际效果，不讲技术实现。**

OMP 可以在项目目录里回答问题、读写文件和运行命令。第一次使用，先选[安装方式](#3-下载)，再试着[提一个问题](#第一次对话)。

以 `omp` 开头的命令在电脑终端运行，以 `/` 开头的命令在 OMP 输入框里使用。WeLink 群命令会单独标明。

[用手机操作 OMP](#welink-使用指南) · [常用快捷键和命令](#7-常用快捷键和命令)

## 1. 与上游的差异和贡献

本 Fork 每天自动合并上游的最新改动。

截至 2026 年 12 月 15 日，`jchanghong023` 已向上游[提交 116 个 PR](https://github.com/can1357/oh-my-pi/pulls?q=is%3Apr+author%3Ajchanghong023+created%3A%3C%3D2026-12-15)。本 Fork 有 285 次独有提交。对比整个仓库，共有 1,618 个文件不同，新增 171,469 行，删除 18,634 行。

## 2. 项目哲学

做一个个人开箱即用的 Agent：从红区 CentOS 7 到黄区 Windows 和自己的 Linux 机器，都用同一个 OMP。**默认零配置**：无需手写 OMP 配置文件，红区特殊环境优化。

## 3. 下载

- **黄区 Windows** → [用 PowerShell 安装](#5-黄区-windowspowershell)，无需手动下载。
- **红区内网 Linux x64（CentOS 7）** → 从 [CNB Releases](https://cnb.cool/jchanghong/bin/-/releases) 的 `omp` 发布下载 `omp-linux-x64`，传入红区后[配置启动命令](#4-红区内网-linuxc-shell--tcsh)。
- **外部 Linux / WSL** → [用 Bash 安装](#外部-linux--wslbash)。

## WeLink 使用指南

先在黄区 Windows 11 x64 电脑上登录 WeLink。按需创建下表中的个人专用群。**群里其他人发的消息也能触发任务，请勿使用工作群。**

| 想做什么 | 发到哪个群 | 去哪里看回答 |
|---|---|---|
| 在手机上继续黄区电脑的对话 | `yellowomp`，见下方「黄区双向聊天」 | 黄区终端，开启接管后也回群 |
| 把任务发到红区项目 | `redomp`，先开启黄区后台转发，再启动红区收件 | 只在红区终端查看 |

**黄区准备**。需设置环境变量 `WELINK_DB_KEY`。请联系作者获取配置脚本，脚本仅在本地运行，不联网。

首次使用时，先在专用群发一条「测试」，等电脑端显示后再启动。请避免同名群。如果旧群曾叫 `redomp`，即使已经改名，仍可能把旧群的消息转发到红区。遇到这种情况，请先联系作者确认，暂勿开启转发。

### 1. 黄区双向聊天（yellowomp）

1. 在黄区项目目录打开 PowerShell，运行 `omp --yellow-welink`。核对连接提示里的群名和群 ID。默认「WeLink 仅接收」，群消息会触发任务，回答只显示在电脑上。
2. 想在手机上看回答，先确认电脑能运行 `welink-cli`。在电脑的 OMP 输入框里输入 `/welink on`，看到「WeLink 接管中」后，在群里发 `/status`，核对项目目录。
3. 在群里发文字、图片或 PDF。比如发一张截图，紧接着发「请解释这条报错」。最后一条消息发出约 2 秒后，OMP 会一起处理。回复开头有 `【OMP】`，自己发消息时不要加这个前缀，否则消息会被忽略。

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

**接管开关只能在电脑上操作**。在 OMP 输入框输入 `/welink` 查看状态。

- 接管期间，电脑仍可中断任务、确认权限。此时完成的任务都会回群，包括接管前在电脑上发起的任务。
- 输入 `/welink off` 恢复电脑输入并停止回群。**群消息仍会触发任务**，要停止接收，请退出这个 OMP 会话。

### 2. 黄区后台转发（redomp）

要把任务发往红区，先确认黄区电脑上的 GreeneTrans 客户端可以正常上传。在 PowerShell 运行以下命令，确认转发服务正在运行。

```powershell
omp yellow-welink start
omp yellow-welink status
```

关闭 PowerShell 后仍会转发。连续发送多条消息时，最后一条消息到达约 5 秒后才开始上传。发附件时，先确认黄区 WeLink 已下载文件。

- 查看进度用 `omp yellow-welink status`。若上传失败，查看「当前错误」。显示「上传成功」后，还需在红区确认结果。
- 停止转发用 `omp yellow-welink stop`。停机期间收到的群消息不会补发。

### 3. 红区收件与执行（--welink）

按第 4 节启动 IDE 代理后，把示例路径换成你的个人 NFS 目录，在红区项目目录执行以下命令。

```tcsh
setenv OMP_OFFLINE 1
setenv OMP_CONFIG_ROOT "/tmpdata/your-account/omp-data"
omp --welink
```

终端底部出现「WeLink」后，在 `redomp` 群发「只回复 RED_OK」。看到红区 OMP 回答 `RED_OK` 就说明收件成功。**红区不会回群**，也不支持上面的七个群命令。

支持 Markdown、TXT、图片和 PDF。任务进行中收到的消息会补充到当前任务。退出红区 OMP 会停止收件，黄区转发需单独停止。

## 4. 红区内网 Linux（C Shell / tcsh）

**安装**。进入 `omp-linux-x64` 所在的个人目录。已有 `~/.tcshrc` 时，用它替换下文的 `~/.cshrc`。

```tcsh
chmod 755 ./omp-linux-x64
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

两行 `setenv` 可写入 `~/.cshrc`。更新时退出 OMP，在原目录替换文件并重新执行 `chmod 755 ./omp-linux-x64`，不用再添加别名。

红区无法使用公网搜索和在线更新。浏览器工具与普通模式一样按配置使用，可用于访问内网服务；需要查看内网页面时，也可以直接把链接发给 OMP。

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

如果要使用 Ascend 模型，请先设置 Windows 用户环境变量 `ASCEND_API_KEY`。如果要使用 CodeAgent，启动 OMP 后输入 `/login`，选择 **CodeAgent**，输入工号并确认，再用 `/model` 选择 `codeagent/deepseek-v4.1-flash-1017`。
**启动**。重开终端，进入项目目录。

```powershell
omp --version
omp
```

**更新**。在 PowerShell 里用 `omp update --check` 检查版本。更新前退出其他 OMP 会话。如果开启了 WeLink 后台转发，先用 `omp yellow-welink stop` 停止转发，再运行 `omp update`。更新后按需重新开启转发。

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

### 内置的开源项目和第三方插件

OMP 独立版已内置以下项目和插件。

| 项目 | 内置功能 | 常用入口 |
|---|---|---|
| **OpenSpec** | 需求规格、任务清单、变更验证与归档，支持小改动的精简流程 | `/skill:openspec-propose` 起草变更 |
| **Superpowers** | 头脑风暴、开发计划、测试驱动开发、系统排错和代码审查 | `/skill:brainstorming` 梳理思路 |
| **OpenWiki** | 项目知识库生成、问答、增量更新和本地浏览 | `/skill:openwiki` 项目知识库 |
| **Developer Test Agent（第三方插件）** | 为 Python、Java、C/C++ 和 Go 生成或修复单元测试，检查覆盖率和断言 | `/dt` 单元测试 |
| **TermDraw** | 在终端绘制字符图并插入对话草稿 | `/termdraw` 字符画 |
| **pi-sketch** | 中文离线画板，支持手绘、粘贴截图和标注 | `/sketch` 画板 |

### 同名技能会用哪一个？

输入 `/skill:` 查看可用技能。同名技能只显示一个，即使内容不同，也按以下顺序使用第一个找到的版本：

1. OMP 自带的技能
2. 项目里的 `.omp/skills/`（从当前目录向上查找，离得近的优先）
3. 当前工作环境的 `~/.omp/profiles/<环境名>/agent/skills/`
4. 所有工作环境共用的 `~/.omp/agent/skills/`
5. Codex 的 `.codex/skills/`
6. 其他来源，例如 Claude Code 和 `.agents/skills/`

想让所有工作环境都能用某个技能，把它放在 `~/.omp/agent/skills/`（`~` 表示用户主目录）。例如，运行 `omp --profile work` 后，共用技能仍然可用。如果 `~/.omp/profiles/work/agent/skills/` 里也有同名技能，且内置和项目中都没有，OMP 就用 `work` 里的版本。其他工作环境不受影响。

### 相比上游新增的功能

| 场景 | 可以做什么 |
|---|---|
| [WeLink 手机操作](#welink-使用指南) | 在电脑上开启接管后，可用手机继续黄区对话、切换项目。也可以通过另一个群把消息和附件单向转发到红区执行。 |
| 内网实时协作 | 用 `/collab2 1234` 开房，同事用 `/collab2 join 1234` 加入后可查看对话、补充消息。来宾用 `/leave` 离开，主持人用 `/collab2 stop` 关房。仅限可信内网，请保管好房号。 |
| 需求与方案 | 用 `/requirements` 逐步明确场景和验收标准，确认后保存需求稿。用 `/solution` 把需求拆成方案，列出依赖关系。 |
| 快速查证 | 内置只读助手 `scan`，可以查找项目证据，列出已确认和仍待核实的内容，不改文件。 |
| 多助手分工 | `/team` 让多个助手分工调查、修改、审查和测试。过程中可以调整方向、追加或取消任务。 |
| 自动推进目标 | `/goal-autopilot` 让 OMP 在一轮结束后继续推进未完成的目标。续跑过程在对话中可见，可随时暂停。 |
| 独立验收 | 在 Team 或 Vibe 主会话里用 `/task-goal set` 写明目标和验收条件。独立助手核对最终答复中的交付证据，有缺项就要求继续处理。 |
| 目标排队 | 例如，当前目标进行中时，输入 `/goal-queue 补充使用说明`，OMP 会等当前目标完成后再写说明。单独输入 `/goal-queue` 查看队列。 |
| 循环任务 | `/loopn` 可以轮流重复多条指令，例如交替检查和复核，按 `Esc` 停止。 |
| 调整并行任务数 | `/maxconcurrency` 可查看或临时调整当前会话同时工作的助手数量，不影响其他会话。 |
| 精简模式 | `omp --pi` 只保留读写文件、执行命令、分派任务和等待结果等基础能力。 |
| 限制上下文和单次请求 | 例如用 `omp --max-context 200k` 启动。主、子助手的上下文最多为 200,000 token，每次请求的图文共用 100,000 字节预算。不会修改原图。 |
| 终端显示 | 按 `Ctrl+Shift+O` 在四种显示模式间切换。可以只看对话，也可以查看任务进度、文件改动或完整操作记录。 |
| 个人工作流 | 内置需求追问、模块和接口设计、按依赖顺序运行 C Shell 脚本并核对日志的技能。 |

### 对上游已有功能的改进

- **安装与启动**。Windows 和 Linux x64 提供独立版，默认跳过设置向导。红区适配 CentOS 7 和旧终端，支持读取内网页面、查询公司知识库和用 `/jchime` 排查中文输入问题。
- **模型选择**。红区可复用已有的 Claude 登录配置调用公司模型。黄区 Windows 可选 CodeAgent 和 Ascend。使用 CodeAgent 时，在 `/login` 中选择 **CodeAgent** 并输入工号；使用 Ascend 需设置 `ASCEND_API_KEY`。OpenCode Go 用户可用 `omp updateocg` 筛选免费和可用次数较多的模型。
- **多个工作环境**。用 `omp --profile work` 单独保存工作设置和对话，同时共用已有的模型登录。注销共享账号会影响其他配置。
- **多语言记忆**。选择 Mnemopi 记忆后，默认支持跨语言检索，例如用中文找回英文记录。
- **切换项目分支**。`/wt` 优先复用已有工作目录。切换时，未提交的改动留在原目录，不会随对话一起搬走。
- **Vibe 分工**。主助手负责拆分任务、分派工作、汇总结果和验收。打开子助手的对话可以查看完整任务和最终回复。

## 7. 常用快捷键和命令

### 第一次对话

在项目目录启动 OMP。已有可用模型时，直接在输入框里提问。需要选择模型时输入 `/model`。如果服务支持账号登录，可先用 `/login` 登录。

**试试这个问题**

> 请用中文介绍这个项目的用途，告诉我应该先读哪个文件。先不要修改文件。

想让 OMP 看某个文件，输入 `@` 后选择文件，再写下问题。发送前请检查有没有密码或密钥。

如果希望 OMP 在写文件或运行命令前先征求同意，启动时用 `omp --approval-mode always-ask` 代替 `omp`。

### 消息输入与编辑

| 想做什么 | 怎么操作 |
|---|---|
| 换行，继续写下一段 | `Alt+Enter` 或 `Shift+Enter` |
| 粘贴截图 | `Ctrl+V`。Windows 下没反应时试试 `Alt+V` |
| 找回误清空的草稿 | 用 `Ctrl+C` 清空后按 `↑` 找回。退出 OMP 后无法找回已清空的草稿 |
| 搜索自己以前发过的问题 | `Ctrl+R` |
| 搜索当前对话里的问题和回答 | 全屏模式下按 `Alt+/`，按 `Enter` 找下一处 |
| 用外部编辑器写长消息 | 已设置默认编辑器时按 `Ctrl+G` |

### 任务控制与模型

| 想做什么 | 怎么操作 |
|---|---|
| 中断当前任务 | `Esc` |
| 重试上一次失败的回答 | `F5` 或 `Alt+R` |
| 等当前任务完成后再发送 | 写好消息后按 `Ctrl+Q`。**出现审批提示时，这个键会批准操作** |
| 取回还在排队的消息，修改后再发 | `Alt+↑` 或 `Shift+↑` |
| 临时切换模型 | `Ctrl+T` |
| 调整思考等级 | `Alt+E` |
| 切换计划模式 | `Shift+Tab` |
| 展开或收起本轮文件改动 | 默认紧凑模式下按 `Ctrl+O`，查看完整操作记录用 `/display detailed` |

### 网络会拦截大请求时怎么办？

1. 用 `omp --max-context 200k` 启动。`200k` 决定模型一次能记住多少内容，不会把单次上传预算提高到 200 KB。不带这个参数启动时，不启用这套限制。
2. 输入 `/models`，打开 **Roles**，选择 **COMPRESS**，指定一个可以接收这些资料的模型。它负责提炼过大的内容，不会取代主模型。要全程使用免费模型，主模型和压缩模型都选 `jch/free`。未配置或模型不可用时，OMP 会在本地缩减内容，可能丢失细节。
3. 照常提问。HTTP 按实际上传正文检查。WebSocket 会尽量只发新增内容；开启了压缩或无法确定是否压缩时，不猜压缩后的大小，先直接发送，被拦截后再提炼新增内容。确定没有压缩且超限时先缩减再发。需要重发完整历史且原文超限时改用 HTTP，正式压缩上下文成功后才重新尝试 WebSocket。

例如，主模型选平时用的快速模型，**COMPRESS** 选公司内网的大上下文模型。正常提问只用快速模型。如果一份大日志发不出去，公司模型只负责提炼日志，仍由快速模型分析、执行操作并回答。摘要会增加等待时间，也可能遗漏细节；原始会话记录不变。若主模型是 `jch/free`，摘要也只能用免费模型。

用 `/session` 查看最近一次请求。HTTP 看上传大小；WebSocket 显示的是压缩前的消息大小，超过 100,000 字节不等于实际传输了这么多。图片需要所选服务有可用的看图模型。

### 会话与历史记录

| 想做什么 | 怎么操作 |
|---|---|
| 开始新对话，保留旧对话 | `/new` |
| 重新打开 OMP 时接着上次聊 | 在终端运行 `omp --continue` |
| 查找历史对话 | `/resume` 默认显示当前项目，按 `Tab` 查看所有项目 |
| 给对话改名 | 例如 `/rename 登录问题排查` |
| 回到之前的对话位置 | 清空输入框后连按两次 `Esc`，选错可用 `Undo` 撤销 |
| 查看或切换对话分支 | `/tree` |
| 保留原对话，另试一种方案 | `/fork` 复制当前对话，在副本里继续聊 |
| 复制对话中的文字或代码 | `/copy` |
| 把对话保存为本地网页 | `/export`。分享前请检查是否包含敏感信息 |
| 查看当前对话占用了多少上下文 | `/context` |
| 对话太长，保留重点继续聊 | 等任务结束后输入 `/compact` |
| 让模型从头开始，保留当前会话的历史记录 | `/clear` |
| 删除当前对话及其附件 | `/delete`。只想另开对话时请用 `/new` |

### 设置与常见问题

| 想做什么 | 怎么操作 |
|---|---|
| 查看当前快捷键 | `/hotkeys` |
| 打开设置 | `/settings` |
| 终端显示错乱时重新绘制界面 | `Alt+L` |
| 重启 OMP | `/restart` |
| 查看使用量统计 | 在终端运行 `omp stats` |
