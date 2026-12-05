# v19.4.3 Windows / CentOS 7 故障归因

基线：fork `f93c82eedf`，上游 `95ebe3e61d`。原始全量日志为 `F:\Temp\User\omp-full-windows-all.log` 和 `F:\Temp\User\omp-full-centos-rebuild.log`；格式与静态门禁原先通过，两个全量测试均失败。CentOS 首轮的 19.4.1 原生插件已在复测前重建为 19.4.3。Windows 单例桶在 600 秒 watchdog 后退出 137，不能把未完成的用例算作通过。CentOS 第 75 桶没有可归因的具名失败：第一次进程退出 1，日志中的重跑为 140 通过、3 跳过、0 失败。

本地没有修改上游夹具来绕过平台约束。只调整了 fork 自己改变的契约：LSP 测试显式开启 fork 默认关闭的 LSP；Claude home 技能验证为用户作用域；reload 只应用文件内容、不覆盖当前模型；`/move` 通过提交前的真实重绑失败路径验证回滚。`--preset` 的临时目录夹具仍可能提前移除 cwd；修复的是 fork 提前读取 cwd、绕过已有恢复逻辑的产品缺陷。非交互扩展 reload 保留当前模型同样是 fork 修复。上游产品缺陷单列在 `specs/upstream-bugfixes/spec.md`。

## 不应通过修改产品或更换测试环境掩盖的失败

| 范围 | 证据和关闭条件 |
|---|---|
| Windows `install-id` | 夹具用 `path.relative` 生成 HOME 相对路径，但 HOME 与 TEMP 跨盘，结果仍是绝对盘符路径，最终拼出无效路径。真实绝对配置入口是 `OMP_CONFIG_ROOT`；上游夹具需使用正确入口。 |
| Windows `commit-selective-flow`、`gh-cache-push`、`commit-git-config-global` | 夹具直接把裸 Windows 路径用于 POSIX shell 或 Git 配置：反斜杠被转义、`cd` 或 Git 配置解析先失败。应正确引用路径、用 Git 序列化配置并保留业务断言。 |
| Windows `extensions-discovery`、`foreign-config-migration` | 前者只在原生反斜杠与硬编码 `/` 上不同；后者试图迁移包含 `:` 的文件名。上游夹具应分别验证原生路径和不可迁移条目的报告。 |
| Windows `bash-autobg-timer`、`python-executor.lifecycle`、WebKit host/open/observation | 字面 `/tmp` 不是 Windows 的绝对 cwd；后两组夹具把没有可执行后缀的 POSIX 脚本交给 Windows 进程启动器。对应定时器、Python 退出诊断和 WebKit 生命周期断言未被触达；需平台可执行夹具。 |
| Windows 命名 profile | `mcp-command-reauth-acp`、`mcp-broker-oauth-refresh`、`token-mcp-oauth-refresh`、`models-cli-command-credentials`、`dry-balance-config`、`read-cli-image-question`、`program-resume` 和同桶 `project-move` 的峰值日志证实或支持命名 `glm` profile 与夹具默认存储不一致。`bench-auth-fallback`、Fireworks RPC 为同一机制的疑似项，原日志不足以确认各自的子进程配置。产品须保留 profile 优先级及凭据隔离；夹具应使用自己创建的 profile。相邻 MCP 状态用例还把系统错误固定断言为英文。 |
| Windows SQLite/子进程清理 | `recap-journal-storage`、`rpc-queue-mode-scope`、`archive-prelude`、`auth-broker-live-settings`、`auth-storage-quarantine-salvage`、`approval-restricted-folders`、`collab/host-registry`、`transcript-presenter` 和 ACP late-connect 用例在资源仍持有时删目录。Collab 清理异常还阻断 spy 恢复，后续用例出现递归。需先释放测试持有的连接、客户端或子进程，不能靠增加重试掩盖。`continue-relocation` 则是在夹具中重命名到已存在的目标目录。 |
| Windows 浏览器本地化 | `browser-queries` 的夹具固定使用 `Submit`，原生树返回 `提交`，选择动作未触达。`browser-implicit-roles` 则暴露独立的 Tern DOM 回退兼容缺口：无显式标签的提交及重置按钮、引用它们的区域无法与中文 Chromium 命名对齐。没有可信的原生默认名来源前不硬编码翻译；未修。`browser-stealth-native` 只观察到页面和专用 worker 的语言列表不一致，不修改或验证指纹规避机制。 |
| Windows Rust `touch_session_reports_tracked_changes_until_close` | 混用 `/` 的非规范路径不满足 `SkipParent` 的精确拼写前提，返回 `Handled`；日志未显示 Git 忽略语义失效。原夹具需从路径组件构造原生路径。 |
| Windows Rust `cancel_local_copy_reports_like_upstream` | 取消依据打开的文件的目录枚举长度；82 秒符合限速下完成整个文件，没有证据表明退出判定前已经触发取消。不能为夹具恢复“完成后取消覆盖成功”；上游需可证明早于完成的取消触发点。 |
| CentOS 7 `skill-list` | WSL 额外发现真实 Windows 用户目录的技能，未被仅隔离 Linux home 的夹具覆盖。产品 CLI 应与会话技能发现一致；上游需隔离 WSL host-home 探测。 |
| CentOS 7 `write-read-projection`、Rust `detach_git_dir` | 本机 UID 0 可读普通用户无法读取的夹具文件。前者因此正确进入“不能覆盖不完整投影”保护；后者未触发索引快照读取失败。需非特权环境重验，不放宽保护。Windows 池化日志未报告 SSH 投影用例失败。 |
| CentOS 7 Rust `fold`、Git SSH 签名 | `locale -a` 为 `C`、`en_US.utf8`、`POSIX`，`fold` 夹具在调用折行算法前因 `C.UTF-8` 不存在而失败；OpenSSH 7.4p1 不支持夹具要求的 `ssh-keygen -Y sign`，产品正确拒绝无有效签名的提交。需要相应前置工具链，不跳过签名。 |
| CentOS 7 Rust `family_kill_spares_hangup_ignoring_members_and_their_descendants` | 首次和重建后均在夹具的进程信号状态前置断言失败，未执行进程树终止。还未定位哪一个进程的状态不同；不能断言是产品 panic 或 Bash 版本缺陷。 |

