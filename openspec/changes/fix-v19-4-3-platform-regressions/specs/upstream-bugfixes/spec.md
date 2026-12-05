## ADDED Requirements

**本轮复核（v19.4.4，`a9fcb2a51bc7`；仅源码对照，未重新运行验证）：** 保留本文件七项本地修复（`62df94d76d`）。上游未替代 PTY 启动失败时的程序名诊断、普通 Linux Bash 的 locale 回退、Windows direnv 路径列表处理或 Eval 并发发布时对完整匹配脚本的复用。`f1bfc3c6a3` 修正 Windows 重启时的 `--cwd` 转发，未解除静态帮助经 dotenv 提前加载原生 addon 的依赖。`b77d0c383c` 让 daemon 套接字权限错误立即返回，但仍未将客户端解析的绝对 `OMP_DAEMON_DIR` 传给子进程。远端 MCP HTTP GET 监听重连的修复不涉及本地租约；最后一个本地连接断开时仍需等待它触发的空闲服务停止，不能提前停止仍共享或在用的服务。

### Requirement: PTY 启动失败时指明可执行文件

PTY 启动失败时 MUST 报告未能启动的可执行文件并保留系统错误，不在新增的诊断上下文中包含命令参数。

#### Scenario: 不存在的可执行文件
- **WHEN** PTY 请求启动不存在的程序，且系统错误没有包含程序名
- **THEN** 失败消息仍指出该程序，且该启动失败不占用会话名。

##### 缺陷记录

- 基线：`95ebe3e61d`（v19.4.3）。
- 症状：中文 Windows 上失败消息只有系统错误，不能判断哪个程序没有启动。
- 根因：原生 PTY 把子进程创建错误原样返回，缺少启动目标。
- 本地修复：`crates/natives/src/pty.rs::run_pty_sync` 在既有错误上补充程序名，保留清理逻辑。
- 验证：Windows `bun run build:native` 后运行 `bun test ./.omp/tests/tui.test.ts --parallel=1 --timeout=30000 -t 'cleans up a failed executable launch and permits reusing its session name'`，1 通过。原 `missing.exe` 断言及会话名复用均未修改。
- 上游状态：未提交。
- 移除条件：上游提供等效诊断且原启动失败与会话名复用用例通过。

### Requirement: 本地 MCP 断开等待其不再共享的服务退出

显式断开最后一个本地 MCP 连接时，若本地服务已开始停止，断开 MUST 在该停止完成后返回。仍共享或正在执行工作的服务 MUST NOT 因此被提前终止。

#### Scenario: 最后一个本地连接断开
- **WHEN** 当前连接释放最后一份租约，且空闲服务随即开始停止
- **THEN** 断开等待服务退出，调用方可释放该服务的工作目录与文件。

##### 缺陷记录

- 基线：`95ebe3e61d`（v19.4.3）。
- 症状：`disconnectAll()` 已返回，但 Windows 上本地 MCP 子进程仍可能占用工作目录，清理报 `EBUSY`。
- 根因：`LocalMcpHost.release()` 与 `HostLink.close()` 未将已启动的停止操作传递给等待断开的调用方。
- 本地修复：`packages/coding-agent/src/mcp/{link.ts,host/contract.ts,host/local.ts}` 先交付断开，再等待最后一个本地租约实际触发的停止。
- 验证：Windows、CentOS 7 分别运行 `bun test ./test/mcp-manager-notification-listeners.test.ts ./test/mcp-host/local-host.test.ts ./test/mcp-host/integration-local.test.ts ./test/mcp-host/link-transport.test.ts --parallel=1 --timeout=30000`（`packages/coding-agent`），各 35 通过、0 失败。原 Windows 失败用例保留目录清理和通知断言。
- 上游状态：未提交。
- 移除条件：上游的本地断开等待服务退出，同时保留共享/在用服务的独立生命周期。

### Requirement: Windows 的静态 CLI 帮助不依赖原生 addon

Windows 上静态帮助 MUST 能在原生 addon 不可用时显示；读取启动 dotenv 不得为此触发 Windows 原生路径展开，也不得改变实际子进程的项目路径比较。

#### Scenario: 禁用 addon 显示帮助
- **WHEN** Windows 上 Bun 禁用 addons，并启动带 `--help` 的 CLI
- **THEN** CLI 正常显示帮助并退出，不因加载 addon 失败而退出。

##### 缺陷记录

