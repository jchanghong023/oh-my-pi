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