## PR 验收证据

测试使用 Bun 1.4.4 和现有门禁的 `PI_TEST_RUNTIME=1`、`BUN_JSC_useConcurrentGC=0`、`BUN_JSC_numberOfGCMarkers=1`，未更改 `TEMP`、`HOME`、profile 或系统 locale。所有列出的 Bun 测试均指定 `--parallel=1 --timeout=30000`。除 PTY 在仓库根目录、utils 在 `packages/utils/test/` 外，其余测试路径相对于 `packages/coding-agent`。本轮未重跑全量测试。

| 验证对象 | 定向用例 | Windows | CentOS 7 |
|---|---|---|---|
| PTY 启动失败及会话名复用 | `.omp/tests/tui.test.ts -t 'cleans up a failed executable launch and permits reusing its session name'` | 重建 addon 后 1 通过 | 未运行 |
| dotenv、目录和子进程环境 | utils 的 `dirs.test.ts`、`procmgr.test.ts`、`env.test.ts` | 53 通过 / 5 跳过 | 56 通过 / 2 跳过 |
| Bash locale 与 Git 变更归因 | `test/non-interactive-env.test.ts`、`test/commit-selective-shell.test.ts` | 只跑 locale 文件，见 Windows direnv 组 | 26 通过 |
| `--help`、`--preset`、profile | `test/eval/process-entry-import.test.ts`、`test/cli-preset-flag.test.ts`、`test/profile-bootstrap.test.ts` | 47 通过 | 47 通过 |
| `/move`、同文件模型 reload、Claude user 技能 | `test/agent-session-memory-backend.test.ts`、`test/agent-session-openai-responses-replay.test.ts`、`test/autolearn-discovery.test.ts`、`test/skills.test.ts` | 120 通过 / 1 跳过 | 121 通过 |
| 非交互扩展 reload 的调用方 | `test/rpc-goal.test.ts`、`test/rpc-dictation.test.ts -t 'extension reload detaches\|extension-reload completes'` | 2 通过（其余未选） | 2 通过（其余未选） |
| LSP 显式开启、跨 checkout 和 shebang 写权限 | `test/lsp/other-checkout-warnings.test.ts`、`test/tools/lsp-batching.test.ts`、`test/lsp-writethrough-gate.test.ts` | 32 通过 / 4 跳过 | 35 通过 / 1 跳过 |
| MCP 通知、断开及本地传输 | `test/mcp-manager-notification-listeners.test.ts`、`test/mcp-host/local-host.test.ts`、`test/mcp-host/integration-local.test.ts`、`test/mcp-host/link-transport.test.ts` | 35 通过 | 35 通过 |
| 原 Windows 草稿锁报错 | `test/session-manager/close-drop-empty.test.ts`、`test/session-manager/signature-persistence.test.ts`、`test/scheduled-prompts.test.ts`，过滤原失败的四项 | 4 通过，未复现 | 未运行 |
| direnv 跨盘路径列表 | `test/direnv.test.ts`（Windows 同跑 `test/non-interactive-env.test.ts`） | 48 通过 | 30 通过 / 1 跳过 |
| daemon 启动、touch 路由和复活后 Bash | `test/daemon/client.test.ts`、`test/daemon/touch.test.ts`、`test/task/parked-subagent-shell-release.test.ts` | 11 通过 | 11 通过 |
| Eval 并发冷缓存和每个调用的归因 | `test/eval/file-changes.test.ts -t 'two overlapping cells'`，Windows 使用私有当前版 daemon | 1 通过；另有 4 次冷缓存诊断全通过 | 1 通过 |
| Eval 文件跟踪调用方 | `test/eval/touch-hook.test.ts` | 3 通过 / 14 跳过 | 16 通过 / 1 跳过 |

