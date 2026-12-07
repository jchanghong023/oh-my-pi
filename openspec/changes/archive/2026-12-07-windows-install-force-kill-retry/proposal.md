# Proposal

## Why

Windows 的独立安装脚本和 `omp update` 在下载并校验新二进制后，若替换 `omp.exe` 失败，当前只做有限次尝试就报错退出；用户即使愿意结束占用进程也只能手动处理再重跑。用户希望两条入口在这种失败下都先询问是否强制结束进程，得到同意后持续重试，直到安装成功。

## What Changes

- **BREAKING** Windows 上 `scripts/install.ps1` 和 `omp update` 的独立版替换：候选产物下载、校验通过后，若移开旧文件、放入新文件或回滚恢复仍失败，先询问用户是否强制结束进程。回答否或非交互环境无法提问时按现有失败路径退出并保留可用文件；回答是才结束进程。
- 强制结束的范围仅限本次目标安装目录内、可执行文件指向该目录下 `omp.exe`（含移开后的同名映像）的运行中进程；先按路径逐一核对，再结束。其他程序占用目标时不结束它们，只报告无法结束的原因。
- 用户同意后，两条入口都进入持续重试循环：每次先结束匹配到的进程，再重试失败的替换或回滚；结束失败时把进程、路径、错误原因打印到控制台并写入该入口的日志，然后继续循环。只有安装成功、用户中断或明确拒绝才退出循环。
- 现有下载与校验、旧版移开、替换失败回滚、已校验候选文件与旧镜像保留、安装日志和 PATH 部分完成报告均保持不变；强制结束只发生在用户明确同意之后。
- 更新冲突的用户可见契约：现有“从不结束占用进程”和“替换重试有统一时限”不再适用于上述用户确认后的场景；`USER_FEATURES.md` 的 UF-48、UF-49、主规格 `standalone-distribution` 和对应 changelog 须同步说明。

## Capabilities

### New Capabilities

<!-- 无新增能力。 -->

### Modified Capabilities

- `standalone-distribution`: 修改“安装占用与部分失败”要求，覆盖 Windows 安装脚本和 `omp update`：下载校验通过且用户明确同意后，可强制结束目标安装目录内的 omp 进程并无限重试替换直到成功；失败原因须可见。

## Impact

- `scripts/install.ps1`：替换流程的失败处理、交互式确认、进程匹配与结束、重试循环、错误输出和安装日志事件。
- `packages/coding-agent/src/cli/update-cli.ts` 及终端输入辅助：`omp update` 的独立版替换失败处理、交互式确认、进程匹配与结束、重试循环和错误输出。
- `openspec/specs/standalone-distribution/spec.md`：占用与替换失败的要求和场景；`USER_FEATURES.md` UF-48、UF-49 需要同步更新（本变更不直接修改该文档）。
- `packages/coding-agent/CHANGELOG.md`：记录安装与更新行为的 Breaking Change。
- 验收需要 Windows 环境构造被占用目标：两条入口分别覆盖同意、拒绝、结束失败与结束成功、非交互环境，以及替换成功后的版本、PATH 与日志检查；未改动下载、校验和回滚保护。
