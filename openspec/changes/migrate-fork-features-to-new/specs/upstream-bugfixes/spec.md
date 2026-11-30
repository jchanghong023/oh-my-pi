# Spec Delta

## Purpose

记录 fork 相对上游基线（`upstream/main`）修复的缺陷，使上游同步时能判断保留、移除或回馈上游，并避免同一缺陷被重复修复。

## ADDED Requirements

### Requirement: 上游基线缺陷修复记录

每个随 fork 保留的上游基线缺陷修复 MUST 在本规格中记录一条，包含基线（上游提交或版本）、症状、根因、本地修复范围、验证证据、上游状态（未提交、已提交 PR 或已合并）与移除条件。fork 自有功能实现的缺陷 MUST NOT 记入；用户可见修复仍须写入对应包的 changelog。

#### 记录

<!-- 按下列模板追加，最近修复在前。

##### <缺陷标题>

- 基线：`<上游提交或版本>`
- 症状：
- 根因：
- 本地修复：`<文件/函数>`
- 验证：
- 上游状态：未提交 | PR #<编号> | 已合并 `<提交>`
- 移除条件：
-->

##### Windows 上 ACP、规则、记忆与 Eval 测试删除临时目录失败

- 基线：`b28a3d938d`（v19.4.0）。
- 症状：15 个用例在 Windows 清理时报告 `EBUSY` 或 hook 超时。
- 根因：ACP 的 `agent.db`、规则和记忆测试重定向后的 `models.db`，以及 JS Eval 子进程的工作目录，在夹具删除临时目录时仍被占用。
- 本地修复：`acp-lazy-startup.test.ts`、`helpers/sdk-lean-session.ts` 和 `advisor-memory.test.ts` 在删除目录前关闭对应的 SQLite 存储；`eval/completion-bridge.test.ts` 在每个用例结束后先停止该用例的 JS worker，再删除目录。不改生产代码或测试超时。
- 验证：Windows x64 上 `bun run test:changed` 由 20 个失败降为 0 个，10,246 个通过，原有 274 个跳过未增加。
- 上游状态：未提交。
- 移除条件：上游夹具在删除前释放这些资源，且对应 Windows 用例不跳过并通过。

##### 四组路径测试在 Windows 误报

- 基线：`b28a3d938d`（v19.4.0）。
- 症状：记忆数据库路径、OSC 恢复报告、项目迁移和冒号前缀路径各有一个用例在 Windows 失败。
- 根因：断言混用了 POSIX 路径格式、平台绝对路径及 JSON 中转义后的路径，未区分只转换分隔符、保留原始绝对路径和解析相对路径三种行为。
- 本地修复：`mnemopi-config.test.ts` 按平台比较分隔符并保留 `..`；`program-resume.test.ts` 使用平台原生的绝对路径夹具；`project-move.test.ts` 比对未迁移日志的原始内容及解码后的工作目录；`tools/path-literal-colon-selector.test.ts` 区分原样保留的绝对路径和相对当前目录解析的路径。
- 验证：Windows x64 上 `bun run test:changed` 通过，0 个失败，未新增跳过。
- 上游状态：未提交。
- 移除条件：上游断言不再依赖 POSIX 路径表示，且这些用例仍覆盖原有路径和序列化约定。

##### 原生托盘断言遗漏新增的 `hub` 字段

- 基线：`b28a3d938d`（v19.4.0）。
- 症状：托盘可见及隐藏时的原生节点属性与测试期望不符。
- 根因：上游提交 `a1f8d76df5` 添加 `omp.tray.hub`，让不显示托盘的宿主仍可打开代理中心，但未同步精确属性断言。
- 本地修复：`ui/dock/native.test.tsx` 在可见及隐藏两种状态均断言 `hub: true`，不改变协议或渲染行为。
- 验证：Windows x64 上 `bun run test:changed` 通过，0 个失败，未新增跳过。
- 上游状态：未提交。
- 移除条件：上游测试覆盖两种状态下的 `hub` 协议字段。

##### v19.4.0 的 `timeout` 导致 Windows Rust 门禁失败

- 基线：`b28a3d938d`（v19.4.0）。
- 症状：Windows 上 `bun run check` 的 Rust 半边退出 101，阻止默认开发门禁通过。
- 根因：`timeout` 收尾在非 Unix 目标上调用空的 `SpawnLog::sweep`；Clippy 分别报告调用者可为 `const fn` 和空方法未使用 `self`。
- 本地修复：`crates/shell/src/tools/{timeout,mod}.rs` 仅在 Unix 编译收尾清扫，删除非 Unix 空方法，不改变任一平台的清扫行为。
- 验证：Windows x64 上 `bun run check` 修复前复现 `missing_const_for_fn` / `unused_self`（退出 101），修复后退出 0。
- 上游状态：未提交。
- 移除条件：上游版本通过 Windows Rust 门禁且保留原有 Unix 收尾清扫。

##### 会话已空闲时状态栏仍转圈和计时

- 基线：`828ffec8b1`（v19.3.0）。
- 症状：会话已回到空闲，状态栏的运行图标仍转动，运行耗时继续累加。fork 的 Compact 面板也可能同时显示 `Waiting for input` 和活动扫光。
- 根因：上游 `AgentSession` 先发布空闲状态，状态栏的活动计时器却依赖串行终端事件处理中的 `agent_end`。该事件延迟、未送达或在会话转换时省略，都会使计时器继续运行。
- 本地修复：`SessionStatusLine` 收到当前视图会话的 `idle` 通知时立即结束计时并刷新，Compact 扫光随同一状态停止。
- 验证：Windows、Bun 1.4.4 上，`status-line-time-spent.test.ts` 的回归用例修复前失败、修复后通过，确认只收到 `idle` 时转圈停止、累计耗时冻结。
- 上游状态：未提交。
- 移除条件：上游状态栏能在没有 `agent_end` 的情况下随会话进入空闲而停止转圈和计时。

