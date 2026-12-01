# 10.14 切换前审核

> 当前工作树的结果见末尾「验证报告复核」；五行版、早期六行版和旧发行候选的证据按原基准保留。10.14、11.10、11.12、11.13 仍待验收。

> 下文沿用审核时的分支名：当时的 `new` 现为 `main`，当时的 `main` 现为 `dev`。提交基准不变。

基准：`new` = `c716cb5431`，本地 `upstream` = `49dc75e819`。审核范围包含已提交差异、工作树修改和未跟踪生产文件。

## 范围

- `refs/heads/upstream..new`：814 个文件；其中 `vendor/` 401 个，非 vendor 413 个；非 vendor 中生产源码/脚本 274 个。
- 生产目录集中在 `packages/coding-agent/src`（193）、`packages/ai/src`（16）、`packages/catalog/src`（8）、`packages/natives`（3）、`packages/utils/src`（2）、`packages/tui/src`（2）、`packages/mnemopi/src`（3）、`crates/vcs`（1 源文件）及安装/发布脚本。
- 工作树另有 39 个已跟踪修改和 15 个未跟踪文件，包括新增 `live-tool-output.ts`、`live-tool-output-text.ts`、`stdout-frame.ts`、`local/cnb/pack:sdk` 构建脚本和 `fork-release-tooling` 规格。
- `docs/` 与 `.github/` 无改动。
- 测试改动为上游测试的 fork 行为适配或 fork 功能测试；未发现从 `main` 整体复制旧测试树的迹象。
- 额外出现在工作树的 JS Eval 输出帧、插件路径缩短已在 `upstream-bugfixes/spec.md` 记录为上游缺陷修复；native `offline-root` 打包属于 UF-38–UF-40 的交付接线。三者均有 `CHANGELOG` 记录，不构成清单外新功能。

## 清单与变更日志

- `USER_FEATURES.md` 共 56 条；展开任务中的 `UF-xx–UF-yy` 范围后，1–56 全部有任务引用。
- `packages/coding-agent/CHANGELOG.md` 的 `[Unreleased]` 覆盖 10.1–10.13 的用户可见变化（快捷键、`-P`、`knowledge` MCP、OSC 7501、更新证书/进度、`local`/`cnb`/`pack:sdk`、compact 输出）。

## 本轮证据

- 源码：`bun run check:ts` 通过（仅既有 warning）；定向测试 84 pass / 0 fail。
- 紧凑 TUI（真实 `InteractiveMode` + memory terminal）：10.10–10.13 的正文保留、display 切换、转录重放、真实第二 session focus/unfocus、Diff 过滤、后台活动行、取消状态均通过。
- Windows x64：当前工作树重建 `dist/omp.exe`（12:39）后，`--version`、`--smoke-test`、`openwiki --help` 通过。
- Ubuntu 24.04：当前工作树交叉构建 `dist/omp-linux-x64` 后，`--version`、`--smoke-test`、`openwiki --help` 通过。
- CentOS 7（glibc 2.17）：先前同一产物 `--version` 通过；`--smoke-test` 以 Bun 段错误崩溃（Segmentation fault，exit 139）；`openwiki --help` 同样触发段错误。
- 发布打包已按 main 修正：`scripts/ci-release-build-binaries.ts` 只保留 `linux-x64`（baseline）和 `win32-x64`（modern）；`packages/natives/scripts/embed-native.ts` 新增 `x64Variant` 过滤，Linux 包不再把本地 modern addon 嵌入。
- 新产物：`packages/coding-agent/binaries/omp-linux-x64` 的嵌入清单只有 `pi_natives.linux-x64-baseline.node`；`omp-windows-x64.exe` 只有 `pi_natives.win32-x64-modern.node`。Windows 新产物 `--version`、`--smoke-test` 通过。
- CentOS 7 运行复验此前未执行；当时只有“Linux 包已移除 modern addon”的静态证据，没有新的 CentOS 运行结果。

## CentOS 7 根因