- 基线：`95ebe3e61d`（v19.4.3）。
- 症状：`bun --no-addons … --help` 报无法加载 Windows 原生 addon；同一场景 `--version` 正常。
- 根因：启动阶段读取 profile dotenv 时，项目路径的 8.3 展开过早触发原生加载。
- 本地修复：`packages/utils/src/{dirs,dotenv-pin}.ts` 先使用可访问的 cwd 读取 dotenv，在实际需要比较子 Shell 的 dotenv 来源时才规范化路径。
- 验证：Windows、CentOS 7 的 `eval/process-entry-import.test.ts`、`cli-preset-flag.test.ts`、`profile-bootstrap.test.ts` 各 47 通过；`dirs.test.ts`、`procmgr.test.ts`、`env.test.ts` 分别 53、56 通过。原 `--no-addons --help` 用例未改。
- 上游状态：未提交。
- 移除条件：上游静态帮助与 profile 启动不再需要原生 addon，且子 Shell 仍能正确区分 dotenv 来源。

### Requirement: 普通 Linux Bash 不默认注入已知不可用的 locale

普通 Linux Agent Bash 没有显式 locale 时，若检测到 `C.UTF-8` 不可用，MUST 选用可用的 locale，不得把此选择应用到已有明确约定的内网 locale 或用户指定的 locale。

#### Scenario: CentOS 7 只有 en_US.utf8
- **WHEN** 普通 Linux Agent Bash 启动，主机没有 `C.UTF-8`，但装有 `en_US.utf8`
- **THEN** 子进程使用可用的 UTF-8 字符类别，排序类别保持 `C`，不会因 OMP 注入的 locale 在 stderr 输出启动告警。

##### 缺陷记录

- 基线：`95ebe3e61d`（v19.4.3）。
- 症状：CentOS 7 外部 shell 即使成功也打印 `setlocale` 警告，污染 stderr。
- 根因：普通 Linux 无条件注入 `LANG=LC_ALL=C.UTF-8`，但该名称在本机不可用。
- 本地修复：`packages/coding-agent/src/exec/non-interactive-env.ts` 缓存主机 locale 探测结果，优先保留 `C.UTF-8`，否则用可用的 UTF-8 字符类别或 `C`，保持明确指定的值与原内网规则。
- 验证：CentOS 7 的 `locale -a` 只含 `C`、`en_US.utf8`、`POSIX`。`bun test ./test/non-interactive-env.test.ts ./test/commit-selective-shell.test.ts --parallel=1 --timeout=30000`（`packages/coding-agent`）26 通过、0 失败，覆盖真实 `/bin/sh` 的空 stderr 和排序 locale，并通过原先被告警阻断的两条归因用例。
- 上游状态：未提交。
- 移除条件：上游能在缺少 `C.UTF-8` 的 Linux 保持有效默认 locale 与各调用方的既有优先级。

### Requirement: direnv 保留 Windows 路径列表的分隔和盘符

Windows 下 direnv 的 PATH 等路径列表 MUST 以 `;` 分隔，添加和移除操作不得把盘符冒号当作列表分隔符。Unix 的路径列表行为不变。

#### Scenario: 路径列表包含多个盘符
- **WHEN** `.envrc` 向 Windows 路径列表添加本项目目录和来自其他盘的目录，再移除匹配的旧目录
- **THEN** 每条路径保留完整盘符，匹配项被移除，其余项和顺序按原规则保留。

##### 缺陷记录

- 基线：`95ebe3e61d`（v19.4.3）。
- 症状：加载 `.envrc` 后，Windows PATH 项被冒号误接或拆开，命令可能无法查找。
- 根因：内置 direnv 标准库对 Windows 也用 `:` 分割和拼接路径列表。
- 本地修复：原生 direnv 标准库按平台处理路径列表，Windows 新增项保留原生分隔符；Unix 保持原行为。
- 验证：Windows 重建 addon 后 `bun test ./test/direnv.test.ts ./test/non-interactive-env.test.ts --parallel=1 --timeout=30000`（`packages/coding-agent`）48 通过、0 失败，包含未修改的原失败用例及跨盘 PATH、用户变量、MANPATH 的新增回归。CentOS 7 `test/direnv.test.ts` 30 通过、1 个 Windows 专用回归跳过。
- 上游状态：未提交。
- 移除条件：上游原生 Windows `.envrc` 保留各盘符和路径列表边界，跨盘用例通过。

### Requirement: daemon 客户端和子进程使用同一运行目录

客户端启动 daemon 时 MUST 使用同一个已解析的绝对运行目录连接客户端与 daemon，不能要求两者从各自 cwd 或 home 重新得出相同路径。

#### Scenario: 子进程的 cwd 或 home 不同
- **WHEN** OMP 客户端在启动 cwd 中计算出 daemon 运行目录，后台进程以不同的 cwd 或 home 启动
- **THEN** 后台进程监听客户端预期的端点，Bash 不因访问错误端点而等待启动超时。

##### 缺陷记录

