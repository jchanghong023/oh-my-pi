# fork-release-tooling Specification

## Purpose

规定 CNB 发布和 SDK 打包入口，让维护者完成 CNB 资产发布以及 Windows/Linux x64 SDK 交付。

## Requirements

### Requirement: CNB 发布入口

根 `package.json` MUST 提供 `cnb` 脚本，以 Windows x64 为协调端，按 `--repo`、`--tag`、`--asset`（可重复）发布 CNB 资产；`--help` MUST 说明默认来源、标签和四个默认资产。

#### Scenario: 资产选择与双主机构建
- **WHEN** 用户选择 Windows 或 Linux 资产
- **THEN** 只构建并覆盖所选的现有资产；Linux 资产在 Ubuntu-26.04 WSL 中构建。
- **AND** 同时构建 Windows 和 Linux 资产时，两端的 Git 提交和 Bun 版本／修订必须一致，否则拒绝发布。

#### Scenario: 含类型声明导出的独立版构建
- **WHEN** 使用 Bun AOT 构建 Windows x64 modern 或 Linux x64 baseline 独立版，随包模块通过显式路径或通配符导出 TypeScript 类型声明
- **THEN** 构建 MUST 保持 AOT 并生成能正常报告版本的可执行文件；不得将仅指向 `.d.ts`、`.d.mts` 或 `.d.cts` 的入口作为运行时模块加载
- **AND** 同时提供类型声明和运行时代码的入口仍可加载其运行时代码，随包交付的类型声明保持不变。

#### Scenario: 发布前校验与失败可见
- **WHEN** 工作树或子模块不干净、身份不一致、上传地址非 HTTPS、或发布失败
- **THEN** 拒绝继续并给出可识别的原因；上传令牌和签名 URL MUST NOT 出现在命令行、日志或错误输出中。

#### Scenario: 并发发布
- **WHEN** 同一工作树已有发布在运行
- **THEN** 第二个发布被拒绝。持锁进程退出后，下一次发布可取得锁。

#### Scenario: 所选附件的上传结果
- **WHEN** 发布脚本补传所选附件
- **THEN** 保留现有发布标题和标签。部分上传时分别报告已确认和未确认的附件，整次发布以失败结束。

#### Scenario: 通用发行调用不受 CNB 限制
- **WHEN** 原 GitHub 发行矩阵或 Metaharness 请求共享构建器已有的非 CNB 目标，或 Windows 通用发行仅提供 baseline addon
- **THEN** 共享构建器支持原目标及对应 addon，不将 CNB 的双平台限制施加给这些调用；CNB 入口仍只选择 Linux x64 baseline 和 Windows x64 modern。


### Requirement: 原生核心包的发布内容

发布原生核心包 MUST 包含加载链静态导入的全部 native 模块及类型声明，确保安装后的包可被导入。

#### Scenario: 校验原生核心包清单
- **WHEN** 生成原生核心包的发布清单
- **THEN** `native/loader-state.js` 的同目录静态导入（含 `offline-root.js`）及对应类型声明都在清单中；缺失文件会使发布包导入失败。

### Requirement: SDK 打包入口

根 `package.json` MUST 提供 `pack:sdk` 脚本，在 Windows 或 Linux x64 上生成 ZIP 和 SHA-256。

#### Scenario: 打包内容
- **WHEN** 用户执行 `bun run pack:sdk [输出.zip]`
- **THEN** 只打包受 Git 跟踪的仓库文件（排除 `bench`、`test`、`examples`）和与当前 `pi-natives` 版本匹配的原生 addon；生成包含格式版本、OMP 版本、提交、Bun 版本、平台、架构和 addon 名的 `omp-sdk.json`，并输出 ZIP 的 SHA-256。

#### Scenario: 缺少前置条件
- **WHEN** 没有受支持平台或架构、或原生 addon 缺失／版本不匹配
- **THEN** 拒绝打包并指出缺少的前置条件，不产出不完整的 ZIP。

### Requirement: 源码启动保留当前工作目录

`bun run dev` 和 `bun run devNoRust` MUST 与直接运行 `omp` 一样，默认使用执行命令时所在的目录作为工作目录。

#### Scenario: 从仓库根目录或子目录启动
- **WHEN** 用户在仓库根目录或能调用根脚本的子目录执行任一启动命令
- **THEN** OMP 从该目录解析相对路径，不切换到 `packages/coding-agent`，也不把子目录替换为仓库根目录。

### Requirement: Windows 免编译启动使用当前安装版

`bun run devNoRust` MUST 从找到的 Windows 安装版 OMP 取得匹配的原生组件，不得用历史缓存推断当前安装版的构建。

#### Scenario: 找不到安装版
- **WHEN** 指定的 `PI_INSTALL_DIR` 中没有安装版 `omp.exe`，或未指定目录且在 `PATH` 和默认安装目录中均未找到安装版
- **THEN** 明确提示如何指定安装版目录并停止启动；即使存在同版本缓存或项目已有可用组件，也不替换项目组件、不启动源码会话

### Requirement: 原生构建恢复副本

本地原生 addon 构建 MUST 保留失败安装所需的恢复副本，MUST NOT 在下一次构建开始时删除尚未确认对应替换成功的旧副本。

#### Scenario: 替换、回滚及下次构建均失败
- **WHEN** addon 替换失败且无法回滚，随后重试构建也失败
- **THEN** 错误报告的恢复副本仍存在，用户可以从该路径恢复原 addon。

#### Scenario: 后续替换成功
- **WHEN** 同一 addon 的后续替换成功
- **THEN** 才可清理对应旧副本；其他尚未解决的恢复副本保留。