##### 子代理近期输出预览误删真实退出码行

- 基线：`828ffec8b1`（v19.3.0）
- 分类：上游源码缺陷，本地修复保留。
- 症状：子代理近期输出中真实包含 `[exit code 0]` 或 `[took 1.2s]` 的行被任务卡片当作运行器提示删除，用户看不到代理的原始输出。
- 根因：`packages/coding-agent/src/ui/tools/task/rows.ts` 的 `recentOutputText` 只按行文本正则剥离尾部提示，未区分结构化运行器元数据与代理正文。
- 本地修复：移除对 `[took Ns]`/`[exit code N]` 正文的正则剥离；保留 `stripGeneratedOutputNotice` 的结构化生成提示过滤，真实代理正文原样保留。
- 验证：Windows x64、Bun 1.4.4 上 `bun test packages/coding-agent/test/ui/tools/task-recent-output.test.ts` 1 pass / 0 fail；真实 `[took 2.5s]` 和 `[exit code 0]` 保留，生成截断提示仍被剥离。
- 上游状态：未提交
- 移除条件：上游改为按结构化元数据过滤运行器提示后删除本地改动。

##### Windows 原子替换的 ENOENT 分支没有重试时限

- 基线：`828ffec8b1`（v19.3.0）
- 分类：上游源码缺陷，本地修复保留。
- 症状：Windows 上替换目标在移开旧文件后消失时，`replaceAfterWindowsRenameFailure` 直接重试一次 `rename`；持续 ENOENT 时没有统一 deadline/backoff，失败路径与前半段不一致。
- 根因：`packages/coding-agent/src/utils/atomic-file.ts` 的 ENOENT 分支未复用 `RENAME_RETRY_BUDGET_MS` 的重试预算。
- 本地修复：将该分支纳入统一 deadline/backoff，超时后明确报错，保留现有回滚和备份。
- 验证：Windows x64、Bun 1.4.4 上 `bun test packages/coding-agent/test/utils/atomic-file.test.ts` 2 pass / 0 fail；通过 rename spy 注入 EPERM→ENOENT→瞬时/持续 ENOENT，确认重试成功与超时错误包含目标路径和原始 cause。
- 上游状态：未提交
- 移除条件：上游为该分支提供统一重试预算后删除本地改动。

##### CentOS 7 的 bash 4.2 无法导入 obash 导出的函数

- 基线：`828ffec8b1`（v19.3.0；`upstream/main` `c1d4e56d48` 同样存在）
- 分类：上游源码缺陷，本地修复保留。
- 症状：CentOS 7 运行 `omp-shell` 的 `background_commands_keep_fork_environment_and_cwd` 时，`export -f f` 后的 `bash -c f` 报 `bash: f: command not found`；`env` 中 obash 只导出 `BASH_FUNC_f%%`，而 CentOS 7 的 bash 4.2 只识别 `BASH_FUNC_f()`。
- 根因：bash 4.3+ 用 `BASH_FUNC_name%%` 传递导出函数，bash 4.2 用 `BASH_FUNC_name()`；obash 的 `build_env` 只发 `%%`，且 `Shell::create`、嵌套 shell 和宿主环境过滤只识别 `%%`。
- 本地修复：`crates/shell/src/bash/vm/command.rs` 的 `build_env` 为每个导出函数同时发 `BASH_FUNC_name%%` 与 `BASH_FUNC_name()`；`crates/shell/src/bash/vm/mod.rs` 新增 `exported_function_name()`，`Shell::create` 与 `nested.rs` 的 `fresh_shell` 同时接受两种后缀；`shell.rs` 的 `should_skip_env_var` 过滤两种拼写。
- 验证：CentOS 7 WSL2 上 `cargo nextest run -p omp-shell -E 'test(background_commands_keep_fork_environment_and_cwd)'` 为 1 passed / 0 failed；`env` 同时包含两种拼写时，bash 4.2.46 与 bash 5.2.21 的 `bash -c f` 都输出 `hi`；`bun run fmt:rs` exit 0。
- 上游状态：未提交
- 移除条件：上游 obash 同时导入/导出两种 BASH_FUNC 拼写，或在 CI 覆盖 bash 4.2 与 4.3+ 后删除本地适配。

##### CentOS 7（glibc 2.17）下 xkb memfd 测试无法链接