CentOS 7 首轮定向验证 322 通过、3 跳过、0 失败（另有按名称过滤的用例），追加的 daemon、direnv 和 Eval 验证见表。通过 Git 对象传送待验证版本，不复制 Windows 工作树文件；测试后恢复 `/root/oh-my-pi` 的基线，保留原 stash。日志：`F:\Temp\User\omp-v19.4.3-repair-centos-targeted.log`、`F:\Temp\User\omp-v19.4.3-repair-windows-targeted.log`、`F:\Temp\User\omp-v19.4.3-repair-windows-native.log`。

补充日志：`F:\Temp\User\omp-v19.4.3-repair-windows-final.log`、`omp-v19.4.3-repair-centos-daemon.log`、`omp-v19.4.3-repair-eval-windows-final.log`、`omp-v19.4.3-repair-eval-centos-final.log`。定向格式化、`oxlint` 和 `bun check --no-script -p packages/{utils,coding-agent}/tsconfig.json`（两个包分别运行）通过。Windows 原生 addon 从修复后的源码重建；CentOS 7 定向复测复用本轮全量测试前从基线重建的 19.4.3 addon，未再次编译 Rust。

### Windows 私有 daemon 复验和共享 daemon 的区别

在 `packages/coding-agent` 下，由现有 `test/fixtures/daemon-harness.ts::IsolatedDaemon` 创建私有目录、在其中运行原样 Eval 用例并在 `finally` 关闭它；该隔离不是使默认共享环境通过。共享端点握手报告 19.4.1，当前源码为 19.4.3，触碰管道报 `ENOENT`，子进程成功写入但无法归因。没有重启或更改用户的共享 daemon。

私有当前版 daemon 在修复前也失败，但原因不同：`omp-v19.4.3-repair-eval-cold-race.log:7` 捕获 `EPERM`，两个调用同时把临时 `sitecustomize.py` 发布到同一缓存目标；另一个调用独自在同步屏障等待。修复后 `omp-v19.4.3-repair-eval-windows-final.log` 显示四次冷缓存运行的两个调用分别报告 `cell1.txt` 和 `cell2.txt`，原用例另行通过。