- `objdump -T` 显示 `pi_natives.linux-x64-modern.node` 需要 `GLIBC_2.34`/`GLIBC_2.39`（含 `pidfd_spawnp` 等），而 `pi_natives.linux-x64-baseline.node` 最高只要求 `GLIBC_2.17`。当前嵌入的 modern addon 是较新 glibc 环境构建的，CentOS 7 无法加载。
- 强制 `PI_NATIVE_VARIANT=baseline` 仍未绕开：stats activity worker 通过 `new Worker(..., { env })` 只传 `HOME`/`USERPROFILE`/`PI_CONFIG_DIR`，替换了环境，worker 继承不到变体覆盖，仍按 AVX2 选择 modern 并崩溃。
- 采用的修复是 main 的发布输入策略：Linux 发布包只嵌入 glibc 2.17 的 baseline addon，Windows 发布包只嵌入 modern addon；`embed-native.ts` 的 `x64Variant` 过滤保证本地目录里的非目标变体不会被打进产物。没有引入 loader 的 glibc fallback，也没有依赖 Bazel 重建 modern。

## 结论

CentOS 7 的运行复验已在 WSL2 的 CentOS-7（glibc 2.17）通过。候选提交 `4f38d4f601e071f8a16fda35634c2690d76712d7` 使用发行入口 `scripts/ci-release-build-binaries.ts --targets linux-x64` 构建；Linux 包只嵌入 `pi_natives.linux-x64-baseline.node`，该 addon 的最高 GLIBC 要求为 2.17。隔离配置下 `--version`、`--smoke-test` 和 `openwiki --help` 均成功；`OMP_OFFLINE=1` 时缓存和日志位于 `/dev/shm/omp-<uid>`，目录权限为 `0700`，配置根保持持久目录。

## 第 11 节收口复验

- **11.1–11.8 已完成。** `coding-agent` 类型检查通过；定向测试新增覆盖草稿拒绝提示和提供者隔离、实际终端键位及 OSC 7501、CodeAgent 认证拒绝与无重放，以及真实降级和部分提交分支。Windows 隔离故障注入确认 `local` 共用替换路径报告且保留可恢复备份；另验证普通／内网及非 Linux `tcsh` 的提示边界。应用 changelog 补了破坏性变更、欢迎区语言和跨包条目引用。
- **11.9 已完成。** Windows 隔离验证了 `knowledge` 模式门控、项目覆盖且内置项无认证头，内网日志即时写入及级别覆盖，以及通过受控 Windows 系统代理输入验证直连和显式代理优先。`tui-test` 驱动源码 CLI 的隔离终端确认：`Alt+U` 在空草稿时提示拒绝原因；编辑工具产生的新增文件差异可在 `compact` 下用 `Ctrl+O` 展开、`Esc` 收起；`/tree` 搜索后 `Alt+Enter` 显示实际工具输入、结果和成功状态。CentOS 7 上验证 `/dev/shm/omp-<uid>` 的缓存和日志路径及 `0700` 权限；仓库中已无启动期 Python 预检调用，解释器只在 Eval 路径发现。
- **11.10 未完成。** 无隔离编号房服务，未验证 Windows／CentOS 7 的来宾交互或旧房号失效。
- **11.11 已完成。** 把 CentOS 7 发行候选复制到脱离源码树的隔离目录后，`omp openspec context/list` 在未初始化项目返回 `no_openspec_root`、初始化后识别正确的仓库根；`omp superpowers skills/subagent-driven-development/scripts/sdd-repo` 实际执行并打印仓库根；`/dt cloud-fix` 实际调用并报告缺少 `codecovcli`，未声称云端结果。
- **11.12 未完成。** 同一独立产物通过 `openwiki --help`、`--dry-run`、无凭据静态导出，并从仓库子目录验证默认使用仓库根 Wiki、显式相对路径使用子目录 Wiki。Wiki 生成／续跑和只读查询仍未验收。
- **11.13 未完成。** Windows 隔离安装器通过非法标签失败、无网络、日志事件关联、20 个文件上限、5 天清理及保留活动日志的检查。未验 Windows 占用、替换失败或 PATH 写入失败；未验 Linux 安装器。
- **DT 批量入口补迁。** `/generate-dt-files`、`/generate-dt-dir`、`/incremental-dt`、`/cloud-dt-fix` 已注册为内置命令并复用 `src/prompts/developer-test-agent/` 的静态模板；handler 测试覆盖缺参、`--base` 解析、云端链接分类与工具缺失。真实 `developer-test-agent` 串行调度与公司云端工具联调需要内网环境，本轮未执行。

