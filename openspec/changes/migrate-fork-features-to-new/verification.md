# 10.14 切换前审核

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