- 基线：`828ffec8b1`（v19.3.0；`upstream/main` `c1d4e56d48` 同样存在）
- 分类：上游测试平台假设，本地适配保留。
- 症状：CentOS 7（glibc 2.17）运行 `bun run test:rs`，`omp-natives` lib test 以 `rust-lld: error: undefined symbol: memfd_create` 链接失败，引用 `crates/natives/src/desktop/linux/wayland/xkb.rs` 的 `reads_the_keymap_from_the_start_of_a_shared_fd`；nextest 未开始。
- 根因：`memfd_create` 是 glibc 2.27 加入的符号，测试直接调用 `libc::memfd_create`；上游 Linux 门禁使用较新 glibc。
- 本地修复：该测试改用 `libc::syscall(libc::SYS_memfd_create, c"xkb".as_ptr(), 0)`，并用 `RawFd::try_from(fd).ok().filter(|&fd| fd >= 0).expect("memfd_create failed")` 校验返回值；写法与 `crates/shell/src/sys/spawn/unix/measure.rs` 一致，产品代码不变。
- 验证：CentOS 7 WSL2（glibc 2.17，内核 6.18）`bun run fmt:rs` exit 0；`bun run test:rs` 编译通过并执行 8148 条，8141 pass / 7 fail / 68 skip。7 条失败均为环境/平台：rsync 3 条与 `omp-vcs` detach 用例因 root 绕过权限/所有权检查、`omp-vcs` signing 用例因 OpenSSH 7.4 无 `ssh-keygen -Y`、`omp-shell` obash 用例因 CentOS 7 bash 4.2 使用 `BASH_FUNC_f()` 格式而 obash 导出 `BASH_FUNC_f%%`、`omp-natives` family-kill 用例的 SIGHUP 断言在当前 WSL/shell 环境失败（根因未进一步定位）；均与 memfd 修复无关。日志 `/root/omp-test-rs2.log`。
- 上游状态：未提交
- 移除条件：上游测试改用 glibc 2.17 可用的 syscall 形式，或在最低 glibc CI 环境运行该测试后删除本地适配。

##### Rust 测试在 Windows 下的 POSIX/平台假设

- 基线：`49dc75e819`（`upstream/main` `d57098104d` 同样存在）
- 分类：上游测试平台假设，本地适配保留；按当前 main 上下文取最小 hunk。
- 症状：`bun run test:rs`（nextest，工作区）在 Windows 有 28 条失败：
  - `omp-builtins`：`ast_grep` 的 `new_yes_*` 用 `/` 拼期望路径；`direnv::configuration_file_is_honored` 期望 `trusted/.env`；`jq` 对目录操作数期望 GNU `Is a directory`；`rsync::transport::tcp::unresolvable_host_reports_getaddrinfo` 依赖 DNS 失败；`sd` 的夹具文件名 `nul` 是 Windows 保留设备名；`sed` 的目录操作数/`e` 命令期望 POSIX errno 与 `\n`；`watchexec` 期望 `/p`；4 个 `xargs` 用例依赖 `sh`；`perl` 差分语料固定 Linux `/usr/bin/perl` 的字节（922/947 失败），其余 perl 用例受 `:crlf` 影响。
  - `omp-shell`：trace 脚本路径未 shell 引用导致反斜杠被吃掉；EOF 不完整 UTF-8 在 Windows ACP 下返回 `?` 而非 U+FFFD；`urlmap` 列表期望未引用 Windows 路径；`TERM=dumb` 期望系统 terminfo 数据库（Windows 无）；`obash` 用例依赖 `/usr/bin/{true,wc,tr}`；取消用例依赖 100ms 超时竞态。
  - `omp-natives`：`desktop::win32::window` 用例在 DPI 非感知线程中混用虚拟化坐标与 DWM 物理像素。
  - `omp-ast`：两个 wasm 语法用例直接以 `0xc0000005` 访问违规中止（`tree_sitter::WasmStore` 在 Windows 上首次加载 wasm 语法即崩溃）。
- 根因：上游门禁只在 Linux/POSIX 运行；语料、路径拼接、errno 文本、可执行文件解析、terminfo 数据库与 DPI 语义均按 Linux 假设编写。
- 本地修复（按当前代码适配）：
  - `crates/builtins/src/{ast_grep,rsync/transport/tcp,sd,watchexec/tests,xargs}.rs`、`direnv/tests.rs`、`jq.rs`：期望值改用 `Path::join`/`MAIN_SEPARATOR`；`nul` 夹具改 `has-nul`；rsync 主机嵌入 NUL 使 `getaddrinfo` 确定性失败；xargs 在 Windows 用 `cmd.exe`/内建 `echo` 替代 `sh`。
  - `sed.rs`：新增共享 `open_read_file()`，把 Windows 对目录的 `PermissionDenied` 归一为 `IsADirectory`（Unix 行为不变）；`e` 命令期望按平台区分。
  - `perl/mod.rs` 的差分语料改为 `#[cfg(all(test, target_os = "linux"))]`；`perl/rx/mod.rs` 两个用例先 `binmode STDOUT`。
  - `crates/shell`：trace 用例用 `sh_single_quote` 引用脚本路径；`output_decode` 用例在 Windows 固定 UTF-8 fallback；`urlmap` 期望用同一 `quote_arg`；terminfo 用例增加 Windows 能力块；`obash` 用 `CARGO_BIN_EXE_obash` 作外部命令；取消用例改用 oneshot 启动信号 + 显式 abort token。
  - `crates/natives/src/desktop/win32/window.rs`：测试线程设 `DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE`、`DwmFlush()`，用 `move_window_by()` 替代混用坐标的 `place()`，测试后恢复上下文；产品代码不变。
  - `crates/ast/src/language/grammar.rs`：wasm 语法测试模块改为 `#[cfg(all(test, feature = "wasm", not(windows)))]`，Windows 上不运行（wasmtime 29 的 wasm store 在 Windows 崩溃）；产品代码不变。
- 验证：上述文件 `cargo nextest run -p <crate> -E '<filter>'` 全部通过（builtins 14/14、perl 112/112、shell 6/6、natives window 3/3、ast 153/153 + 1 skip，均为 Windows x64）；最终 `bun run test:rs` 6752 pass / 21 skip / 0 fail（exit 0），`bun run check` exit 0。
- 上游状态：未提交
- 移除条件：上游在 Windows CI 运行 nextest 并为上述平台路径提供等价夹具后，删除本地平台分支。

