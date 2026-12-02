# 10.14 切换前审核

> 最新结论见末尾「最终生产复核后的匹配产物」；其余章节保留各自基准下的历史结果，不把修复前失败、不匹配候选或跳过项算作通过。本次规定的必需验收与整仓测试门禁的结论分开记载。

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

## 12.15 紧凑思考摘要独立于正文开关

- Windows x64、Bun 1.4.4 当前工作树：`bun test packages/coding-agent/test/modes/compact-dock.test.ts packages/coding-agent/test/interactive-terminal-e2e.test.ts`，36 pass / 0 fail（241 次断言）。
- 覆盖摘要出现前后切换 `Alt+P`、隐藏正文时继续更新摘要、恢复会话／历史重放、模式来回切换、无有效内容不占行及纯 prose 过滤。真实 `InteractiveMode` + memory terminal 验证摘要与正文开关独立，其他模式仍遵守原有正文显隐规则。
- 三个修改的 TypeScript 文件经 `oxfmt` 格式化，定向 `oxlint` 通过；`bun run --cwd packages/coding-agent check:types` 通过（5,930 个文件无类型错误）。coding-agent 的 `[Unreleased]` 已同步。
- 以上纳入 10.14 的紧凑源码验收证据，不替代最终发行产物验收。未另行执行真实 PTY 或 native 渲染目测。10.14、11.10、11.12、11.13 保持未完成；现有独立产物早于本轮改动，隔离编号房服务未运行。

## 本机独立产物验收

### 候选与证据边界

- Windows 工作树基于 `bef01966c2cd565aeb002e63fa32fb95ba2a819b`，Bun `1.4.4+38afee6c84fcf48c0edb2466aa4b27d287a59c30`。复用发行编译器和真实嵌入资源，在系统临时目录生成独立产物；没有发布、替换日常安装或覆盖 WSL 源码。
- 不可变产物位于 `F:/Temp/User/omp-local-acceptance-K4Epnl/candidates/stable/`。Windows SHA-256 为 `6912bcd0a9a1e681cbf9c10d68c45afbc6b001eb36b10b31f6bf0aa164f398ad`，Linux 为 `238c5b64b1aafbc0ef3805c2ada7690c3a6a147c9f9389f2175dbe54796cf2e3`。嵌入的 native 包均为 19.4.0，分别为 Windows modern 和 Linux baseline；Linux 产物最高 GLIBC 要求为 2.17。
- 构建期间 `src/vibe/runtime.ts` 有并行修改，重试时源码摘要仍发生变化。因此以下结果证明这些特定产物的行为，不证明 Windows/Linux 是最终源码冻结后的匹配发行对。构建来源和摘要见同目录 `manifest.json`、`source-before.log`、`source-after.log`。

### 11.13 隔离安装

- Windows 与 Ubuntu 均通过真实回环 HTTPS 元数据、302 跳转和上述真实二进制的下载、SHA-256 校验与安装。Windows 安装前后的同一 RPC 进程仍响应，实际禁止删除共享的文件句柄导致安装失败时，旧程序和已验证下载均可运行。
- Windows 替换失败恢复旧文件；回滚也失败时保留两份可运行的恢复文件和保护标记。注入 PATH 写入拒绝后记录 `partial`，已安装程序仍可按绝对路径运行。测试仅隔离发行地址及用户环境写入边界，没有改真实用户 PATH 或安装脚本。
- Linux 的未更新附件只请求元数据；同标签较新附件更换 inode、提示旧进程且旧 RPC 进程继续响应。错误哈希被拒绝并保留旧安装；最终 `mv` 故障返回 73，保留旧程序和已验证候选。PATH 仅打印手动配置指引，`.bashrc`、`.profile` 保持不变。
- 两平台从 27 个安装日志中保留 19 个，满足最多 20 个的上限；删除 5.1 天前的非活动日志，保留 4.9 天日志、仍活动的旧日志及应用日志。最初临时夹具误把“最多 20 个”断言成“恰好 20 个”，改按实际上限合同后定向复验通过，未修改产品保留逻辑。
- Windows fixture 中 curl 主通道报 `no URL specified`，真实 Invoke-WebRequest 回退成功；不将该结果表述为 curl 主通道通过。运行日志为临时目录下 `install/windows-run.log`、`install/windows-retention-run.log`、`install/linux-complete-run.log`。服务、子进程、临时执行脚本和安装 fixture 已清理；保留日志及产物。本项安装行为证据完成，最终发行资格仍由 10.14 判断。

### 11.10 编号房

