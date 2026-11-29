# Spec Delta

## Purpose

规定 fork 仓库的本地变更测试入口：以当前分支与 `upstream/main` 的 merge-base 为基准，使用 Bun 原生导入图选择受改动影响的 TypeScript 测试，并按需启用文件级并行。

## ADDED Requirements

### Requirement: 按 merge-base 选择受影响的测试

根 `package.json` MUST 提供 `test:changed` 脚本，以当前分支与 `upstream/main` 的 merge-base 作为 `bun test --changed` 的基准。

#### Scenario: 只运行受当前分支改动影响的测试
- **WHEN** 当前分支相对 `upstream/main` 的 merge-base 有改动，且 Bun 的变更选择导入图识别到测试依赖这些改动
- **THEN** `bun run test:changed` 只运行这些测试；仅在 `upstream/main` 一侧改动的测试不运行。

#### Scenario: 缺少有效的上游基准
- **WHEN** `upstream/main` 不存在，或 merge-base 不能解析为有效提交
- **THEN** 命令以非零状态退出，且 MUST NOT 启动 `bun test`、退回默认基准、隐式联网或改用其他远端引用。

#### Scenario: 导入图之外的依赖
- **WHEN** 测试与改动之间仅有子进程、运行时文件读取等依赖，或跨 workspace 包的依赖未出现在 Bun 的变更选择导入图中
- **THEN** `test:changed` 不保证选中该测试，也不另建选择器；需要覆盖时显式运行受影响的测试文件。

### Requirement: Bun 文件级并行

`test:changed` MUST 使用 Bun 的文件级并行运行测试文件；命令行追加参数 MUST 原样传给末尾的 `bun test`，后出现的 `--parallel=N` MUST 覆盖默认 worker 数。

#### Scenario: 未指定并行参数
- **WHEN** 执行 `bun run test:changed` 且未传并行参数
- **THEN** Bun 并行运行选中的测试文件，测试文件之间相互隔离。

#### Scenario: 显式覆盖 worker 数
- **WHEN** 执行 `bun run test:changed --parallel=<N>`
- **THEN** Bun 最多用 N 个 worker 并行运行选中的测试文件。

### Requirement: 与现有测试运行标记一致

`test:changed` MUST 以 `PI_TEST_RUNTIME=1`、`BUN_JSC_useConcurrentGC=0`、`BUN_JSC_numberOfGCMarkers=1` 启动 `bun test`，与现有 CI 测试入口的测试运行时标记和 GC 设置一致。

#### Scenario: 测试启动的子进程仍识别为测试运行时
- **WHEN** 测试通过 `test:changed` 运行，并启动子进程
- **THEN** `isBunTestRuntime()` 在这些子进程中仍返回真。

### Requirement: 不改变既有测试入口

`test:changed` MUST 只新增根 `package.json` 的脚本入口；CI 配置、`test:ts` 等现有 TypeScript 测试入口、Rust 入口和现有测试分块与调度逻辑 MUST 保持原行为。Rust 测试仍通过 `bun run test:rs` 运行。

#### Scenario: 既有入口保持原行为
- **WHEN** 使用 `bun run test:ts`、CI 测试任务或 `bun run test:rs`
- **THEN** 这些入口的分块、超时、环境清理和运行范围与新增 `test:changed` 前相同。