##### Windows 平台适配与上游回归（源码与测试）

- 基线：`49dc75e819`（`upstream/main` `d57098104d` 同样存在）
- 分类：上游源码缺陷与上游测试平台假设，本地修复保留。
- 症状：
  - 源码回归：`/fast`、`/ultrafast` 的 TUI 补全不再显示会话状态（期望 `Fast: off`，实际为静态描述）；上游 `372c72fbaf` 重构 `speedToggle()` 时遗漏 `getTuiAutocompleteDescription`，同文件 `/slow`、`/plan` 等仍保留该能力。
  - 源码缺陷：Windows 上文件重定向流 `ShellStream.consumer` 混用分隔符（`C:\...\tmp/bench.log`），因为原生 shell 用 `cwd + "/" + name` 拼重定向目标。
  - 测试平台假设（Windows）：`bash-failure-result` 以 `/tmp` 为 cwd；`glob` 断言根路径字面量 `` `/` ``；`browser-webkit-kind` 的引擎目录固定 `ABHost` 且假设 POSIX 执行位；`ui/dock` 固定 macOS 按键字形；`cli-completions-exit` 仍监视已改为 `fs.writeSync(1)` 的旧 `Bun.write`；`startup-cache`/`interactive-mode-title-prewarm`/`history-picker-loader` 未等待 `init()` 的延迟启动后台（150ms 安静窗口）便断言；`natives` 夹具漏拷贝 `offline-root.js`、用 POSIX 字面量做 `versionedDir` 比较、XDG 变量用错（应为 `XDG_CACHE_HOME` 且 Windows 不使用 XDG）；`session-worktree` 的 ovnfs 替身是无扩展名 shell 脚本，Windows 的 `$which` 走 `PATHEXT` 无法解析；`mcp-command-reauth`/`workspace`/`model-cache-rewrites` 的 5s 默认超时在 16 并行下不稳；`removeWithRetries` 的 2s 重试窗口在并行负载下不足。
- 根因：上游只在 POSIX、低并发下运行门禁；路径分隔符、执行位、按键字形、shell 解析与临时目录清理均按 POSIX 假设编写。`/fast` 补全是上游重构遗漏。
- 本地修复：
  - 源码：`src/slash-commands/builtin-modes.ts` 的 `speedToggle()` 恢复 `getTuiAutocompleteDescription`；`src/tools/shell-steps.ts` 仅对文件流用 `path.normalize(info.consumer)`（管道流保持原命令文本）。
  - 测试：`bash-failure-result` cwd 改 `os.tmpdir()`；`glob` 期望根用 `path.parse(path.resolve(searchPath)).root`；`browser-webkit-kind` 用现有 `hostExecutableName(process.platform)` 命名夹具、仅在非 win32 断言无执行位的文件被拒；`ui/dock/{looks,native}.test.tsx` 用现有 `setKeyHintPlatform("darwin")` 固定复制来的字形夹具；`cli-completions-exit` 在 v19.3.0 前采用子进程端到端用例，上游 v19.3.0 已改为监视 `fs.writeSync(1)`，本地用例随本次同步移除；新增共享 `test/helpers/startup-background.ts`，让 `startup-cache`、`title-prewarm`、`history-picker-loader` 等待 `startupBackgroundWork`；`natives` 夹具补 `offline-root.js`、`versionedDir` 用 `path.resolve`、XDG 改用 `XDG_CACHE_HOME` 并按平台取期望；`session-worktree` 在 win32 额外写 `ovnfs.cmd`；`mcp-command-reauth`/`workspace`/`model-cache-rewrites`/`advisor-toggle`/`hindsight-outbox`/`read-truncation-metadata` 设 30s 预算；`utils/src/temp.ts` 的 Windows 删除重试窗口 2s→6s；`eval/agent-bridge-policy` 的共享 JS worker 改用 describe 级稳定 cwd，避免临时目录删除导致 worker 被终止。
  - `compat-conformance.test.ts` 的 `RUNTIME_ONLY_PROVIDERS` 增加 fork 自有 `ascend`/`codeagent`/`company`（`bundle="never"` 种子，运行时由 `model-registry.ts`/`codeagent-provider.ts`/`company-models.ts` 提供），属 fork 适配，不计入上游缺陷。
- 验证：`bun test` 各文件单独通过（`bash-failure-result`、`glob`、`browser-webkit-kind`、`ui/dock` 共 89 pass；`cli-completions-exit` 单文件通过（上游监视 `fs.writeSync(1)` 的用例）；`startup-cache` 6、`title-prewarm` 4、`prompt-template-autocomplete` 7、`history-picker-loader` 4；`loader-candidates` 8、`natives-dir-override` 5；`session-worktree` 28 pass/4 pre-existing skip；`bash-widget` 2；`compat-conformance` 3），最终 `bun run test:changed` 9669 pass / 241 skip / 0 fail（9910 tests，911 files），`bun run check` exit 0。
- 上游状态：`/fast` 补全与 Windows 夹具适配未提交；`cli-completions-exit` 已由上游 v19.3.0（`828ffec8b1`）修复（改为监视 `fs.writeSync(1)`），本地子进程用例已移除。
- 移除条件：上游在 Windows CI 上覆盖上述平台路径并在 `372c72fbaf` 类重构中保留 `/fast` 补全描述后，删除本地源码补丁与其余夹具分支。