- 未找到提供 `/api/collab2/rooms`、`/api/collab2/lookup` 的生产隔离服务；仓库开发 relay 的 `/r/<id>` 不能代替编号房服务。未伪造服务来宣布端到端通过，11.10 保持未完成。
- 现有 `collab/controller.test.ts` 的七个生命周期用例在 Windows 上 7 pass / 0 fail，使用内存 relay，仅作为共享控制器证据。
- Ubuntu 旧 checkout `42a14391b9` 为 3 pass / 4 fail：19.2.1 modern addon 与 19.4.0 源码不匹配，另有 registry spy 栈溢出。CentOS 的额外挂载目录源码尝试在导入时因无 Linux addon 失败，不满足 `/root/oh-my-pi` 的指定源码入口，也不计为 CentOS 验收。没有为消除这些结果修改旧源码或重建原生库。完整日志位于 `rooms/{windows,ubuntu,centos7}-controller.log`。

### 10.14 运行与范围复核

- Windows x64 和 WSL2 CentOS 7（x86_64、glibc 2.17）均实际执行上述独立产物的 `--version`、`--smoke-test`、`openwiki --help`，全部退出 0，版本为 `omp/19.4.0`，烟测返回 `smoke-test: ok`。CentOS 仅复制已构建的二进制到独立临时目录，SHA-256 与 Windows 留存的 Linux 候选一致；烟测临时目录已清理。
- 本地 `upstream@828ffec8b125` 正确跟踪 `upstream/main`，远端地址符合仓库规则。针对已提交候选的生产差异，排除 vendor、测试、夹具、基准及示例后列出 1,380 个源码／脚本路径和 262 个其他路径，并交叉检查 59 条功能清单；仅对选定入口完成静态追踪，没有完成全部差异的逐行批准。独立的工作模式变更不因并行存在而认定为迁移越界。
- **实际失败：** 同一 Windows 独立产物、隔离配置、`OMP_OFFLINE=1` 下，`update --check` 返回 1 并报告离线禁止；`update --plugins --check` 却返回 0 和 `[dry-run] All marketplace plugins are up to date`。插件分支在 `commands/update.ts` 先分派，未进入普通更新的离线门控。该观察不证明访问了公网，但证明整个命令没有按内网禁令停用。本轮只记录缺陷，未修改实现。
- **文档不一致：** 当前 `USER_FEATURES.md` 的 UF-52 仍声称隐藏思考会过滤摘要，与已验收的 12.15 合同冲突；未在本轮擅改受保护的功能清单。
- 已提交候选的静态复核另提出需对最终源码确认的事项：Modules 初始化选择可能替代用户 shell snapshot、Claude 用户技能默认和内置双顾问未进入功能清单、Vibe 运行时提醒与原提示词限定的范围不一致、UF-58 编码失败保留内核缺少明确 changelog 条目。这些不是本轮新增的运行复现结果，不以此宣称完成根因验证或修复。
- 编号房服务缺失、内网更新禁令失败、规格／清单差异和源码冻结证明未闭合，10.14 保持未完成，不确认最终切换或归档。

### 11.12 OpenWiki 全流程

- 同一 Windows 独立产物在源码树外的微型 Git fixture 上，通过既有 Codex 认证运行真实 `openwiki code --init --print --debug --modelId openai-codex/gpt-5.6-sol --planner-model openai-codex/gpt-5.6-sol`，生成两篇中文事实页及一篇导航页。凭据仅使用受支持的进程级认证输入，没有修改真实认证库、刷新或展示凭据。
- 在首篇完成、其余页面仍待处理时中断，检查点保留 `zh-CN`。以 `en-US` 恢复被拒绝且检查点未改；以原语言续跑只处理 pending 页，成功完成并写入 fixture 根目录的 `AGENTS.md` 指引。
- 将 fixture 的读数上限由 100 改为 80 并更新其 Git 基准后，真实 `--update` 及其中断续跑退出 0，清除该次检查点、记录新基准，Wiki 实际更新为 `clampReading(125)` 返回 80，格式化结果为 `80%`。独立的无变更更新探测在 20 秒测试期限内未结束，其 no-op 行为未获证明；该探测的后续检查点与此前成功更新的证据分开保存，不将超时视为通过。
- OpenCode 凭据通道实际返回 `401 api_key_expired`；没有通过修改或刷新凭据掩盖错误。另用真实 Codex 规划器搭配被拒绝的 OpenCode 页面请求，验证明确报告 skipped 页面与部分失败。
- 无模型凭据时，编译产物的公开 SDK 实际执行四个查询工具：工作区和 Wiki 列举、中文「输入限制」、英文 `saturation boundary`、混合标识符 `formatReading 百分号后缀` 的搜索，以及整页／指定小节读取。默认关闭时没有注册这些工具。查询使用明确标注的手写 Wiki fixture，不冒充模型生成内容。
- 同一产物通过只读预览、禁用本地遥测状态、子目录默认选择仓库根 Wiki、显式相对路径选择子目录 Wiki、SSE 磁盘刷新和两种路径的静态 HTTP 导出。真实 Chromium 打开可视化页面并点击节点，观察到图、链接、中文正文及刷新标记；截图 `F:/Temp/User/omp-sshots-15e3ea11a2ea440a.webp`。可视化使用单独的手写 fixture；服务已停止。
- 证据位于临时目录 `wiki/logs/`、`wiki/logs-codex-live/`，包括 `resume-assertions.json`、`update-assertions.json`、`update-resumed.txt`、`generated-pages-after-update/`、`query-enabled.json` 及两份 `export-*-served.json`。临时执行探针已删除，生成页和日志保留。