**10.14 已完成。** 以候选提交 `4f38d4f601` 审核：相对本地 `upstream`（`49dc75e819`）领先 31 个提交，差异 862 个文件，其中 `vendor/` 401 个、非 vendor 461 个、生产源码/脚本 273 个；`USER_FEATURES.md` 的 56 条功能全部被任务引用；`packages/coding-agent/CHANGELOG.md` 的 `[Unreleased]` 已覆盖用户可见变化。结合 CentOS 7 运行复验，确认候选可接替日常维护。

## 第 12 节五行状态区与差异区块证据

- `bun run check` 通过（review 修复后以完整日志复跑，exit 0；TS 无类型错误，Rust 门禁只有既有的 `serde_json` unused 警告）。
- 首次 logged check 的 6 个错误：4 个为本轮 `compact-tool-output-preview.test.ts` 的 `snapshot(width)` API/格式问题，2 个为并行 diff 的瞬时 `compactDiffSince` 诊断；修复我方 4 个并格式化后 exit 0，当前树已无这 2 个 diff 诊断。
- 加入 Up/Down 修复后的当前合并树 logged check 被并行 diff 的 `compact-file-diff.ts:324` `wrapDiffRow` 类型错误阻塞（非本轮文件）；未为此改 diff 文件，等待 diff agent 收口后复跑。
- compact 单测：`compact-dock.test.ts` 15 pass，`compact-tool-output-preview.test.ts` 3 pass（合计 18 pass；含模式切换保留、manual maintenance、准备阶段名称去重、job label 清洗、工具正文变短且连续多次短更新后仍保留高度并在窄宽度重新换行、超过 8 组裁剪后仍保留三行）。其余紧凑相关单测与真实终端文件在本次测试合并前的合并树基线为 41 pass（该次运行发生在 diff 改动已进入工作树之后），之后未在 diff agent 收口前重跑整套。
- 真实 `InteractiveMode` + memory terminal：compact 空闲 0 行；摘要 + OMP 显示为上游边框内的 2 行内容（含边框共 4 行）；切到 clean 后 0 行，切回 compact 恢复；边框头部保留 band 标题和 pin；tray caption 保持。
- Compact 输入框 Up/Down：compact 拦截器放行 up/down；`CompactDock.handleKey` 对二者返回 false（单测包含已展开 diff 的情形）；diff 保留 PageUp/PageDown/Home/End/Esc。
- 内容行状态字形：运行中 spinner、成功 `status.success`、失败 `status.error`、取消 `status.pending`；颜色随行 tone；摘要/OMP 行无图标；单测覆盖运行、成功、失败、取消。
- 差异区：compact 在输入框上方实时区默认显示本轮 edit/apply_patch 差异（含 Bash 单一嵌套派发），复用上游编辑卡片（头部、`+N/-M`、编号 diff 行），按实时可用高度裁剪并滚动，`Ctrl+O` 收起/展开，PageUp/PageDown/Home/End 滚动、Esc 折叠；不改写转录、不因新消息重放历史。`coveredDiff` 去重层已删除（会话已在预览前丢弃被 diff 覆盖的文件输出）；未验证真实 PTY 滚动手感。
- 12.6 真实 `InteractiveMode` + memory terminal（`interactive-terminal-e2e.test.ts`，12 pass）：Alt+O 模式来回与 compact 高度恢复；compact 上游边框（`Compact` 头部、上下边框闭合）；120×10 短终端下边框仍闭合且输入框可用；运行任务行→冻结 `done` 后高度不变，工具输出替换任务行；`renderSessionContext` 的 `restore` 路径恢复摘要与 OMP 行。`bun run test:changed` 最终 9651 pass / 0 fail。未验证：真实第二个会话的切换本身（仅覆盖会话切换共用的 `restore` 路径）。
- 未验证：真实 PTY 中的焦点与会话切换（内存终端已覆盖共享的 `restore` 路径）；10.14 待 12.7 复跑。
- 收口（review 修复后）：`bun run check` EXIT 0；`bun run test:changed` 9651 pass / 241 skip / 0 fail（9892 tests / 906 files）；e2e 12 pass（含 diff 的 Up/Down、PageDown 尾部、PageUp、Esc）、compact-dock 15、preview 2、diff 2（含首卡超高 `+N more files`）、pin 2、tray 15。差异为实时编辑卡片、默认可见并按可用行裁剪滚动；未写入转录，不触发历史重放。