##### v19.3.0 同步后暴露的测试环境与夹具假设

- 基线：`828ffec8b1`（v19.3.0）
- 分类：上游测试平台与环境假设，本地适配保留；按当前 main 上下文取最小 hunk。
- 症状：
  - `packages/natives/test/addon-path-characters.test.ts` 的探针目录只复制 `loader-state.js`、`embedded-addon.js`、`version-sentinel.js`，而 `loader-state.js` 已导入 `./offline-root.js`，13 条用例均以 `Cannot find module './offline-root.js'` 失败。
  - `packages/coding-agent/test/stats-activity-db-lock.test.ts`、`test/stats-cli-summary.test.ts` 把 `path.relative(os.homedir(), tempDir/config)` 写入 `PI_CONFIG_DIR` 再拼回 home；Windows 的 TEMP 位于另一磁盘（`F:\Temp\User`）时 `path.relative` 返回绝对路径，配置根变成 `C:\Users\<用户>\F:\Temp\…` 并 ENOENT（3 条）。
  - `packages/coding-agent/test/model-registry.test.ts` 的 zhipu 凭据用例未隔离 `ZHIPU_API_KEY`；环境中的真实密钥在凭据级联中先于存储凭据，断言得到真实密钥（1 条）。
  - `packages/coding-agent/test/tools/browser-attach.test.ts` 的临时可执行文件目录、`test/fixtures/daemon-harness.ts` 的守护进程目录和 `test/debug/dap-config.test.ts` 的适配器目录在并行负载下删除时偶发 EBUSY（各 1 条）。
- 根因：上游只覆盖与 home 同盘的默认 TEMP、无 provider 环境密钥的 CI 和 POSIX 即时句柄释放；探针文件清单早于 `offline-root.js` 导入。
- 本地修复：探针复制清单补 `offline-root.js`（与 `loader-candidates.test.ts` 的 `LOADER_MODULES` 一致）；两个 stats 用例改用绝对 `OMP_CONFIG_ROOT` 并从临时根目录派生 agent 目录；`model-registry.test.ts` 在 `beforeEach`/`beforeAll` 保存并删除、在 `afterEach`/`afterAll` 恢复 `ZHIPU_API_KEY`；`browser-attach.test.ts` 的 `close()`、`daemon-harness.ts` 的 `dispose()` 和 `dap-config.test.ts` 的 `afterEach` 改用 `removeWithRetries()`。
- 验证：上述文件单独通过（`addon-path-characters` 13、两个 stats 文件 3、`model-registry` 171、`browser-attach` 51 pass/2 skip、`dap-config`/`daemon-harness` 14）；全量 `bun run test:changed --parallel=8` 11255 pass / 278 skip / 0 fail（11533 tests，983 files）；`bun run check:ts` exit 0；`bun run check:rs` exit 0；`bun run test:rs` 6773 pass / 21 skip / 0 fail。16 并行在本机仍会因 Windows 句柄释放延迟与 5s 测试超时偶发失败，单文件均可通过。
- 上游状态：未提交
- 移除条件：上游测试在同盘与跨盘 TEMP、带 provider 环境密钥、完整 loader 复制清单及 Windows 句柄释放延迟下运行后，删除本地适配。

##### Rust 门禁在固定工具链下失败（rustfmt 与 clippy）

- 基线：`49dc75e819`（`upstream/main` `d57098104d` 同样存在）
- 分类：上游代码缺陷，本地修复保留。
- 症状：干净工作树上 `bun run check` 的 `check:rs` 失败并退出 1/101：`cargo fmt --all -- --check` 报 `crates/edit/src/modes/hashline/patcher.rs`、`crates/natives/src/desktop/linux/wayland/pipewire.rs`、`crates/natives/src/diff.rs`、`crates/natives/src/svg.rs`、`crates/shell/src/bash/syntax/zsh/lex.rs`、`crates/shell/src/bash/vm/zle/comp/compcore/add.rs` 六处格式差异；`cargo clippy --workspace --no-deps -- -D warnings` 报 8 条错误：`omp-shell` 的 `explicit_iter_loop`（`bash/vm/zsh/params.rs:648`）、`or_fun_call`（`bash/pattern/ere/unit.rs:34`）、`large_enum_variant`（`session.rs:843`）、`semicolon_if_nothing_returned`（`bin/obash/fault.rs:583`）与 `omp-natives` 的 `or_fun_call`（`snapcompact.rs:179`）、`missing_const_for_fn`（`snapcompact.rs:202`、`ps.rs:337`）、`suboptimal_flops` 两条（`snapcompact.rs:499`）。
- 根因：上游基线未按自身 `rust-toolchain.toml` 固定的 nightly-2026-11-08 维护格式与 lint：字段对齐/换行不符合当前 rustfmt，且四处代码触发当前 clippy 的 pedantic/nursery 规则。上游流水线未在这些提交上复跑门禁。
- 本地修复：`cargo fmt --all` 格式化上述六文件；`params.rs` 的 `dense` 改为直接迭代 `items`；`unit.rs` 改用 `map_or_else`；`session.rs` 的 `Request::Run` 改为 `Box<Job>` 并在发送/接收点拆箱；`fault.rs` 补分号；`snapcompact.rs` 的 `unwrap_or` 改 `unwrap_or_else`、`needs_glyph` 改 `const fn`、baseline 改用 `mul_add`；`ps.rs` 的 `process_output_files` 加 `allow(clippy::missing_const_for_fn)`（Unix 侧 `scan::output_file` 读取 `/proc`/libproc，非 const，不能跨平台改 const）。
- 验证：`bun run check` exit 0（`check:ts` 与 `check:rs` 均通过，仅剩基线既有的 `omp-xfs` 未使用 `serde_json` 依赖警告，不阻断门禁）。
- 上游状态：未提交
- 移除条件：上游在固定工具链下通过 `cargo fmt --all --check` 与 `clippy -D warnings` 后删除本地改动。