### 当前收口状态

以上为修复前的独立产物验收记录。当时 11.12、11.13 已完成，10.14、11.10 尚未完成；没有修改日常安装。后续产品修复、编号房验收方法及匹配发行产物的实际结果见下节。

## 第 16 节修复后的同源冻结产物验收

### 来源与发行产物

- 来源提交为 `bef01966c2cd565aeb002e63fa32fb95ba2a819b`。本轮修复包含未提交代码，不能把修复归因于该提交；实际输入以不可变快照及逐文件摘要为准。
- 冻结目录为 `F:/Temp/User/omp-local-acceptance-K4Epnl/candidates/frozen-20261202-012102-73908/`，共 5,523 个输入文件，快照 SHA-256 为 `115c220bcfb04a77ea93534f7709c76de595822364300d5d4ada874e7dd64573`。`source-manifest.json` 记录逐文件摘要与依赖身份，`build-manifest.json` 记录全部五个产物、目标和 native 摘要。
- Windows/Linux CLI、Windows/Linux 编号房探针及 Linux Modules 探针均使用已有发行编译入口，从同一冻结输入构建；匹配的 native addon 均为 `19.4.0`。构建前后源码及依赖清单检查通过。前一次缺少构建输入／虚拟模块插件的失败快照另存保留，不充当通过证据。

| 最终 CLI | 目标 | SHA-256 |
|---|---|---|
| `omp-windows-x64.exe` | `bun-windows-x64`，Windows modern addon | `a34d78bdc9e3953cdba90161e4de1155c8f0399ec3e3e2de27190c4180eda789` |
| `omp-linux-x64` | `bun-linux-x64-baseline`，Linux baseline addon | `19ea92309e67e4d7cab1b35890837bc0547578ed67f208e5ec71a80486d3f4ca` |

### 编号房：本地隔离的真实协议验收

- 按更新后的设计与规格，验收不再依赖生产编号房服务。使用维护真实注册、查询及连接生命周期的本地 HTTP/WebSocket 协议适配器，执行生产编号房客户端、控制器、命令分派、`AgentSession` 和会话恢复路径。适配器不是生产服务，也不是按预设结果直接返回成功。
- 主持模型使用进程内确定性流和临时凭据，来宾不需要模型登录；模型输出只控制推理侧，不替代传输、会话状态或路由。退出场景实际启动并终止主持子进程。
- Windows 源码入口 `bun test packages/coding-agent/test/collab/numbered-room-acceptance.test.ts`：1 pass、0 fail。最终 `numbered-room.exe` 与 CentOS 7 的最终 `numbered-room` 均实际运行，退出 0，输出 `Numbered-room loopback acceptance passed (not production deployment verification)`。
- 两个平台均完整执行：两位免登录来宾实时同步；来宾消息在主持会话执行；离开恢复原本地会话且另一来宾保持连接；占用、房间不存在及非法参数拒绝；stop、主持切换会话、主持进程退出及网络断线后的旧房号失效。没有跳过必需场景。
- 生产服务部署及生产网络连通性不在本地功能验收结论内，未声称已部署或已通过生产环境联调。

### 产品缺陷修复与复验

