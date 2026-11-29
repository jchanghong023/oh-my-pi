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
- CentOS 7 运行复验因用户禁止 WSL 未执行；当前只有“Linux 包已移除 modern addon”的静态证据，没有新的 CentOS 运行结果。

## CentOS 7 根因

- `objdump -T` 显示 `pi_natives.linux-x64-modern.node` 需要 `GLIBC_2.34`/`GLIBC_2.39`（含 `pidfd_spawnp` 等），而 `pi_natives.linux-x64-baseline.node` 最高只要求 `GLIBC_2.17`。当前嵌入的 modern addon 是较新 glibc 环境构建的，CentOS 7 无法加载。
- 强制 `PI_NATIVE_VARIANT=baseline` 仍未绕开：stats activity worker 通过 `new Worker(..., { env })` 只传 `HOME`/`USERPROFILE`/`PI_CONFIG_DIR`，替换了环境，worker 继承不到变体覆盖，仍按 AVX2 选择 modern 并崩溃。
- 采用的修复是 main 的发布输入策略：Linux 发布包只嵌入 glibc 2.17 的 baseline addon，Windows 发布包只嵌入 modern addon；`embed-native.ts` 的 `x64Variant` 过滤保证本地目录里的非目标变体不会被打进产物。没有引入 loader 的 glibc fallback，也没有依赖 Bazel 重建 modern。

## 结论

CentOS 7 的崩溃根因已在打包层修正：Linux 发布包只嵌入 GLIBC ≤ 2.17 的 baseline addon，Windows 保留 modern addon。但 CentOS 7 的运行复验尚未执行（用户禁止 WSL），因此不能确认平台已通过；10.14 保持未完成，需在非 WSL 的 Linux/CentOS 环境复验 `--smoke-test` 与 `openwiki --help` 后再确认接替日常维护。