##### Windows 下取消 JS Eval 丢失同步输出

- 基线：`49dc75e819`
- 分类：上游代码缺陷，本地修复保留。
- 症状：默认 subprocess JS 内核中，单元格先同步 `console.log` 一段输出再进入死循环，取消或超时后父进程只收到首行；worker 线程模式不受影响。`eval/js-cancel-output.test.ts` 的 subprocess 用例稳定失败。
- 根因：子进程通过异步 `process.send` 回传 `text`/`display` 帧；Bun 1.4.4 在 Windows 上把这些帧排在子进程事件循环的后续轮次，父进程 SIGKILL 单元格时尚未发出的帧直接丢失。worker 线程的 `postMessage` 由父侧端口缓冲，因此不丢失。
- 本地修复：`src/subprocess/stdout-frame.ts` 新增带前缀的行分隔帧；`src/cli.ts` 的 `runIpcSubprocessWorker` 在 JS worker 上把所有出站帧同步写 fd 1；`src/subprocess/worker-client.ts` 以 `stdout: "pipe"` 读取并分发；`src/eval/js/context-manager.ts` 为 JS worker 启用该通道。IPC 仍负责入站控制帧。
- 验证：`bun test packages/coding-agent/test/eval/js-cancel-output.test.ts` 4 pass/0 fail（subprocess 与 worker 线程、成功与取消路径）。
- 上游状态：未提交
- 移除条件：上游改为同步或可排空的子进程输出通道，或 Windows CI 覆盖该取消路径后删除本地帧通道。

##### Windows 下插件市场安装路径不缩略 home

- 基线：`49dc75e819`
- 分类：上游代码缺陷，本地修复保留。
- 症状：原生 Windows 未设置 `HOME` 时，插件市场详情把安装路径显示为 `C:\Users\<user>\.omp\...`，而不是 `~/.omp/...`。
- 根因：`src/ui/overlays/plugins/settings.tsx` 的本地 `shortenPath` 只读 `process.env.HOME`；Windows 使用 `os.homedir()` 且不设置 `HOME`。
- 本地修复：删除本地 helper，改用 `src/utils/render-utils.ts` 的 `shortenPath`（`os.homedir()` 加分隔符规范化）。
- 验证：`bun test packages/coding-agent/test/modes/components/plugin-list-marketplace.test.ts` 8 pass/0 fail。
- 上游状态：未提交
- 移除条件：上游统一使用可移植的 `shortenPath` 后删除本地改动。

##### Windows 下临时目录清理遇到未释放的 SQLite 句柄（EBUSY）

- 基线：`49dc75e819`
- 分类：上游测试问题，本地适配保留（已复跑的 EBUSY 用例均通过关闭句柄或调整清理顺序修复；完整 16 并行复跑 EBUSY 为 0）。
- 症状：`archive-prelude`、`archive activity`、`acp-agent`、`mcp-connection-status-events`、`mcp-manager-notification-listeners`、`sdk-autolearn-skill-notice`、`config/settings-registry`、`startup-cache`、`model-availability-live-settings` 等测试断言通过后，`afterEach`/`afterAll` 的 `rm` 因 `EBUSY: resource busy or locked` 失败，整条测试记败；单测耗时被拖到 2s 以上。
- 根因：测试进程仍持有模型目录缓存（`models.db`，`@oh-my-pi/pi-catalog/model-cache`）或 AgentStorage SQLite 句柄；Windows 拒绝删除被打开的文件，POSIX 允许。上游测试流水线只在 POSIX 运行，未在清理前关闭这些句柄。
- 本地适配（保留）：`test/usage-cli-extension-usage.test.ts`、`test/main-cross-project-resume.test.ts`、`test/agent-session-snapcompact-reader.test.ts`、`test/agent-session-remote-compaction-switch.test.ts` 在清理前调用 `closeModelCache()`；`test/sdk-autolearn-skill-notice.test.ts` 在 `afterEach` 关闭本用例创建的 `AuthStorage`；`test/startup-composer.test.ts` 在 `uninstallInMemoryRelay()` 删除临时 home 前关闭模型缓存、`AgentStorage`、`HistoryStorage` 与 `AuthStorage`；`test/sdk-model-selection.test.ts` 增加 `HistoryStorage.close()`、`closeModelCache()`，并把清理改为异步 `removeWithRetries()` 以让后台工作完成；`test/eval/dsm-prelude.test.ts` 的夹具目录改用 `removeWithRetries()`，等待 JS worker 退出后释放 cwd。
- 验证：上述文件 `bun test` 全绿（各文件 91/91、24/24、11/11、5/5 等）；16 并行 `bun run test:changed` 复跑 EBUSY 为 0，剩余 48 条失败均属其他平台/基线问题。
- 上游状态：未提交
- 移除条件：上游在 Windows CI 覆盖或集中提供临时目录/句柄清理后删除本地调用。

##### Windows 下 WebKitHost 假宿主与 Chromium/Tern 页面套件不可用