- 基线：`95ebe3e61d`（v19.4.3）。
- 症状：Windows 上 Bash 在子代理运行和复活后各停滞约 10 秒；使用相对 `OMP_DAEMON_DIR` 也会遇到子进程切换 cwd 后的重解析差异。
- 根因：客户端在当前进程计算端点，但 `spawnDaemon` 未把其绝对运行目录传给子进程。
- 本地修复：`packages/coding-agent/src/daemon/client.ts::spawnDaemon` 向后台进程传递客户端已解析的绝对 `OMP_DAEMON_DIR`。
- 验证：Windows 诊断确认模型和复活正确到达 Bash，两次各等待约 10 秒；撤除全部诊断后，原 `test/task/parked-subagent-shell-release.test.ts` 1 通过，`test/daemon/client.test.ts` 和 `test/daemon/touch.test.ts` 10 通过。CentOS 7 同三文件 11 通过。以上均以 `--parallel=1 --timeout=30000` 运行。未单独对相对目录参数运行 CLI 用例。
- 上游状态：未提交。
- 移除条件：上游让 daemon 启动直接使用客户端解析的运行目录，原 Windows 复活和 daemon 专项均通过。

### Requirement: 并发 Eval 调用可以共享首次发布的文件跟踪脚本

并发启动的 Eval 调用 MUST 能使用同一套完整的内容哈希缓存脚本。若没有成功发布的匹配脚本，发布错误 MUST 继续报告。

#### Scenario: Windows 上两个 Eval 同时填充空缓存
- **WHEN** 同一会话的两次 Eval 同时准备文件跟踪，且缓存中还没有所需脚本
- **THEN** 一次发布的完整脚本可以供两个调用使用，两次 Eval 各自报告其子进程修改的文件。

##### 缺陷记录

- 基线：`95ebe3e61d`（v19.4.3）。
- 症状：两个 Eval 首次同时执行时，其中一个可能在脚本准备阶段失败，另一个等待共同条件直至超时。
- 根因：两次调用都发现内容哈希目录中的 `sitecustomize.py` 缺失，分别写临时文件；Windows 上后一次原子重命名在目标先被发布后报 `EPERM`。
- 本地修复：`packages/coding-agent/src/eval/touch-hook/stage.ts` 仅在 Windows 重命名报 `EPERM` 且目标文件内容与应发布脚本相同时复用目标；清理败方临时文件，不忽略目标不存在、内容不符或其他错误。
- 验证：Windows 私有 19.4.3 daemon 的冷缓存诊断修复前捕获 `rename …sitecustomize.py.<id>.tmp -> …sitecustomize.py: EPERM`。修复后同一诊断 4/4 通过，各自归因 `cell1.txt`、`cell2.txt`；私有 daemon 下原样运行 `bun test ./test/eval/file-changes.test.ts -t 'two overlapping cells' --parallel=1 --timeout=30000`，1 通过。CentOS 7 同一原用例 1 通过；`test/eval/touch-hook.test.ts` Windows 3 通过、14 跳过，CentOS 7 16 通过、1 跳过。共享的 19.4.1 daemon 未修改，其触碰端点缺失是单独的环境问题。
- 上游状态：未提交。
- 移除条件：上游在 Windows 并发发布内容哈希脚本时能安全复用已发布的完整文件，且继续报告真实的写入错误。

### Requirement: 非 Git 隔离目录的文本补丁跳过未变更条目

非 Git 隔离目录生成文本差异时，文件类型与内容均未改变的条目 MUST 不出现在差异中，即使修改时间不同。实际新增、删除或类型转换 MUST 继续生成可重放的补丁。

#### Scenario: 仅更新时间的文件与新增符号链接相邻
- **WHEN** 非 Git 隔离目录中的文本文件只改变修改时间，同时新增一个符号链接
- **THEN** 补丁不包含该文本文件的记录；应用补丁后原文件不变，新增条目为预期目标的符号链接。

##### 缺陷记录

- 基线：`a9fcb2a51bc7`（v19.4.4）。
- 症状：重放非 Git 隔离目录的补丁时，仅修改时间不同的普通文件可能让 `git apply` 误读下一条新增符号链接的补丁并拒绝应用。
- 根因：修改时间不同使文件进入内容对比；类型和文本内容相同的文件仍生成孤立的 `diff --git` 头，没有有效的补丁正文。
- 本地修复：`crates/iso/src/diff.rs::plain_change` 不返回类型和文本均相同的修改项，保持新增、删除、类型转换和二进制处理。
- 验证：CentOS 7 上，确定性时间差下的符号链接新增、删除、双向类型转换及空文件增删均经实际 `git apply` 验证通过。适配独立的 SIGHUP 测试夹具后，全量 nextest 8,364 通过、0 失败，见[验收记录](../../validation.md#centos-7-夹具适配后全量验收)。
- 上游状态：未提交。
- 移除条件：上游省略无内容及类型变化的文本条目，且可重放上述相邻变更和空文件增删。
