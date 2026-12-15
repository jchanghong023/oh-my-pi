# OMP 新手使用指南

第一次使用 OMP？从[下载](#3-下载)开始，按你的电脑环境安装。想用手机操作 OMP，请看 [WeLink 使用指南](#welink-使用指南)。日常操作可查阅[常用快捷键和内置命令](#7-上游常用快捷键和内置命令)。

## 1. 与上游的差异和贡献

本 Fork 的 `main` 相对上游 `main` 的领先/落后提交数以 `git rev-list --left-right --count upstream/main...HEAD` 为准（左侧是仅上游、右侧是仅本 Fork 的提交数，随同步变化，不在此固定计数）。`jchanghong023` 向上游提交的 PR 数同样以远端记录为准。

## 2. 项目哲学

黄区 Windows 和红区内网 Linux 共用同一套 OMP，无需手写配置文件。

## 3. 下载

从 [CNB Releases](https://cnb.cool/jchanghong/bin/-/releases) 的 `omp` 发布下载独立版。

- **黄区 Windows x64**（PowerShell）下载 `omp-windows-x64.exe`，也可按第 5 节一键安装。
- **红区内网 Linux x64**（CentOS 7，C Shell / tcsh）下载 `omp-linux-x64`，传入红区后按第 4 节配置别名。

## WeLink 使用指南

| 想做什么 | 发到哪个群 | 在哪里启动 | 到哪里看结果 |
|---|---|---|---|
| 用手机继续黄区电脑上的对话 | `yellowomp` | 黄区运行 `omp --yellow-welink` | 黄区终端，开启接管后也回群 |
| 把消息和附件发到红区项目 | `redomp` | 黄区运行 `omp yellow-welink start`，红区运行 `omp --welink` | 只在红区终端查看 |

**黄区准备**。在 Windows 11 x64 上登录 WeLink 桌面客户端，保持在线。按需准备对应的个人专用群，确保群名唯一。**群内所有成员发的消息都可能触发 OMP 执行任务**，请勿使用多人工作群。将本机 WeLink 历史库密钥设置为 Windows 用户环境变量 `WELINK_DB_KEY`，重新打开 PowerShell，运行 `[bool]$env:WELINK_DB_KEY`。显示 `True` 表示变量已设置，启动时 OMP 会验证密钥。不要把密钥发到群里。

### 1. 黄区双向聊天（yellowomp）

1. 在黄区项目目录打开 PowerShell，运行 `omp --yellow-welink`。看到「WeLink 已连接 yellowomp」后核对群 ID。默认「WeLink 仅接收」，手机和电脑都能提交任务，回答只显示在电脑上。
2. 想在手机上看回答，先确保电脑能运行 `welink-cli`，再在 **电脑 OMP 输入框**输入 `/welink on`。看到「WeLink 接管中」后，在群里单独发一条 `/status`，确认返回的模型和目录正确。
3. 在群里发文字、图片或 PDF，例如先发一张截图，再发「解释这条报错」。最后一条普通消息到达约 2 秒后，OMP 会合并提交。任务进行中发来的消息会补充到当前任务。最终回答带 `【OMP】` 前缀，长回答会分段。自己发指令时请勿加此前缀，否则会被忽略。

**接管期间的群命令**。每条命令单独发一条纯文字消息，不带附件。OMP 直接处理，不调用模型。只有 `/move` 接受参数。

| 群里发送 | 用途 |
|---|---|
| `/help` | 查看这七个命令 |
| `/pwd` | 查看当前工作目录 |
| `/list` | 按最近使用时间列出聊过的项目目录和编号 |
| `/move 3` | 切换到最近一次列表中的第 3 个目录，保留当前对话。只接受正整数编号，不能直接发路径 |
| `/status` | 查看模型、目录和任务状态 |
| `/stop` | 中断当前主任务。若正在等待后台任务，只停止等待，后台任务继续运行 |
| `/new` | 在当前目录新建会话，保持接管 |

切换项目时，先发 `/list`，等收到列表再发 `/move 3`，把 3 换成目标编号。想从空白对话开始，再发 `/new`。任务忙碌或消息待提交时，请等空闲后再切换目录或新建会话。重新接管后需要重新获取列表。

**回到电脑操作**。接管时电脑暂停提交文字和图片，仍可中断任务、确认权限。只在电脑 OMP 输入框用 `/welink` 查看状态，用 `/welink off` 恢复本地输入并停止回群。是否回群取决于任务完成时的开关，开启接管前在电脑上发起的任务也可能回群。

**关闭接管后仍会执行群消息**。要停止监听，请退出这个 OMP 会话。下次启动默认仅接收。WeLink 断线时收发暂停，原账号和群恢复后继续监听，断线期间的回答不会补发。

### 2. 黄区后台转发（redomp）

要把任务发往红区，先确认黄区电脑上的 GreeneTrans 客户端可以正常上传。在 PowerShell 运行以下命令，确认服务已启动、群名为 `redomp`。

```powershell
omp yellow-welink start
omp yellow-welink status
```

服务在后台运行，关闭终端后仍会转发。启动后发到 `redomp` 的新消息会在最后一条到达约 5 秒后合成 `omp_welink.zip` 上传。发附件时请确认黄区 WeLink 已下载文件，否则可能显示「未取到本地文件」。

用 `omp yellow-welink status` 查看待发数量、最近上传时间和结果。上传失败会自动重试。**上传成功只表示黄区已上传**，请按下一步在红区确认执行结果。

用 `omp yellow-welink stop` 停止转发。重启后会继续处理停机前的待发消息，停机期间发到群里的消息不会补传。转发和黄区双向聊天可以同时运行，每台电脑各限一个实例。

### 3. 红区收件与执行（--welink）

先按第 4 节配置红区环境并启动 IDE 代理，确认当前账号已有可用的 GreenTrans 配置 `~/.getsconfig`。在红区项目目录用以下 C Shell 命令代替普通的 `omp` 启动命令。仅加 `--offline` 无法启用收件。

```tcsh
setenv OMP_OFFLINE 1
omp --welink
```

终端底部出现「WeLink」后，在 `redomp` 群发「只回复 RED_OK」。等黄区上传完成，红区约每 3 秒检查一次新包。看到红区主会话回复 `RED_OK` 即可确认整条链路正常。**红区不会回群**，也不支持上面的七个群命令。

红区会把包内的 Markdown、TXT、图片和 PDF 合成一条消息自动执行，忽略其他格式。主会话忙时，消息会补充到当前任务。网络中断会自动重试，已保存但尚未投递的消息会在下次启用收件时继续处理。退出红区 OMP 即停止收件，黄区后台转发需要单独停止。

## 4. 红区内网 Linux（C Shell / tcsh）

**安装**。进入 `omp-linux-x64` 所在的个人目录。已有 `~/.tcshrc` 时，用它替换下文的 `~/.cshrc`。

请勿在共享目录使用 `777`，其他用户也能改写程序。

```tcsh
chmod 777 ./omp-linux-x64
echo "alias omp '$cwd/omp-linux-x64'" >> ~/.cshrc
source ~/.cshrc
omp --version
```

**启动**。替换个人 NFS 路径和项目目录，等 `ide agent` 就绪后执行最后两行。

```tcsh
setenv OMP_OFFLINE 1
setenv OMP_CONFIG_ROOT "/tmpdata/your-account/omp-data"
ma dmas_ide
ide agent
cd /path/to/project
omp
```

两行 `setenv` 可写入 `~/.cshrc`。更新时只需替换文件并重新执行 `chmod 777 ./omp-linux-x64`。

### 环境变量与数据

- `OMP_CONFIG_ROOT`：在个人 NFS 目录中持久存放配置、凭据和会话；不要存到配额较小的 home。见[内网存储约束](intranet-environment.md#存储约束硬性)。
- 红区 Linux 默认将缓存、运行日志和统计放在 `/dev/shm/omp-<UID>`，避免写入网络盘。
- `OMP_LOG_LEVEL`：内网模式默认只记录警告和错误。排障时，在 tcsh 中运行 `env OMP_LOG_LEVEL=info omp` 启动 OMP；需要更详细的日志时，把 `info` 换成 `debug`。设置仅对本次启动生效。

`OMP_OFFLINE=1` 启用公司内网模式，关闭 Web Search、Browser、`omp update`（含 `--check`）和公网凭据刷新。可以让 Agent 用 `read` 读取可达的内网 HTTP(S) 地址，`fetch.enabled` 默认开启，并遵循你的显式设置。`--offline` 只覆盖本次运行的模型离线设置，不能替代 `OMP_OFFLINE=1`。

红区默认关闭终端程序状态通知（OSC 7501），防止不兼容的终端把 `7501…state=working…` 显示成输入。旧版或曾手动开启时，可运行 `omp config set terminal.programStatus false`，然后重启 OMP。

## 5. 黄区 Windows（PowerShell）

按 PowerShell 版本选择一段执行。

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

**更新**。用 `omp update --check` 检查版本，用 `omp update` 安装更新。

- Windows 更新前先退出 OMP，避免安装器提示强制结束进程。
- `OMP_CONFIG_ROOT`：可选，指定持久数据目录。
- `ASCEND_API_KEY`：仅使用 Ascend 时设置。

已下载源码时，可在源码目录运行 `.\scripts\install.ps1 -Binary`，指定发布标签加 `-Ref <tag>`。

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

安装后重开终端，运行 `omp --version` 验证。若找不到 `omp`，按安装器提示设置 PATH。

## 嵌入 OMP（Windows / Linux）

下载并解压 `omp-sdk-win32-x64.zip`（AVX2）或 `omp-sdk-linux-x64.zip`（glibc 2.17），使用 `omp-sdk.json` 指定的 Bun 版本。

```text
bun scripts/compile-sdk-host.ts <entry.ts> <output>
```

Windows 的输出文件名以 `.exe` 结尾。

## 6. 本 Fork 的主要功能

以下按使用场景列出功能和默认行为，完整需求以 [OpenSpec 规格](../openspec/specs/) 为准。

### 启动与配置

- **启动方式**：默认跳过设置向导，仍可手动打开。用 `omp --profile work` 隔离配置和会话。
- **精简模式**：`omp --pi` 的主会话只提供 `read`、`bash`、`edit`、`write`、`task`、`wait`。未声明工具的子代理默认只有前四项，仍受设置和审批限制。
- **模型选择**：内网可复用有效的 Claude 配置调用公司模型，未指定角色模型时使用可用的公司默认模型。普通模式下，Windows 用户可手动选择 CodeAgent（读取当前用户注册表凭据），或设置 `ASCEND_API_KEY` 使用 Ascend。见[模型配置](../openspec/specs/model-providers/spec.md)。
- **内网服务**：自动发现内置 `knowledge` 知识服务，停用公共 Spotlight 端点，保留显式配置的自定义网关。
- **密钥保护**：粘贴内容默认按普通文本进入草稿。需要检测密钥时，将 `secrets.enabled` 设为 `auto` 或 `on`。

### 终端显示与输入

- **启动提速与红区 NFS 优化**：在上游已经很快的基础上继续减少启动等待，并针对红区 NFS 优化交互响应。
- **终端界面与四种显示模式**：设置、模型选择、授权提示和状态栏等使用英文；欢迎区的使用提示、「提示：」、「新功能」和字体提醒保留中文。用户消息、模型回复和工具输出按原文显示。`/display clean` 专注聊天；`/display compact`（默认）显示模型与 Agent 活动、最近工具的单行摘要，以及本轮连续编辑的文件差异；`/display concise` 精简显示工具活动；`/display detailed` 查看完整工具记录。
- **紧凑模式**：按 `Ctrl+Shift+O` 循环切换显示模式。紧凑模式在输入框上方最多显示六行状态，其中工具内容最多四行；收到思考摘要后才显示并更新摘要行。
- **外观与用量**：输入框默认圆角，可在设置中调整边框。底栏显示 Git、模型、子代理、速度、缓存和上下文信息。默认在每轮结束时显示用时、用量和费用。在设置中用 `Usage Lines` 开关用量行，用 `Usage Items` 选择显示项；如需查看从提交到每次模型请求的累计用时，勾选 `Request delta`（Δ）。见[终端交互](../openspec/specs/terminal-interaction/spec.md)。
- **旧终端兼容**：内网 Unicode 预设简化部分图标，显式主题优先。默认不在标题中显示会话状态，也不在重新规划时自动改标题，仍可手动改名。
- **扩展管理**：在 `/extensions` 禁用扩展会隐藏它的编辑器组件，重新启用时恢复。使用旧 TUI 组件 API 的扩展需要按 [TUI 迁移指南](../docs/extensions.md#migrating-from-pi-tui) 更新；日常终端命令不需要迁移。
- **内网群聊**：仅在可信隔离内网的 Windows 或 CentOS 7 终端使用。用 `/collab2 1234` 开房，来宾用 `/collab2 join 1234` 免登录查看对话并发送消息。双方须连接同一服务器，内网模式默认 `10.239.93.104:9333`，否则为 `127.0.0.1:9333`。来宾用 `/leave` 返回，主持人用 `/collab2 stop` 关房；主持人换会话、退出或断线后房号失效。
- **危险操作确认**：用 `omp --approval-mode always-ask` 启动，默认对写入和执行请求确认。
- **中文语音输入**：用 `omp setup speech` 选择支持中文的模型，例如 Whisper Base，并将 `stt.language` 设为 `zh`。
- **LSP 按需启用**：默认关闭；有可用语言服务器时，用 `omp config set lsp.enabled true` 开启定义、引用和诊断查询。

### 内置开源工具与技能

- **OpenSpec**：请 Agent 初始化项目，用 `/skill:openspec-propose` 起草变更，无需另装 OpenSpec 或 Node.js。探索后可选 `fast` 流程，只写规格差异和 `tasks.md`，验证后归档。
- **需求与方案**：`/requirements` 通过访谈和只读查证整理需求，确认后保存到 `docs/areq/<ir-id>/requirements.md`。用 `/solution` 从需求稿拆分方案。见[需求与方案流程](../openspec/specs/restricted-document-planning/spec.md)。
- **项目 Wiki**：启用 JS Eval 后可生成和查询 OpenWiki，也可加载 `/skill:openwiki`。用 `omp openwiki visualize` 在本机浏览或静态导出。见[OpenWiki](../openspec/specs/openwiki/spec.md)。
- **Superpowers**：内置开源开发工作流，用 `/skill:brainstorming` 梳理方案。
- **测试插件（Developer Test Agent）**：用 `/dt` 生成或修复 Python、Java、C/C++ 和 Go 单元测试。
- **复用技能**：自动发现项目 `.codex/skills/` 和 Claude Code 用户目录中的技能，同一来源优先使用项目技能。
- **串行脚本**：内网 Team 会话用 `/skill:jch-run-csh-serial` 按依赖顺序执行 C Shell 脚本并核对业务日志。见[内置工作流](../openspec/specs/bundled-workflows/spec.md)。
- **内置记忆**：使用 Mnemopi 本地记忆时，本 Fork 的 `mnemopi.embeddingVariant` 默认是 `multilingual`，可跨语言检索记忆；[上游记忆参考](../docs/mnemosyne-memory-backend.md)中的 `en` 不是本 Fork 的默认值。红区启用记忆且公司认证有效时，可复用公司向量模型；显式向量配置仍优先。

### 多代理与目标

- **[Team](../openspec/specs/specialist-team-mode/spec.md)**：输入 `/team <需求>` 让多个代理分工调查、修改和验收。可追加、纠正或取消任务，仍有工作时退出需确认。
- **[Goal Autopilot](../openspec/specs/spec-driven-orchestration/spec.md)**：`/goal-autopilot` 沿用 `/goal` 的参数，自动续跑前等待 10 秒，续跑消息在会话中可见。目标进行期间关闭 `ask`。
- **[Task Goal](../openspec/specs/session-task-goal/spec.md)**：`/task-goal` 仅限 Team/Vibe 主会话，与计划模式互斥。进行期间关闭 `ask`，暂停或完成后恢复原工具选择。独立验收首次通过即完成，不再安排额外复核。
- **[目标队列](../openspec/specs/goal-queue/spec.md)**：在终端主会话用 `/goal-queue <目标>` 为上述目标或 `/goal` 追加后续目标。当前目标完成收尾且主代理空闲后按顺序启动。无参数查看队列，`clear` 清空等待项，`retry` 重试启动失败的队首。队列不随会话保存。
- **后台任务**：每个主会话默认最多同时运行 32 个任务（含派生任务），可调低上限。未设置 `task.eager` 时，是否主动委派遵循模型策略，不区分内外网。展开任务卡可查看实际用时和退出码。
- **待办清单**：按现有任务的完整标题更新，找不到时先查看清单。追加或移除任务可保留其他任务的完成状态，重新初始化会重置清单。
- **子代理并发**：`/maxconcurrency` 查看上限（默认 32），`/maxconcurrency 100` 临时调到 100，支持 1～100 的整数。后台任务共用名额，其他任务也会占用；调高时会按需扩大当前会话的后台额度。`/maxconcurrency reset`、新建或切换会话后恢复原配置。
- **同目录实例通信**：默认允许同目录的其他 OMP 实例读取子代理输出并向其发消息；不需要时运行 `omp config set task.crossInstance false`。

### 个人内置技能与命令

- **需求与设计**：`/skill:jch-grill-me` 澄清需求，`/skill:jch-codebase-design` 设计模块与接口。
- **字符画**：用 `/termdraw` 打开全屏字符画布。按 `Enter` 或 `Ctrl+S` 插入草稿但不发送，按 `Ctrl+Q` 或 `Ctrl+C` 取消。同名插件命令已启用时优先使用插件。
- **画布**：用 `/sketch` 手绘或贴图标注。压缩期间排队的带图命令也只在本地打开画布，不会把图片发给模型。附件加入草稿前可按 Esc 取消；PNG 成功加入后，由你手动发送。
- **切换工作树**：`/wt <分支>` 优先复用已有工作树；默认在源工作树旁新建，不搬动或清理未提交的改动。
- **读取网页**：读取单个内网链接可用 `omp read <URL>`。
- **循环与输入法**：`/loopn "检查" "复核"` 等每轮后台工作结束再轮换提示词，按 `Esc`、再次调用或遇到错误时停止。`/jchime` 排查 Linux IBus/X11 中文输入问题。见[个人命令](../openspec/specs/personal-commands/spec.md)。

### 运行、更新与排障

- **[运行设置](../openspec/specs/fork-runtime/spec.md)**：仅在实际使用 Python Eval 时检查 Python。单次 JS Eval 调用失败不清空内核状态。AI 辅助提交（含 `/commit` 和 Eval 提交入口）默认关闭，可在设置中开启。
- **代理与证书**：Windows 主进程可使用系统静态代理并直连内网站点，显式代理优先。HTTPS 默认按策略放宽证书校验，显式 TLS/Git 设置优先。独立版安装和更新跳过证书校验，仍检查文件完整性。
- **[安装与更新](../openspec/specs/standalone-distribution/spec.md)**：独立版无需预装 Bun，启动时不自动检查更新。普通模式下可按第 5 节手动更新。安装失败时直接显示错误；常规运行日志可追踪同一次操作，隐藏凭据和请求正文。
- **[源码构建与发布](../openspec/specs/fork-release-tooling/spec.md)**：`bun run cnb` 发布 CNB 资产，`bun run pack:sdk` 打包 SDK 和校验和。

## 7. 上游常用快捷键和内置命令

快捷键按本 Fork 的默认绑定列出。

- `Esc`：中断当前任务。已有排队消息时，排队消息回到输入框。
- `Esc Esc`：输入框为空时打开对话回退面板。选定回退点会在当前会话内回退，并把原路径保留为同一会话文件的分支；`Undo` 可回到回退前。
- `Ctrl+T`：临时切换当前会话的模型。
- `Shift+Tab`：切换计划模式。输入框聚焦且 `@` 补全未输入搜索词时（包括只输入分类前缀），优先反向轮换补全分类，不切换计划模式。
- `Ctrl+O`：展开或收起改动或工具详情。
- `Ctrl+Q`：将后续消息加入队列。
- `Ctrl+R`：搜索历史提示词；启用 Vim 编辑模式时，普通模式下用于重做，搜索历史用 `/` 或 `?`。
- `Alt+E`：切换模型的思考等级。
- `← ←`：输入框为空时连按两次左方向键，打开子代理面板；在子代理视图中返回主会话。
- `@`：搜索并引用项目文件。
- `/new`：新建会话。
- `/delete`：删除当前会话的历史记录及其附件，并开启新会话。
- `/resume`：恢复当前目录及关联工作树的历史会话；不同目录即使共用同一个会话存储目录，也按记录的工作目录区分。
- `/tree`：查看并切换当前会话的分支。
- `/rename <标题>`：给当前会话改名。
- `/copy`：从对话中选择文字或代码复制；长会话默认只显示最近一段，按 `a` 加载完整历史。