- 基线：`49dc75e819`
- 症状：`tools/browser-webkit-host`（7）、`tools/browser-webkit-kind`（7）、`tools/browser-webkit-open`（9）、`tools/browser-webkit-observation`（5）、`tools/browser-tern-tab`（1）、`tools/browser-stealth-native`（1）、`tools/browser-queries`（1）、`tools/browser-implicit-roles`（1）失败；WebKitHost 报 `Executable not found in $PATH` 或等待进程握手超时。
- 根因：测试用的假宿主是无扩展名、依赖 shebang 的脚本，Windows 的 `Bun.which`/进程启动不会按 POSIX 方式解析执行；其余用例需要本机 Chromium/Puppeteer 与 Tern 页面套件，测试环境未提供。上游流水线假定 POSIX 可执行文件与本机浏览器。
- 本地修复：未修复（无仓库改动）。
- 后续状态：已修复，见本规格「Windows 平台适配与上游回归（源码与测试）」与「Rust 测试在 Windows 下的 POSIX/平台假设」；本条保留作历史基线。
- 验证：基线全量日志与当前 new 工作树隔离复跑均失败，失败集合一致。
- 上游状态：未提交
- 移除条件：上游为假宿主提供 Windows 可执行包装，或在 CI 中声明浏览器依赖并按能力跳过。

##### Windows 根路径与 POSIX 绝对路径假设

- 基线：`49dc75e819`
- 症状：`tools/glob.test.ts > rejects root search path /` 等 5 条失败；`program-resume.test.ts > OSC 7577 ...` 失败（期望 `/tmp/work-a` 形式路径）。
- 根因：用例按 POSIX 语义断言 `/`、`//`、`/usr/..` 为不可搜索根，并把恢复路径硬编码为 `/tmp/...`；Windows 上 `/` 是当前驱动器根，路径解析与期望不同。
- 本地修复：未修复（无仓库改动）。
- 后续状态：已修复，见本规格「Windows 平台适配与上游回归（源码与测试）」与「Rust 测试在 Windows 下的 POSIX/平台假设」；本条保留作历史基线。
- 验证：隔离复跑与基线日志一致。
- 上游状态：未提交
- 移除条件：上游用例改用平台无关的根路径夹具或 `path.parse` 判定。

##### BashTool 执行结果与内置 shell 在 Windows 上的行为差异

- 基线：`49dc75e819`
- 症状：`bash-failure-result.test.ts` 11 条（会话身份环境变量、工具调用 id、200 KB trace 持久化、`head`/`tail` 管道末段输出、0/1000 ms 计时输出、零退出与空输出提示、错误结果携带执行详情）、`tools/gh-cache-push`、`job-widgets/bash-widget`、`direnv`、`commit-selective-flow`、`internal-urls/cfg-protocol`、`config/settings-registry` 的 bash 规则作用域用例失败。
- 根因：Windows 上内嵌 Bash 的进程环境、管道收尾、重定向流与 cwd/路径规范化同 POSIX 不同；具体到每条用例的根因未逐条验证。
- 本地修复：未修复（无仓库改动）。
- 后续状态：已修复，见本规格「Windows 平台适配与上游回归（源码与测试）」与「Rust 测试在 Windows 下的 POSIX/平台假设」；本条保留作历史基线。
- 验证：隔离复跑与基线日志一致。
- 上游状态：未提交
- 移除条件：上游在 Windows runner 上逐条校正或以平台能力跳过。

##### ovnfs 工作树在 Windows 测试环境不可用

- 基线：`49dc75e819`
- 症状：`session/session-worktree.test.ts` 4 条 ovnfs checkout 用例失败（创建、移动/发布分支、daemon 无法启动、混合工作树清理）。
- 根因：用例依赖 ovnfs daemon/挂载能力，Windows 测试环境不提供。根因按用例对照未逐条验证。
- 本地修复：未修复（无仓库改动）。
- 后续状态：已修复，见本规格「Windows 平台适配与上游回归（源码与测试）」与「Rust 测试在 Windows 下的 POSIX/平台假设」；本条保留作历史基线。
- 验证：隔离复跑与基线日志一致。
- 上游状态：未提交
- 移除条件：上游提供 Windows 可运行的 ovnfs 替身或在缺少 daemon 时跳过。

##### Windows 慢环境下的管线/通知超时

- 基线：`49dc75e819`
- 症状：`memories-runtime.test.ts` 3 条（phase1→phase2、effort clamp、phase2 同步清理）在 3s 处超时；`mcp-manager-notification-listeners` 2 条、`acp-agent` 的迟到 MCP 服务器 2 条超时；`core/python-executor-lifecycle` 2 条内核启动失败未报退出码。
- 根因：并行测试与 Windows 子进程/内核启动开销超出用例固定超时；具体根因未逐条验证。
- 本地修复：未修复（无仓库改动）。
- 后续状态：已修复，见本规格「Windows 平台适配与上游回归（源码与测试）」与「Rust 测试在 Windows 下的 POSIX/平台假设」；本条保留作历史基线。
- 验证：隔离复跑与基线日志一致。
- 上游状态：未提交
- 移除条件：上游放宽固定超时或提供 Windows 专用的启动预算。

##### 其余基线固有失败（CLI/SDK 状态与默认值）

