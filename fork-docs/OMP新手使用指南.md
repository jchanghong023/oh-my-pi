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

**只在可信网络中安装和更新。** 独立版安装器和更新命令会核对文件大小和 SHA-256 摘要，但获取发布信息时会跳过证书校验。如果文件和摘要同时被替换，校验无法识别。

默认使用 CNB 的 `jchanghong/bin` 仓库、`omp` 标签。要换用其他可信的公开发布，先在当前终端设置 `PI_UPDATE_REPOSITORY`，例如 PowerShell 用 `$env:PI_UPDATE_REPOSITORY = "组织/仓库@标签"`，Bash 用 `export PI_UPDATE_REPOSITORY="组织/仓库@标签"`。`PI_BUILD_URL` 不控制这两个安装脚本或 CNB 独立版更新。启动时不会自动检查更新，用 `omp update --check` 手动检查。

**卸载前请备份。** 默认卸载保留个人资料。确认清除或使用 `--purge`（PowerShell 为 `-Purge`）会删除列出的整个资料目录，包括其中另存的工作环境、会话和未提交的改动。不要依赖另一个终端里的 `OMP_CONFIG_ROOT` 设置保护这些子目录。

**卸载脚本也会尝试卸载 Bun 和 npm 安装的 OMP 全局包**，即使已经找到了独立版。想保留全局包时不要运行该脚本。Windows 遇到链接目录时会保留其中的资料，并提示路径。

## WeLink 使用指南

先在黄区 Windows 11 x64 电脑上登录 WeLink。按需创建下表中的个人专用群。**群里其他人发的消息也能触发任务，请勿使用工作群。**

| 想做什么 | 发到哪个群 | 去哪里看回答 |
|---|---|---|
| 在手机上继续黄区电脑的对话 | `yellowomp`，见下方「黄区双向聊天」 | 黄区终端，开启接管后也回群 |
| 把任务发到红区项目 | `redomp`，先开启黄区后台转发，再启动红区收件 | 只在红区终端查看 |

**黄区准备**。需设置环境变量 `WELINK_DB_KEY`。请联系作者获取配置脚本，脚本仅在本地运行，不联网。

首次使用或改名后，先在专用群发一条「测试」，等电脑端显示后再启动。OMP 用这台电脑上每个群最新一条聊天记录里的群名来选群：

- 黄区对话：群名必须是小写 `yellowomp`。有多个同名群时无法连接，请先给其他群改名。连接后核对群 ID。
- 红区转发：群名忽略大小写、空白、连字符 `-` 和下划线 `_` 后必须是 `redomp`，例如 `Red-OMP`、`red_omp` 和 `Red OMP` 都匹配。若有多个匹配群，启动时只选本机最新一条记录的编号最大的那个群。为避免转错群，请只保留一个匹配群。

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

支持 Markdown、TXT、图片和 PDF。扫描版 PDF 中没有文字的页面按图片处理，需要可用的识图模型。任务进行中收到的消息会补充到当前任务。退出红区 OMP 会停止收件，黄区转发需单独停止。

## 4. 红区内网 Linux（C Shell / tcsh）

**安装**。进入 `omp-linux-x64` 所在的个人目录。已有 `~/.tcshrc` 时，用它替换下文的 `~/.cshrc`。