## 11.14 底栏模型与思考等级

- 根因：`dev` 在 `config/fork-setting-defaults.ts` 把 `statusLine.compactThinkingLevel` 覆盖为 `false`；迁移只保留了设置定义，没有恢复该默认值，于是沿用上游的 `true`，底栏把等级折进模型图标。
- 修复：`modes/settings.ts` 的 `cfgStatusLineCompactThinkingLevel.default` 由 `true` 改为 `false`；不重建已删除的默认值覆盖表，不改底栏分组、渲染器或紧凑五行状态区。用户显式开启仍走原有紧凑图标路径。变更记录在 `packages/coding-agent/CHANGELOG.md` 的 `[Unreleased]`。
- 真实终端（`interactive-terminal-e2e.test.ts`，真实 `InteractiveMode` + memory terminal，13 pass）：默认底栏行为 `⬢ Sonnet 4.5 · ◒ high`，模型名在前、等级字形与文字在后；`setThinkingLevel(medium)` 后同一行就地重绘为 `· ◑ med`；切到不支持思考的 `openai/gpt-4.1-mini` 后同一行只剩模型名，无等级字形。
- 渲染分支（`test/ui/status/status-line.test.ts`，7 pass）：固定等级 `high` 在默认设置下渲染为模型名后的 ` · <等级>` 后缀，显式开启 `compactThinkingLevel` 后改为模型名前的等级图标且不再出现分隔点。
- 模式覆盖：该设置定义没有 `isCompanyOffline()` 或模式分支，普通和公司内网模式读到同一默认值，差异只在符号预设；渲染分支测试使用内网预设 `unicode` 覆盖该渲染。
- 门禁：`bun run fmt:ts`、`bun run check` 均 exit 0（Rust 半边只有既有的 `serde_json` unused 依赖警告）。
- 未验证：未另起真实内网会话的 PTY 验收（该设置无模式分支，内网渲染由 `unicode` 预设用例覆盖）；未验证 `omp-native` 原生渲染路径的同一行视觉，原生与终端共用同一 `pieces` 投影。

## 12.7 五行状态区与实时差异收口复跑

- 基准：工作树 @ `e14cc129014b`（含本变更未提交改动）。五行改版后旧「紧凑两行活动」证据（10.10–10.13、11.9 中记录）不再引用，以下为本轮复跑结果。
- compact 单测 25 pass / 0 fail：`modes/compact-dock.test.ts`（任务行 wait/background 顺序与 `+N`、终态冻结并停扫光、工具组 1 标题 + 2 行正文、正文变短保持高度、隐藏模式后保留并按截止时间冻结、裁剪后仍保留三行、展开 diff 时放行 Up/Down、OMP 行维护与停止、调用准备期不重复工具名、job 标签清洗、压缩与停止动作、失败／取消字形、运行 spinner→终态字形、`/clear` 归零、失败与中断的重试提示）、`modes/compact-tool-output-preview.test.ts`（`/clear` 后仍读取会话保留正文并映射取消状态、保留截止后隐藏）、`modes/compact-file-diff.test.ts`（默认绘制上游卡片并按可用行裁剪、`restore` 后保留）、`compact-modes.test.ts`。
- tray/pin 46 pass / 0 fail：`interactive-mode-tray.test.ts`、`tray.test.ts`、`interactive-mode-session-pin.test.ts`，确认改版未改变 native tray caption 与 pin 行为。
- 真实 `InteractiveMode` + memory terminal 13 pass（`interactive-terminal-e2e.test.ts`）：12.6 的模式来回与高度恢复、上游边框闭合、120×10 短终端可输入、运行任务行→冻结 `done` 高度不变、工具输出替换任务行、`restore` 恢复摘要与 OMP 行，以及 11.14 新增的底栏模型／等级用例。
- 对 10.14 紧凑审核点的结论：10.10 的启动恢复／焦点／`/tree` 重放保留最新调用由 12.6 的 `restore` 用例与 preview 单测覆盖；10.11 的跨显示与焦点保留由「隐藏模式后保留并按截止时间冻结」覆盖；10.12 的后台作业优先与终态由任务行用例覆盖；10.13 的过滤与运行/成功/失败/取消投影由 preview 与状态字形用例覆盖。以上在五行改版后仍成立。
- 高度裁剪：`compact-file-diff.test.ts` 断言卡片按可用行裁剪（超高时显示 `+N more files`），e2e 在 120×10 下边框仍闭合、输入框可用。
- CHANGELOG：`packages/coding-agent/CHANGELOG.md` 的 `[Unreleased]` 已覆盖五行区块与模式隔离、状态字形、实时差异默认可见且裁剪、`Ctrl+O`／`Esc`／PageUp 等键、输入框 Up/Down，以及 11.14 的底栏默认变化；本轮补全五行区块「只按内容增长并保留到新会话」的表述。
- 未验证：真实 PTY 中的滚动手感与逐帧动画观感、真实焦点／会话切换本身（仅覆盖共享 `restore` 路径）、原生渲染路径目测。10.14 的完整切换门槛仍被 11.10、11.12、11.13 和最终发行产物阻塞。