- 基线：`49dc75e819`
- 症状：`slash-commands/retry` 2、`cli-completions-exit` 1、`available-commands` 1、`interactive-mode-prompt-template-autocomplete` 1、`interactive-mode-title-prewarm` 1、`modes/foreign-config-migration` 1、`session-manager/close-drop-empty` 1、`model-availability-live-settings` 1 在基线上同样失败。
- 根因：未逐条验证；涉及平台相关默认值、缓存时序与文件锁。
- 本地修复：未修复（无仓库改动）。
- 后续状态：已修复，见本规格「Windows 平台适配与上游回归（源码与测试）」与「Rust 测试在 Windows 下的 POSIX/平台假设」；本条保留作历史基线。
- 验证：剩余用例在基线日志与 new 隔离复跑中失败集合一致。
- 上游状态：未提交
- 移除条件：上游修复或 Windows CI 覆盖后重新核对。

##### 测试假设 `$HOME` 下没有 `.claude`/`.agents` 技能

- 基线：`49dc75e819`
- 分类：上游测试问题，本地适配保留。
- 症状：`test/skills.test.ts` 的 collision 用例与 `test/cli/skill-list.test.ts` 在开发者真实 `~/.claude/skills`、`~/.agents/skills` 存在时失败（项目祖先扫描把真实 home 的 `.claude/skills` 当作项目技能）。
- 根因：用例把 `os.homedir()` 指向临时 home，但夹具项目仍建在真实 home 的临时目录下；祖先扫描因此越过被 mock 的 home 并读取真实 home 的技能目录。
- 本地适配（保留）：`test/skills.test.ts` 的 `projectWithProviderCopies`/displaced 用例与 `test/cli/skill-list.test.ts` 的三个夹具改在临时 home 下创建，使祖先扫描在 mock home 停止。
- 验证：`bun test test/skills.test.ts` 62 pass/1 skip；`bun test test/cli/skill-list.test.ts test/skillshare/pack.test.ts` 14 pass/1 skip。
- 上游状态：未提交
- 移除条件：上游把夹具放在 mock home 下或显式传入 `repoRoot`/`home` 停止扫描。

##### skillshare 打包路径长度用例超过 Windows MAX_PATH

- 基线：`49dc75e819`
- 分类：上游测试问题，本地适配保留。
- 症状：`test/skillshare/pack.test.ts > enforces file count and path length limits` 在 Windows 上以 `ENOENT` 失败，因为 260+ 字符的夹具路径无法创建。
- 根因：用例未区分平台，Windows 默认 `MAX_PATH` 限制使超长路径夹具无法落盘；上游流水线只跑 POSIX。
- 本地适配（保留）：拆成两个用例：路径长度用例 `test.skipIf(process.platform === "win32")`，文件数量用例保留并在所有平台执行。
- 验证：`bun test test/skillshare/pack.test.ts` 8 pass/0 fail（含 1 skip）。
- 上游状态：未提交
- 移除条件：上游拆分用例或启用 Windows 长路径。

##### Windows 测试环境：TEMP 必须位于真实用户 home 之外

- 基线：`49dc75e819`（测试环境问题，非源码缺陷）
- 症状：当 `TEMP`/`TMP`/`TMPDIR` 指向 `F:\Temp\User` 时，部分用例的 home 相对路径假设失败；`/tmp` 解析随 shell 变化。
- 根因：ZCode 会话把临时目录改到非默认位置，上游用例与工具默认值按 `%LOCALAPPDATA%\Temp` 推导 home 相对路径。
- 本地修复：运行仓库测试时统一 `export TEMP=TMP=TMPDIR='C:\Users\jiang\AppData\Local\Temp'`；无仓库改动。
- 验证：上述环境下全量/隔离复跑可重复；未设置时出现同类失败。
- 上游状态：不适用（环境约定）
- 移除条件：上游用例不再依赖 home 相对路径或测试运行器统一隔离 TEMP。

##### Windows Python 探测命中 Microsoft Store 占位符

- 基线：`49dc75e819`
- 症状：`python3` 解析到 `WindowsApps\python3.exe` 的 Store 存根，Python Eval/venv 相关探测失败。
- 根因：上游解释器探测按 `$PATH` 顺序取第一个 `python3`，Windows 的 Store 执行别名排在真实 Python 之前且不会报错。
- 本地修复：`src/eval/py/venv.ts` 新增 `isWindowsStorePythonAlias`；`src/eval/py/runtime.ts` 的 `enumeratePythonRuntimes` 与 `enumerateEvalPythonRuntimes` 过滤命中 `WindowsApps` 的候选；`venv.ts` 的 `systemPython` 改用 `$whichAll` 过滤后依次探测，避免 Store 别名遮蔽后续真实解释器。本机改名不再必需。
- 验证：`bun test test/core/python-kernel-env.test.ts` 11 pass/0 fail，含新增 win32 用例（mock PATH 仅含 `WindowsApps` 别名与真实解释器，断言只返回后者）；`bun run check:ts` exit 0。
- 上游状态：未提交
- 移除条件：上游在解释器探测中排除 `WindowsApps` 存根后，删除该 helper 与两处过滤，并恢复本机 `python3.exe` 文件名。

#### Scenario: 记录新的基线缺陷修复

- **WHEN** 修复随 fork 保留的上游基线缺陷
- **THEN** 在同一次改动中新增一条记录，上述字段齐全；无法确认的项标注未验证，不得省略。

#### Scenario: 仅属于 fork 功能的缺陷

- **WHEN** 缺陷只出现在 fork 自有功能实现中
- **THEN** 不记入本规格，按对应能力处理。

#### Scenario: 上游同步核对

- **WHEN** 同步新的上游基线
- **THEN** 逐条核对上游状态；上游已含等效修复的移除本地补丁并标记已合并，其余重新验证并更新基线。