- **内网更新禁令。** 在插件分派前拒绝公司内网更新。更新命令与插件 dry-run 的相关测试 29 pass、0 fail；测试参数类型修正后，3 个分派回归用例再次全部通过。最终两平台 CLI 的 `update --check`、`update --plugins`、`update --plugins --check` 在 `OMP_OFFLINE=1` 下均以退出 1 明确拒绝；普通模式 `update --plugins --check` 均退出 0。负向场景的非零退出是预期结果。
- **Modules 与用户 Bash 状态共存。** 用户快照不再被站点初始化脚本替代。Windows shell snapshot／Bash executor 相关测试 48 pass、0 fail；35 个既有 POSIX 限定用例在 Windows 跳过，不计为 POSIX 通过证据。CentOS 7 实际运行最终 Modules 探针：先预热普通快照，再加载含引号路径的初始化脚本，验证模块函数与用户函数、别名、shell 选项、环境和 PATH 共存；另经实际 Bash executor 验证无站点脚本时保留用户状态。两条路径均通过。
- **Windows curl 主通道。** 系统代理返回空 URI 时不再传入空 `--proxy`。PowerShell 7.6.10 的真实系统代理解析场景和 Windows PowerShell 5.1.26100.9818 的可控空代理场景均经实际 curl HTTPS 下载取得 200，未走备用通道。另注入一次 HTTP 503，确认 curl 退出 22 后实际 Invoke-WebRequest 回退取得 200。记录为 `install/curl-repair-result.log`，不再用回退成功冒充主通道通过。
- **功能范围与用户文档。** UF-01／52／54 区分摘要和思考正文；UF-60／61 补记 Claude 用户技能和内置双顾问；UF-58 补记编码失败保留 Eval 内核。独立提交的既有 Vibe worker 周期提示保留实现，另记 UF-62，与 4.9 的提示词调整区分，不覆盖并行工作模式变更。

### 最终运行结果与证据边界

| 验收项 | Windows x64 | WSL2 CentOS 7 |
|---|---|---|
| 编号房全部指定场景 | 通过 | 通过 |
| `--version` | `omp/19.4.0` | `omp/19.4.0` |
| `--smoke-test` | `smoke-test: ok` | `smoke-test: ok` |
| `openwiki --help` | 退出 0 | 退出 0 |
| 普通插件更新预览 | 退出 0 | 退出 0 |
| 三条公司内网更新禁令 | 均按预期拒绝 | 均按预期拒绝 |

- CentOS 实际环境为 `CentOS Linux release 7.9.2009 (Core)`、`glibc 2.17`。只复制编译后的三个二进制到 `/tmp/omp-final-frozen-20261202-012102-73908/`，没有从 Windows 覆盖 `/root/oh-my-pi` 源码。
- Windows CLI 完整输出见冻结目录 `windows-runtime.json`；CentOS 编号房、Modules 和 CLI 的完整输出见 `centos-runtime.log`。所有本节运行项目均通过。
- 临时构建驱动、安装器复现脚本、CentOS 执行脚本和工作树中的一次性 Modules 探针已清理；保留冻结源码、逐文件摘要、构建日志、二进制和运行证据。清理后 `check:types` 检查 5,946 个文件，0 类型错误。
- 11.12 的真实模型生成／续跑／更新、查询和浏览器可视化／静态导出，以及 11.13 的实际安装故障场景，沿用前节已取得且相关实现输入未变的证据。本节没有以帮助输出代替这些功能验收，没有更新日常安装。

## 最终生产复核后的匹配产物

### 全范围核对与第 17 节修复

- 比较基线保持为本地 `upstream@828ffec8b1250c7da95df78d6ce27857ae9a8df7`；本地 `upstream/main@b28a3d938dfc2dc51a94c4e068e7f5041f77379a` 仅用于识别原样继承的上游 blob，没有替换比较基线。完整路径归类见前一冻结目录的 `runtime-path-coverage.json` 和 `remaining-production-path-coverage.json`。继承代码按身份归类，fork 残差按功能合同核对；未逐行审查所有上游代码，也未审查 vendor 内容。
- 运行时范围记录 1,298 个生产路径，其中 1,003 个原样继承、295 个残差；其他范围 ledger 记录 3,755 个范围路径，并区分继承、fork、验收资源、native 输入和删除。独立工作模式 UF-63–65 与迁移范围分开。
- 六个具体缺陷及 Todo 指引范围缺口已按第 17 节闭合，不再沿用旧候选的 incorrect 结论作为最终状态：前置启动参数后的子命令原样转发；`/tree` 不残留旧轮 Diff；实时和历史都收集成功的 Bash 嵌套文件编辑；共享发行目标恢复且 CNB ISA 选择保持独立；Native 恢复副本跨失败重试保留；AI changelog 不再错误承诺发行元数据严格校验证书；独立 Todo 指引另记 UF-66。