```tcsh
chmod 755 ./omp-linux-x64
printf 'alias omp \047"%s/omp-linux-x64"\047\n' "$cwd" >> ~/.cshrc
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

等代理就绪，确认当前账号已有可用的 Claude 公司配置，再把下面的路径换成项目目录并启动 OMP。`omp --version` 只说明程序能运行，不代表已能调用公司模型。如果提示公司认证无效，请先更新 Claude `settings.json` 中 `env` 下的公司服务地址 `ANTHROPIC_BASE_URL` 和登录凭据 `ANTHROPIC_AUTH_TOKEN`，再退出并重新启动 OMP。不要把凭据发到聊天里。

```tcsh
cd /path/to/project
omp
```

两行 `setenv` 可写入 `~/.cshrc`。更新时退出 OMP，在原目录替换文件并重新执行 `chmod 755 ./omp-linux-x64`，不用再添加别名。

红区停用公网搜索和 OMP 主程序更新（`omp update`、`omp update --check`）。打开搜索设置或更换搜索服务也不能解除搜索限制。浏览器工具与普通模式一样按配置使用。开启网页读取后，可直接把内网链接发给 OMP；即使选择了远程阅读器，红区也只直接读取并在本地提取，不会把地址交给第三方阅读器。

本 Fork 完全不修改插件功能。红区也可以按上游方式安装插件，用 `omp update --plugins --check` 只检查插件更新，用 `omp update --plugins` 只更新插件。使用在线来源时，电脑需要能访问该来源。

需要运行 Python 时，红区默认先试预设的 Python 3.11，再找其他兼容版本。如果已设置 `python.interpreter`，则使用你指定的解释器。

## 5. 黄区 Windows（PowerShell）

Windows x64 独立版需要支持 x86-64-v3（包括 AVX2）的处理器。请在 PowerShell 里运行 `$PSVersionTable.PSVersion` 查看版本，选择对应的一段执行。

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

**登录模型服务**。使用 Ascend 时，输入 `/login`，选择 **Ascend** 并输入 API Key，再用 `/model` 选择 Ascend 型号。使用 CodeAgent 时，在 `/login` 里选择 **CodeAgent**，输入工号并确认，再用 `/model` 选择共享中心提供的型号。中心更换型号后，可在终端运行 `omp models refresh codeagent` 更新列表。

同一公司网关下的其他 CodeAgent 型号也能使用这个工号。换成其他网关地址后，OMP 不会自动发送已保存的工号。如果你使用账号共享服务，工号也能通过该服务在其他设备上使用。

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

### 内置 OpenSpec

输入 `/skill:openspec-propose` 起草变更。OMP 独立版自带 OpenSpec，可管理需求规格和任务清单、验证和归档变更，也支持小改动的精简流程。

### 同名技能会用哪一个？

输入 `/skill:` 查看可用技能。同名技能只显示一个，即使内容不同，也按以下顺序使用第一个找到的版本：

1. OMP 自带的技能
2. 项目里的 `.omp/skills/`（从当前目录向上查找，离得近的优先）
3. 当前工作环境的用户技能（默认是 `~/.omp/agent/skills/`，用 `omp --profile work` 启动时是 `~/.omp/profiles/work/agent/skills/`）
4. Codex 的 `.codex/skills/`
5. 其他来源，例如 Claude Code 和 `.agents/skills/`

Claude Code 的个人技能默认也参加查找。调用或用 `includeSkills` 筛选时，只写技能名，不能靠加来源前缀改选排在后面的同名版本。

### 相比上游新增的功能

| 场景 | 可以做什么 |
|---|---|
| [WeLink 手机操作](#welink-使用指南) | 在电脑上开启接管后，可用手机继续黄区对话、切换项目。也可以通过另一个群把消息和附件单向转发到红区执行。 |
| 需求与方案 | 用 `/requirements` 逐步明确场景和验收标准，确认后保存需求稿。用 `/solution` 把需求拆成方案，列出依赖关系。 |
| 快速查证 | 内置只读助手 `scan`，可以查找项目证据，列出已确认和仍待核实的内容，不改文件。 |
| 多助手分工 | `/team` 让多个助手分工调查、修改、审查和测试。过程中可以调整方向、追加或取消任务。 |
| 自动推进目标 | `/goal-autopilot` 让 OMP 在一轮结束后继续推进未完成的目标。续跑过程在对话中可见，可随时暂停。 |
| 独立验收 | 在 Team 或 Vibe 主会话里用 `/task-goal set` 写明目标和验收条件。独立助手核对最终答复中的交付证据，有缺项就要求继续处理。 |
| 目标排队 | 例如，当前目标进行中时，输入 `/goal-queue 补充使用说明`，OMP 会等当前目标完成后再写说明。单独输入 `/goal-queue` 查看队列。 |
| 循环任务 | `/loopn` 可以轮流重复多条指令，例如交替检查和复核，按 `Esc` 停止。 |
| 调整并行任务数 | `/maxconcurrency` 可查看或临时调整当前会话同时工作的助手数量，不影响其他会话。 |
| 精简模式 | `omp --pi` 保留读写文件、执行命令、分派任务和等待结果等基础能力。不能进入计划模式；输入 `/plan` 加任务只会提示并保留草稿，不会直接发送。 |
| 限制上下文和单次请求 | 使用 Codex 订阅通道时，用 `omp --max-context 200k` 启动。主、子助手按 200,000 token 安排输入和回答空间，每次请求的图文共用 100,000 字节预算。不会修改原图。Codex 不接受指定的输出上限，无法保证实际回答长度。 |
| 终端显示 | 按 `Ctrl+Shift+O` 切换显示模式：普通文本终端有四档；Tern 原生界面只有 `detailed`、`concise`、`clean` 三档，没有 `compact`。 |
| 个人工作流 | 内置需求追问、模块和接口设计、按依赖顺序运行 C Shell 脚本并核对日志的技能。 |

### 对上游已有功能的改进

- **安装与启动**。Windows 和 Linux x64 提供独立版，默认跳过设置向导。红区适配 CentOS 7 和旧终端，支持读取内网页面、查询公司知识库和用 `/jchime` 排查中文输入问题。
- **模型选择**。红区可复用已有的 Claude 登录配置调用公司模型。黄区 Windows 可用 `/login` 登录 CodeAgent 或 Ascend，再用 `/model` 选型号，见[黄区启动与登录步骤](#5-黄区-windowspowershell)。
- **多个工作环境**。用 `omp --profile work` 单独保存工作设置、本地模型登录和对话。
- **多语言记忆**。Mnemopi 本地默认支持跨语言检索，例如用中文找回英文记录。手动选择英文不是恢复默认。红区有可用的公司登录且未指定向量设置时，使用公司服务。
- **切换项目分支**。`/wt` 优先复用已有工作目录。切换时，未提交的改动留在原目录，不会随对话一起搬走。
- **Vibe 分工**。主助手负责拆分任务、分派工作、汇总结果和验收。子助手重名时会自动加编号。要跟进同一项任务，请打开实际显示的子助手名称，查看任务和最终回复。
- **顾问提醒**。启用顾问后，默认冷却期为主助手的 3 个步骤，工具调用后的继续处理也计入。冷却期间普通提醒不会打断任务，阻断级问题仍可打断。
- **工作树清理**。请为 OMP 单独留一个工作树管理目录，不要混放其他资料。`omp worktree list` 和 `omp worktree clear` 只扫描管理目录，不额外处理项目旁的工作树。清理前先备份：即使不加 `--all`，空目录、无法识别的目录和被判为残留的损坏工作树也可能被删除。

## 7. 常用快捷键和命令

### 第一次对话

在项目目录启动 OMP。已有可用模型时，直接在输入框里提问。需要选择模型时输入 `/model`。如果服务支持账号登录，可先用 `/login` 登录。

**试试这个问题**

> 请用中文介绍这个项目的用途，告诉我应该先读哪个文件。先不要修改文件。

想让 OMP 看某个文件，输入 `@` 后选择文件，再写下问题。发送前请检查有没有密码或密钥。

如果希望 OMP 在写文件或运行命令前先征求同意，启动时用 `omp --approval-mode always-ask` 代替 `omp`。

需要编辑时自动检查代码错误，可在 `/settings` 中开启语言服务器（LSP）。此功能默认关闭。

每轮回答下方默认只显示耗时（Turn time）。在 `/settings` 中选择 Request delta 后，最终回复才显示用量变化（Δ），中间调用工具时不显示这一项。

### 消息输入与编辑

| 想做什么 | 怎么操作 |
|---|---|
| 换行，继续写下一段 | `Alt+Enter` 或 `Shift+Enter` |
| 粘贴截图 | `Ctrl+V`。Windows 下没反应时试试 `Alt+V` |
| 找回误清空的草稿 | 用 `Ctrl+C` 清空后按 `↑` 找回。退出 OMP 后无法找回已清空的草稿 |
| 搜索自己以前发过的问题 | `Ctrl+R`。Vim 普通模式用 `/` 或 `?`，此时 `Ctrl+R` 是重做 |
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
| 调整思考等级 | `Alt+E`（macOS 也可用 `F6`） |
| 显示或隐藏思考正文 | `Alt+P` |
| 切换计划模式 | `Shift+Tab` |
| 展开或收起本轮文件改动 | 默认紧凑模式下按 `Ctrl+O`，查看完整操作记录用 `/display detailed` |

### 网络会拦截大请求时怎么办？

1. 用 `omp --max-context 200k` 启动。`200k` 决定模型一次能记住多少内容，不会把单次上传预算提高到 200 KB。不带这个参数启动时，不启用这套限制。
2. 输入 `/models`，打开 **Roles**，选择 **COMPRESS**，指定一个可以接收这些资料的模型。它负责提炼过大的内容，不会取代主模型。未配置或模型不可用时，OMP 会在本地缩减内容，可能丢失细节。
3. 用 Codex 订阅通道照常提问。WebSocket 会尽量只发新增内容。需要重发完整历史且原文超限时改用 HTTP，按实际上传正文检查。临时缩小后符合限制，就能重新用 WebSocket，不必等正式压缩。
4. 主助手或子助手的 Codex 请求报错时，OMP 先原样重试一次。仍失败时，能缩图就先缩图，需要提炼时用 **COMPRESS**，同一段历史只尝试提炼一次。缩减后仍失败，按已有设置尝试备用模型；没有可用备用时，逐步在本地缩小请求并间隔重试。服务恢复后会自动继续，不用重发或重启。等待时可以停止。

例如，主模型选 Codex，**COMPRESS** 选公司内网的大上下文模型。正常提问只用 Codex。如果一份大日志发不出去，公司模型只负责提炼日志，仍由 Codex 分析、执行操作并回答。摘要会增加等待时间，也可能遗漏细节；原始会话记录不变。

用 `/session` 查看最近一次请求。HTTP 看上传大小；WebSocket 显示的是压缩前的消息大小，超过 100,000 字节不等于实际传输了这么多。图片需要所选服务有可用的看图模型。

### 会话与历史记录

不要在两个终端同时编辑同一份会话。启动时如果后台协调服务不可用，OMP 无法保证跨进程互斥。已经获得写入保护后如果连接中断，OMP 会停止写入并报错；恢复保护前，请先保留尚未保存的内容。

| 想做什么 | 怎么操作 |
|---|---|
| 开始新对话，保留旧对话 | `/new`。如果正在使用工作模式，会先退出该模式并停止对应助手。用 `--no-session` 启动的旧对话无法找回。 |
| 重新打开 OMP 时接着上次聊 | 在终端运行 `omp --continue` |
| 查找历史对话 | `/resume` 默认显示当前项目，按 `Tab` 查看所有项目 |
| 给对话改名 | 例如 `/rename 登录问题排查` |
| 回到之前的对话位置 | 清空输入框后连按两次 `Esc`。选错时用 `/tree` 找回原分支 |
| 查看或切换对话分支 | `/tree`。选中以前的问题时，如果已有未发送的文字或图片，仍会切换历史位置，但会保留草稿，不把旧问题填入输入框。 |
| 保留原对话，另试一种方案 | `/fork` 复制当前对话，在副本里继续聊 |
| 复制对话中的文字或代码 | `/copy` |
| 查看当前对话占用了多少上下文 | `/context` |
| 对话太长，保留重点继续聊 | 等任务结束后输入 `/compact` |
| 让模型从头开始，保留当前会话的历史记录 | `/clear` |
| 删除当前对话及其附件 | `/delete`。在 `/vibe`、`/solution`、`/team` 或 `/requirements` 中删除已保存的对话时，确认后才会退出工作模式、停止助手，再删除对话并开启新对话。只想另开对话时请用 `/new`。 |

### 设置与常见问题

| 想做什么 | 怎么操作 |
|---|---|
| 查看当前快捷键 | `/hotkeys` |
| 打开设置 | `/settings` |
| 终端显示错乱时重新绘制界面 | `Alt+L` |
| 退出后重新打开 OMP | 输入 `/exit`，然后在终端运行 `omp --continue` 接着上次聊，或用 `omp --resume` 选择已保存的对话。本 Fork 没有内置 `/restart`。 |
| 查看使用量统计 | 在终端运行 `omp stats` |
| 管理以前保存的问题报告 | 本 Fork 不会自动记录或上报问题。用 `omp grievances` 查看历史报告，或显式运行 `omp grievances push` 手动上传；旧的 `dev.autoqa`、`PI_AUTO_QA` 只控制是否允许手动上传。 |