## 12.13 六行状态区验收

- `bun run --cwd packages/coding-agent check:types` 通过；六个定向 Bun 测试文件 45 通过、0 失败：紧凑状态区、真实 `InteractiveMode` 终端、独立实时差异、编辑路径提取、活动工具状态和远程会话视图。
- 终端验证覆盖六行满载、无输出也显示合格调用、路径与意图、删除／移动字形、无工具正文、短终端闭合边框、模式来回和冻结；单测覆盖等待任务优先、`+N (/jobs)`、隐藏工具排除、失败与取消。
- 本轮不运行 10.14 的发行产物与 CentOS 7 验收；真实 PTY 和 native 渲染未另行目测。

## 第 14 节 cad32664e 复查收口

- 基准：`cad32664ee` 的复查发现；固定上游基线 `828ffec8b1`。
- 门禁：`bun run fmt`、`bun run check` exit 0（仅既有 `serde_json` unused 依赖警告）；`bun run test:changed` 打印基线 `828ffec8b1` 并运行 9690 pass / 241 skip / 0 fail（9931 tests / 912 files）；`bun run test:rs` 6774 passed / 21 skipped / 0 failed。
- 定向测试：14 个文件 139 pass / 1 skip / 0 fail，覆盖 Eval 编码失败与取消输出、embedding 路由隔离、Python 回退环境、Todo HUD、原子替换 ENOENT 重试、代理重定向语义、tree 键冲突和子代理 recent output。
- 14.11/14.14 已补验证：Windows x64 上 `atomic-file.test.ts` 2 pass；`task-recent-output.test.ts` 1 pass，真实 `[took 2.5s]`/`[exit code 0]` 保留，生成截断提示仍被剥离。
- `USER_FEATURES.md` 已同步 UF-01、UF-05、UF-37、UF-43、UF-46、UF-47、UF-48、UF-58、UF-59。
- 10.14 仍需在本节改动后的候选提交上重跑；11.10、11.12、11.13 仍未完成。普通用户 embedding 默认保持多语言，产品决定未变更。

## 验证报告复核

基准为 `main@24aa3a5b5b` 加本轮工作树改动。环境为 Debian 13 x64（glibc 2.41），源码 CLI 复用 npm 同版本的 Linux baseline addon（19.4.0）。源码 CLI 的 `--smoke-test` 返回成功。本轮证据对应源码入口和当前工作树。独立发行产物的验收仍待执行。