| 定向检查 | 实际结果 |
|---|---|
| Profile 与 CLI 调用者，14 个文件 | 129 pass、2 个原有 Windows 平台跳过、0 fail |
| Compact Diff 与真实 InteractiveMode 内存终端，2 个文件 | 最后修正导航类型后 21 pass、0 fail |
| 发行分派、native 嵌入与恢复副本，3 个文件 | 29 pass、0 fail |
| Bun 规范化 musl 目标修正后的发行分派与嵌入，2 个文件 | 28 pass、0 fail |
| Coding Agent 类型检查 | 5,946 个文件、0 错误 |
| Native 类型检查 | 95 个文件、0 错误 |
| 发行脚本与导入闭包类型检查 | 25 个文件、0 错误 |

- 两个原有跳过项分别是「移除当前工作目录后拒绝重启」和「POSIX PID 1 不被判为孤儿」；它们在 Windows 的既有平台条件未改，不计通过。新增的子命令、Diff、发行分派和恢复副本回归场景未跳过。
- Root 脚本使用 `bun check --no-script -p tsconfig.tools.json --composite false scripts/ci-release-build-binaries.ts scripts/cnb-build.ts scripts/ci-release-build-binaries.test.ts` 检查语义类型与导入闭包，未修改项目配置；关闭 composite 仅用于这次按文件过滤的非产出语义检查，允许跟踪原有跨项目导入。musl 目标按已安装 Bun 类型声明使用 `bun-linux-x64-baseline-musl`。
- 发行矩阵验的是八个原目标、Metaharness ARM64 参数、CNB 双目标及错误拒绝的实际分派／dry-run，不声称已在八种目标系统运行二进制。Native 故障验证只操作隔离文件，不构建 Rust 或替换正在使用的项目 addon。Todo 合法操作及提示注入实现未改。
- 过程中的类型诊断已修正；定向 lint 与严格 OpenSpec 校验通过。完整测试输出保存在 `candidates/task17-*.log`。

### 最终来源与两平台运行

- 最终目录为 `F:/Temp/User/omp-local-acceptance-K4Epnl/candidates/final-20261202-022214-73908/`，来源提交锚点仍为 `bef01966c2cd565aeb002e63fa32fb95ba2a819b`，实际修复输入以冻结字节为准。5,589 个文件的快照 SHA-256 为 `c81bfa3ae2a7ec2951c4ed6e21cbafd450bba95c6bef2de8ace69459713285a7`。
- `coverage-attestation.json` 补齐前次仅有提交证据的 29 个范围路径，全部有实际内容摘要；记录 66 个新增捕获路径、5 个带 Git 锚点的缺失路径，以及两个 ledger 中 0 个适用路径未覆盖。安装器、发行脚本、新 Native helper、UF-66 和相关 changelog 均纳入来源证明。
- 五个产物都使用相同冻结输入及现有发行编译器。构建前后源码、缺失路径、工作区 junction 与第三方 package manifest 检查全部通过。复用的 native addon 均为匹配的 `19.4.0`，记录独立摘要；本轮未重建 Rust，不把预构建 addon 冒充本轮 Rust 编译结果。

| 最终 CLI | SHA-256 |
|---|---|
| `omp-windows-x64.exe` | `97580c9c88358ac033917f4735f0d4c5b32fcf77add2ed36b7e46c014360a2dc` |
| `omp-linux-x64` | `e70862d2566139f940dbd2942267a7b11f714985c88f41f38f6a39da29881800` |

- 最后一次实际运行：Windows 编号房探针退出 0；CentOS 7.9、glibc 2.17 上的编号房及 Modules 探针均退出 0。编号房完整执行前节列出的全部必需场景，两平台都输出本地协议验收通过；未部署生产服务。
- 最终两平台 CLI 再次通过 `--version`、`--smoke-test`、`openwiki --help` 和普通插件更新预览；三个内网更新入口均按预期退出 1。Windows 输出为 `windows-runtime.json`、`numbered-room-windows.log`；CentOS 完整输出为 `centos-runtime.log`。
- CentOS 只接收三个编译产物，实际执行文件的 SHA-256 全部与构建 manifest 一致，记录为 `centos-sha256.txt`；没有从 Windows 覆盖 WSL 源码。前节安装器与 OpenWiki 的功能证据继续适用于未变的相关实现。
- 本次迁移规定的必需验收全部通过，任务 10.14 可关闭；此结论针对上述冻结候选。未替换日常安装，未发布远端资产，也未部署生产服务。

### 整仓门禁边界

并行工作模式会话另行报告：宿主 Alibaba Token Plan 凭据影响 `sdk-model-selection` 的自动默认模型用例，整仓 changed-scope 门禁仍有该失败。本轮没有将其计为通过，没有改宿主凭据、环境或上游基线测试，也没有宣称整仓测试全绿。该独立门禁与本次编号房、发行及第 17 节定向验收分开。

