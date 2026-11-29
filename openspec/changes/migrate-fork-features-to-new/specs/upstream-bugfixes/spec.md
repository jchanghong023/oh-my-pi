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
- 验证：基线全量日志与当前 new 工作树隔离复跑均失败，失败集合一致。
- 上游状态：未提交
- 移除条件：上游为假宿主提供 Windows 可执行包装，或在 CI 中声明浏览器依赖并按能力跳过。

##### Windows 根路径与 POSIX 绝对路径假设

- 基线：`49dc75e819`
- 症状：`tools/glob.test.ts > rejects root search path /` 等 5 条失败；`program-resume.test.ts > OSC 7577 ...` 失败（期望 `/tmp/work-a` 形式路径）。
- 根因：用例按 POSIX 语义断言 `/`、`//`、`/usr/..` 为不可搜索根，并把恢复路径硬编码为 `/tmp/...`；Windows 上 `/` 是当前驱动器根，路径解析与期望不同。
- 本地修复：未修复（无仓库改动）。
- 验证：隔离复跑与基线日志一致。
- 上游状态：未提交
- 移除条件：上游用例改用平台无关的根路径夹具或 `path.parse` 判定。

##### BashTool 执行结果与内置 shell 在 Windows 上的行为差异

- 基线：`49dc75e819`
- 症状：`bash-failure-result.test.ts` 11 条（会话身份环境变量、工具调用 id、200 KB trace 持久化、`head`/`tail` 管道末段输出、0/1000 ms 计时输出、零退出与空输出提示、错误结果携带执行详情）、`tools/gh-cache-push`、`job-widgets/bash-widget`、`direnv`、`commit-selective-flow`、`internal-urls/cfg-protocol`、`config/settings-registry` 的 bash 规则作用域用例失败。
- 根因：Windows 上内嵌 Bash 的进程环境、管道收尾、重定向流与 cwd/路径规范化同 POSIX 不同；具体到每条用例的根因未逐条验证。
- 本地修复：未修复（无仓库改动）。
- 验证：隔离复跑与基线日志一致。
- 上游状态：未提交
- 移除条件：上游在 Windows runner 上逐条校正或以平台能力跳过。

##### ovnfs 工作树在 Windows 测试环境不可用

- 基线：`49dc75e819`
- 症状：`session/session-worktree.test.ts` 4 条 ovnfs checkout 用例失败（创建、移动/发布分支、daemon 无法启动、混合工作树清理）。
- 根因：用例依赖 ovnfs daemon/挂载能力，Windows 测试环境不提供。根因按用例对照未逐条验证。
- 本地修复：未修复（无仓库改动）。
- 验证：隔离复跑与基线日志一致。
- 上游状态：未提交
- 移除条件：上游提供 Windows 可运行的 ovnfs 替身或在缺少 daemon 时跳过。

##### Windows 慢环境下的管线/通知超时

- 基线：`49dc75e819`
- 症状：`memories-runtime.test.ts` 3 条（phase1→phase2、effort clamp、phase2 同步清理）在 3s 处超时；`mcp-manager-notification-listeners` 2 条、`acp-agent` 的迟到 MCP 服务器 2 条超时；`core/python-executor-lifecycle` 2 条内核启动失败未报退出码。
- 根因：并行测试与 Windows 子进程/内核启动开销超出用例固定超时；具体根因未逐条验证。
- 本地修复：未修复（无仓库改动）。
- 验证：隔离复跑与基线日志一致。
- 上游状态：未提交
- 移除条件：上游放宽固定超时或提供 Windows 专用的启动预算。

##### 其余基线固有失败（CLI/SDK 状态与默认值）

- 基线：`49dc75e819`
- 症状：`slash-commands/retry` 2、`cli-completions-exit` 1、`available-commands` 1、`interactive-mode-prompt-template-autocomplete` 1、`interactive-mode-title-prewarm` 1、`modes/foreign-config-migration` 1、`session-manager/close-drop-empty` 1、`model-availability-live-settings` 1 在基线上同样失败。
- 根因：未逐条验证；涉及平台相关默认值、缓存时序与文件锁。
- 本地修复：未修复（无仓库改动）。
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