- **规格和生产差异。** 本轮核对了改动的生产入口、对应规格和 `USER_FEATURES.md` 的相关条目。生产差异对照的是本地 `refs/heads/upstream@256b3211bc`。关闭重命名检测时，两个提交间有 13,169 个路径变化，其中 12,762 个在 `vendor/` 之外。按 `packages/`、`crates/`、`scripts/` 下的生产源码和脚本扩展名筛选，排除测试、夹具、基准和示例目录后为 5,847 个路径。该范围尚待最终候选逐项复核。上游缺陷规格另外参照远端跟踪引用 `aa144e7187`，保留 19 条仍存在的问题及各自受影响基线。
- **目录和更新。** 模型目录与发行下载的 44 个定向测试通过。自签名回环服务上，普通请求拒绝同一证书，构建服务和 CNB 更新请求成功读取发行元数据、解析跳转并验收下载产物。内网目录使用静态定义，普通模式的 HTTP 拒绝诊断仍保留为单独文件。
- **公司模型。** SDK、CLI 恢复与子代理的 119 个相关测试通过。真实 CLI 收到本地公司模型端点的 401 后发出明确错误，共记录一次公司请求和零次公网候选请求。
- **终端和 Autopilot。** 真实 `InteractiveMode` 与紧凑区的 33 项定向测试通过，覆盖正在运行的旧工具、同一历史路径的压缩重绘、实际 `/tree` 回跳，以及压缩取消和重试结果。另有 100 个 Autopilot 相关定向用例通过，覆盖完整工具批次、压缩续跑、有效推荐及无推荐的同表单重复调用。DT 批量命令的 5 个原有用例通过。
- **发布和安装。** WSL 脚本的 `flock` 参数在 Linux 真正运行两进程验证：竞争进程被拒绝，持有者异常退出后下一进程取得锁。临时目录中的真实文件验证覆盖硬链接拒绝、回滚备份保留及成功后清理旧映像。Linux 安装器在回环 HTTPS 隔离源上安装通过校验的产物，给出 PATH 遮蔽提示，拒绝较新附件中的错误哈希并保留旧安装。真实脚本的非法标签分支在无网络请求时失败，安装日志清理到 20 条，删除超过 5 天的旧日志并保留活动日志和普通应用日志。Windows 系统锁、占用替换、PATH 写入失败和真实 CNB 部分上传待验收。
- **根测试入口。** 当前仓库固定基线为 `b28a3d938d`。同一根脚本在小型隔离 Git 仓库验证合并基线、测试选择和子进程环境，默认峰值 8 worker，传入 `--parallel=2` 时峰值 2。缺失、非提交、非祖先三种无效基线均返回 1，且未启动测试。
- **内置工作流。** 源码 CLI 的 `openspec validate migrate-fork-features-to-new --strict --json` 返回 valid，未初始化项目的 context/list 返回 `no_openspec_root` 且不写入目录，临时补齐源码 CLI 所需的 `ora` 和 `cross-spawn` 后，显式运行 `openspec init --language zh-CN` 成功，随后 context 识别正确的仓库根。Superpowers 允许的 `sdd-repo` 脚本返回仓库根，清单外脚本被拒绝。OpenWiki 无凭据帮助、预览、可视化 HTTP 访问和导出通过，验证了子目录默认从仓库根查找 Wiki、显式路径仍相对当前目录。查询工具的开关及工作区列举通过，生成、续跑及有效搜索／读取留待同一独立产物验证。

- **整仓与最终定向复验。** `bun run test:changed` 以 8 worker 执行 1,024 个文件，10,483 项通过、135 项跳过、57 项失败。失败包括并行超时、受管浏览器拒绝导航、目录覆盖和缺失生成资源。最终工作树的 16 个相关文件单独复跑，524 项全部通过，含终端回跳、聚焦工作区、计划审查、Autopilot、选模、更新和 DT。补齐锁定版本的 `gifenc` 后生成 Browser Relay 测试资源，其安装测试 12 项通过。锁定版本的格式检查、lint 和严格规格验证通过。coding-agent 类型检查仍因工作区依赖及未改动文件的诊断失败，例如缺少 Chrome 类型和 OpenTelemetry 导出不匹配。本轮修改涉及的类型检查文件没有诊断。

**归档状态。** 10.14 仍待最终候选的完整生产差异复核与 WSL2 CentOS 7 运行验证；11.10 仍待两平台的隔离编号房；11.12 仍待同一独立产物的 OpenWiki 全流程；11.13 仍待 Windows 故障场景和最终安装候选复验。本轮保持变更目录待归档。