### Windows RPC 的 Bun 测试框架对照

初次和定向复验均仍有两项超时：`rpc-progress-events.test.ts` 的第二次 `compact` 等不到响应，`rpc-client.restart.test.ts` 的 late same-id error 等不到初始 prompt 响应。最小对照复用实际 `RpcClient`、`test/fixtures/mock-rpc-agent.ts` 和 `MOCK_RPC_LATE_PROMPT_ERROR=1`；只改变等待方式：`rejectionOf(client.promptAndWait("prompt"))` 得到预期的 `skill file was deleted`（`plain: MATCHED`），`expect(...).rejects.toThrow(...)` 在 ready 后触发 watchdog（`matcher: WATCHDOG_AFTER_READY`）。见 `omp-v19.4.3-repair-rpc-control.log` 与 [Bun #45473](https://github.com/oven-sh/bun/issues/45473)。这直接确认 late same-id 用例的框架问题；压缩用例与同一机制相符，但没有运行等价对照。RPC 产品代码和两条上游测试均未修改。

## 干净基线复测与新增归因

复测使用干净的 fork `6583f71bfb`（对应上游 `95ebe3e61d`）及 Bun 1.4.4。Windows 使用实际 C 盘 HOME、F 盘 TEMP 及当前版原生包；WSL2 CentOS 7.9（glibc 2.17）仅通过 Git 获取同一基线，并重建原生 addon（`/tmp/omp-native-build.rLuVf6.log`）。两端 `OMP_FORCE_RUST_TASKS=1 bun run check` 均退出 0。下文未注绝对路径的验证日志均在 `F:\Temp\User\`。

| 平台 | 官方测试入口与结果 |
|---|---|
| Windows | 默认 `bun run test` 在 utils 处遇错即停；池宽 2 的复测记录为 222/248 个命令通过，26 个未通过（25 个 TS/包命令、1 个 Rust 命令）。单例桶 600.3 秒后退出 137，未跑完，卡点未确认。Rust nextest：6924 通过、2 失败、23 跳过。日志：`baseline-win-check.log`、`baseline-win-test-pooled.log`。 |
| CentOS 7 | 池宽 8 的 `bun run test` 记录为 243/248 个命令通过；4 个 TS 命令未通过，Rust 入口因 Windows/WSL 传递含空格 PATH 时的引用错误未能启动。修正引用后，通过 Bash stdin 确认可执行文件可解析，再单独运行官方 `test:rs`：8347 通过、4 失败、68 跳过，退出 100。日志：`baseline-centos-check.log`、`baseline-centos-test.log`、`baseline-centos-rs.log`。 |

两端 nextest 失败后均未执行 doctest。四处测试修订后没有重跑完整套件或复跑未改动的基线失败组；已知失败仍未关闭，Windows 单例桶卡住的原因仍未确认，不能视为全量通过。

**对[原归因表](#不应通过修改产品或更换测试环境掩盖的失败)的补充：**

- Windows 根测试再次出现原表中的夹具问题。`foreign-config-migration` 的源夹具实际写入 `git/commit.md`；生成的逻辑名 `git:commit` 因目标文件名含冒号在 Windows 上被有说明地跳过，源文件名并不含冒号。Tern 回退仍没有可作为依据的浏览器本地化默认无障碍名称来处理未标注的输入控件；未硬编码翻译，也未改动规避机制。
- Windows 两项 Rust 失败仍为非规范路径夹具与 `cancel_local_copy_reports_like_upstream`；已确认后者在上游 `95ebe3e61d` 存在。该次 rsync 返回码为 20、两条诊断断言通过，但目标文件约 82 秒写完。独立 8 KiB 临时文件探针中，写入后文件仍打开时 `DirEntry::metadata()` 长度为 0，而 `fs::metadata(path)` 和 `File::metadata()` 均为 8192；关闭后重新枚举为 8192。因此目录项长度不是 Windows 上传输中触发取消的可靠证据；未确定实际取消时刻。
- CentOS TS 未通过的四个命令涉及 compact、footer、root 下的权限投影及 `native/tooling` 第 128/129 桶。修正 PATH 引用后，单次原样直跑该桶的 10 文件命令仍退出 1，但报告 283 通过、3 跳过、0 失败、1081 条断言；JUnit 的 `failures=0`，控制台无崩溃、关闭或其他诊断信息（`final-centos-chunk128.log`、`final-centos-chunk128-junit.xml`）。根因是 `packages/coding-agent/test/update-cli.test.ts:161` 的 `finally` 没有清掉内网拒绝用例设置的预期退出码。CentOS Bun 1.4.4 独立最小对照中，保存初始 `undefined`、设为 1 并断言后，恢复 `undefined` 仍读到 1；用例 1 通过、0 失败，进程却退出 1。对照改为显式恢复 0 后进程退出 0（`exit-code-restoration-proof.log`）。
- CentOS 四项 Rust 失败中，旧系统缺少 `C.UTF-8`、OpenSSH 7.4 不支持 `ssh-keygen -Y sign`，以及 root 能读 `mode 000` 的索引，未走快照读取失败保护分支，随后原索引路径不存在；这不是快照保护失效。第四项 SIGHUP 夹具同样存在于上游基线。CentOS `/bin/sh`（Bash 4.2.46）的独立对照复现了 HUP 忽略位：普通进程 0、父进程 1、子进程 1（夹具预期子进程为 0）；同一 shell 内可设置及清除，嵌套 Bash 重置 trap 表却保留 `SIG_IGN`，所以失败发生在产品执行进程树终止之前。

**仅修订四处 fork 测试：** compact 根据可用空间取得卡片实际行，比较前缀且允许可选的空白分隔行；footer 默认隐藏，显式启用时间或 token 时分别独立验证；会话迁移将同步 `readdir` spy 的断言限定在根目录和新旧会话目录，Windows 调用栈证实额外调用来自无关的 addon 缓存清理（`session-paths-readdir-stack-7019d7a2e37c4107932094920f2c1a55.log`）；`update-cli` 在 `finally` 用 `previousExitCode ?? 0` 恢复退出码，保留原先已设置的非零值，原先未设置时则显式清零。未改产品代码、上游夹具、changelog、TEMP、HOME、locale、profile 或测试跳过条件。

| 定向验证 | 结果 |
|---|---|
| Windows | 原合跑 28 通过、1 跳过、1 失败，唯一失败是 compact，footer 和会话迁移通过且此后未改。最终 compact 修订并格式化后单独运行 13/13 通过（`final-win-compact-final.log`、`final-win-compact-format.log`，格式检查退出 0）；其余两文件先前已格式化。coding-agent `check:types` 检查 6084 个文件通过，此后只有空白改动（`final-win-types.log`）。 |
| CentOS 7 | 用隔离 Git 索引将完全相同的三个 Git blob 检出到基线工作树，无需提交。合跑 1.58 秒，30 通过、0 失败、147 条断言（footer 4、会话迁移 13、compact 13 个用例）；三文件格式检查及 6084 文件类型检查均通过。日志：`final-centos-targeted-tests.log`、`final-centos-format.log`、`final-centos-types.log`。 |
| Windows `update-cli` | 单文件退出 0，94 通过、6 跳过；格式检查通过（`final-win-update-cli.log`、`final-win-update-cli-format.log`）。 |
| CentOS 7 `update-cli` | 使用与 Windows 相同的 Git blob，原样复跑第 128 桶的 10 文件命令，退出 0，283 通过、3 跳过、0 失败、1081 条断言；格式检查通过（`final-centos-update-cli-chunk128.log`、`final-centos-update-cli-chunk128-junit.xml`、`final-centos-update-cli-format.log`）。 |

前三处的定向验证和两端类型门禁结果不变；第四处赋值仍符合原有的数值类型，未重跑类型检查。

## Windows 单例桶超时与剩余失败归因

此前两次 158 文件单例桶均在约 600.3 秒后退出 137。本轮单独运行 `bun run ci:test:coding-agent:singleton --full`，保持总 watchdog 600 秒、用例超时 30 秒；日志明确记录 watchdog 终止 Bun（137），外层命令在 601.52 秒退出 1。六项 archive 与一项 auth broker 的 `EBUSY` 已作为清理失败报告，随后仍有 `xproj` cwd 和 commit agent 输出，因此这七项不是日志停止的位置。

最后可辨认的输出约在第 423 秒，是 `sdk-restricted-extension-provider.test.ts` 的 commit 凭据用例发出 `agent_end`；不是用例完成标记，也不是卡住的证据。随后约 178 秒无新增可见输出，但临近终止 CPU 计数仍在增长（累计约 179 CPU 秒，RSS 2.48 GB、私有内存 3.33 GB）。未获取进程栈，不能归因于 OOM、空闲死锁或某个具体用例；唯一确认的退出触发是总 watchdog。旧池化日志未保留可完整归因的 watchdog 尾段，Windows 无对应快照，本轮 `--full` 也没有逐项通过记录；小型 A/B 仅排除了 JUnit 参数本身会隐藏简单通过项。实际完成总数未知，不能记作 0 通过。证据：`singleton-diag-20261205-000101.{raw,timestamped,samples,meta}.log`。

对上述具名用例加阶段探针单独运行，1.2 秒内 1 通过、0 失败，退出 0；内层、父层 `AgentSession.dispose` 和 `afterEach` 均完成，未复现单例运行卡住，整桶终止时正在执行的用例仍未知。见 `singleton-extension-case-22c1f9833f4845b684e9721bf9e03b39.log`、`singleton-extension-markers-22c1f9833f4845b684e9721bf9e03b39.log`。

- **RPC compact：** 同一 Bun 测试进程内直接等待，2 毫秒返回 `Already compacted`，并收到 skipped 进度事件；用 `.rejects.toThrow` 等待后续等价请求却在 31 秒超时，stderr 为空。对照确认此前未单独验证的 compact 用例也受 matcher 问题影响，直接调用的产品路径正常（`rpc-progress-matcher-control.log`）。
- **SQLite 清理：** `auth-storage-quarantine-salvage` 的首个上游用例在产品执行隔离前关闭夹具自己打开的原始 `Database`，Windows 上 1 通过、退出 0；同组其余用例源码采用相同的句柄生命周期，未逐项验证（`auth-storage-quarantine-close-control-1bde9a6094a3468a9d3c490808f810d6.log`）。archive 首个具名清理用例的额外关闭对照通过，但在探测的夹具路径未发现数据库，不能据此归因其锁定来源（`archive-prelude-control.log`）。

以上日志均在 `F:\Temp\User\`。CentOS 剩余失败复核未发现新的未归类问题，未重跑；本轮仅做诊断并补记证据，未修改产品代码或上游测试，未重跑全量套件。

## v19.4.4 Windows 全量 Rust 复测

fork `d0953b0a5e12`，上游基线 `a9fcb2a51bc7`。在实际 Windows 环境运行 `OMP_FORCE_RUST_TASKS=1 bun run test:rs`，未更改 `TEMP`：nextest 6,936 通过、2 失败、23 跳过；文档测试 8 通过、30 忽略、0 失败。命令退出 100，此次日志保留为 `.tmp/test-rs-windows-before-centos-fixes.log`。

两条失败均为上游测试夹具问题，v19.4.4 仍包含相同的夹具。未改产品、测试或跳过条件。

| 失败用例 | 本轮证据与关闭条件 |
|---|---|
| `touch_session_reports_tracked_changes_until_close` | `join("build/ignored")` 在 Windows 上保留 `/`，与实际解析得到的 `build\ignored` 拼写不同。路径探针确认，逐组件 `join` 才与规范路径完全相同；混合分隔符的 `Handled` 表示不返回可缓存的目录排除提示，不是把忽略文件计入变更。Windows JavaScript 和 Python 写入钩子在发送前会规范化路径。相邻的 Git 忽略规则以及非规范路径用例通过。关闭条件：上游夹具以原生路径组件构造输入，保留目录排除提示及变更归因断言。 |
| `cancel_local_copy_reports_like_upstream` | 原用例约 82 秒返回 0，夹具依赖 Windows 目录枚举的文件大小决定何时取消。独立的 1 MiB 实际传输对照中，打开文件的句柄已报告写入 262,144 字节，目录项仍报告 0；此时发出取消，约 1.08 秒后返回 20，输出两条预期诊断，且未发布最终文件。按原夹具的目录观察方式，首个非零长度已是完整文件，取消晚于返回，命令正确返回 0 且无诊断。全量中的启动前取消与完成后取消用例也通过。关闭条件：上游夹具用能确认传输尚未完成的信号触发取消，不恢复晚到的取消覆盖结果。 |

## v19.4.4 CentOS 7 全量 Rust 复测与环境处理

WSL2 CentOS 7.9（glibc 2.17），以 root 在 fork `73c5de64be` 运行 `OMP_FORCE_RUST_TASKS=1 bun run test:rs`：nextest 8,359 通过、4 失败、68 跳过；文档测试 8 通过、30 忽略、0 失败。命令退出 100。下列日志均在 CentOS 的 `/root/oh-my-pi/.tmp/`；这次全量日志保留为 `test-rs-before-centos-remediation.log`。

| 全量失败 | 处理与验证 |
|---|---|
| Git SSH 签名 | 系统 OpenSSH 7.4p1 不支持 `ssh-keygen -Y sign/verify`。用经官方签名和 SHA-256 校验的 Portable 10.6p2 源码仅构建 `ssh-keygen`，安装到 `/opt/omp-openssh-keygen-10.6p2/ssh-keygen`，通过已有工具路径 `/opt/omp-git/bin/ssh-keygen` 的新链接提供。不替换系统客户端或守护进程，不修改 SSH/Git 配置或 `PATH`。在默认命令查找下，原签名、验签及拒绝失败签名用例 1 通过（`centos-rs-ssh-signing.log`）。回退时删除上述新链接及独立安装目录即可。 |
| Git 工作树索引权限 | root 默认能读 `mode 000`，不会进入快照失败分支。定向运行原用例时，以 `OMP_FORCE_RUST_TASKS=1 setpriv --bounding-set=-dac_override,-dac_read_search -- bun run test:rs -E 'test(=git::mutate::tests::detach_git_dir_does_not_mutate_when_index_snapshot_fails)'` 让测试进程服从文件权限；1 通过，验证索引不可读时不改原 Git 目录指针或提交。未修改系统权限或默认测试入口（`centos-rs-permissions.log`）。 |
| `fold` 的 UTF-8 测试 | 本机只提供 `C`、`en_US.utf8`、`POSIX`。[Linux 内网规格](../../specs/fork-runtime/spec.md#requirement-linux-公司内网-agent-bash-默认-locale) 的默认值是 `en_US.UTF-8`，不依赖 `C.UTF-8`。原测试硬编码 `C.UTF-8`，在执行折行前失败；真实内置 `fold` 在 `en_US.UTF-8` 下的对照通过（`centos-rs-fold-native-locale.log`）。现让测试在 Linux 未安装 `C.UTF-8` 时使用内网的 `en_US.UTF-8`，不改变折行逻辑、断言或跳过条件。Windows 和 CentOS 7 的 `bun run test:rs -E 'test(/^fold::tests::/)'` 各 8 通过；CentOS 日志为 `centos-rs-fold-test.log`。 |
| 进程树 SIGHUP 测试 | 仍在调用终止逻辑之前的信号状态断言失败：CentOS 7 的 `/bin/sh` 为 Bash 4.2，嵌套子 Shell 未按夹具预期把被忽略的 SIGHUP 恢复为默认。保留系统 Shell 和生产逻辑；上游夹具需显式构造并核验子进程的信号状态，不依赖该 Shell 的 `trap` 语义。 |

上述定向复测未改 Rust 产品代码、内网 locale 默认值或系统 locale。签名、索引权限及 `fold` 原失败用例已定向通过；SIGHUP 夹具仍未关闭。

### CentOS 7 全量复验：符号链接补丁修复，SIGHUP 夹具仍失败

两次复验均通过 `setpriv --bounding-set=-dac_override,-dac_read_search` 去掉测试进程绕过文件权限的能力，保留系统 Shell、locale、测试断言和跳过条件；运行同一官方 `test:rs` 入口。

- 修复前：8,361 通过、2 失败、68 跳过（`test-rs-before-iso-fix.log`）。`fold`、SSH 签名和索引权限原失败用例已通过，新增失败在隔离目录的符号链接补丁。
- **符号链接补丁已修复。** 实际 Git 对照确认，内容不变的 `keep.txt` 只有修改时间不同，却输出没有正文的差异头，会使 `git apply` 误读下一条符号链接记录。`plain_change` 现省略内容和类型都未变的文本条目。复验覆盖不同修改时间的同内容文件与新增链接、删除链接、双向类型转换及空文件增删，均通过实际 Git 重放。
- **SIGHUP 仍是上游夹具问题。** 原夹具让子进程在父进程设为忽略后再尝试重置；CentOS 7 的 Bash 4.2 仍让子进程继承忽略状态，测试在调用终止逻辑前失败。独立对照在同一 `/bin/sh` 中先创建子进程，再让父进程忽略 SIGHUP，使用现有原生 `killProcessFamily` 验证普通分支被终止、父子分支被保留，显式清理仍能终止父子（`centos-rs-sighup-control.log`）。原夹具和系统 Shell 均未修改。关闭条件：上游在父进程设忽略前创建子进程，或显式为子进程设置默认信号处理，保留原信号状态和清理断言。
- 补丁修复后、夹具适配前：8,363 通过、1 失败、68 跳过；文档测试 8 通过、30 忽略。唯一失败为上述 SIGHUP 夹具，退出 100（`test-rs-before-sighup-fixture.log`）。

### CentOS 7 夹具适配后全量验收

`crates/natives/src/ps.rs` 的测试夹具先创建保持默认 SIGHUP 行为的子进程，再让父进程忽略 SIGHUP，不再要求 Bash 4.2 重置子进程已继承的忽略状态。原进程关系、信号状态、保留与终止断言全部保留。未改系统 Shell、生产进程逻辑或跳过条件；此夹具适配未提交上游。

在 CentOS 7 用 `OMP_FORCE_RUST_TASKS=1 setpriv --bounding-set=-dac_override,-dac_read_search -- bun run test:rs` 全量验证：nextest 8,364 通过、0 失败、68 跳过；文档测试 8 通过、0 失败、30 忽略；退出 0。原失败的 SIGHUP、符号链接补丁、`fold` 用例均通过。Rust 格式检查通过，完整日志为 `test-rs.log`。测试后恢复 CentOS 原检出 `6583f71bfb`。

## Windows 夹具适配后全量验收

fork `682bfb5b2e` 的全量复测确认只有上面两条 Windows 夹具失败（`.tmp/test-rs-windows-before-fixture-fix.log`）。适配保持原断言、超时和跳过条件不变：

- `touch_session_reports_tracked_changes_until_close`：逐个拼接 `build`、`ignored` 路径组件，使输入与 Windows 的规范路径一致；仍验证目录排除提示、文件变更归因和关闭后拒绝上报。
- `cancel_local_copy_reports_like_upstream`：按路径重新查询接收文件的大小，不用 Windows 目录枚举返回的旧尺寸。原用例在传输途中触发取消，仍验证退出码 20、两条诊断和复制提前停止；晚到的取消保留成功结果的用例也通过。

未改产品代码或 `TEMP`。Windows `OMP_FORCE_RUST_TASKS=1 bun run test:rs` 退出 0：nextest 6,938 通过、0 失败、23 跳过；文档测试 8 通过、0 失败、30 忽略。Rust 格式检查通过，完整日志为 `.tmp/test-rs.log`。两处夹具适配均未提交上游。
