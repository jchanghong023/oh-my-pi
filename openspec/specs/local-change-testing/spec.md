# local-change-testing Specification

## Purpose

规定 fork 仓库的本地变更测试入口：以记录在根 `package.json` 的上游基线 SHA 为基准，使用 Bun 原生导入图选择受改动影响的 TypeScript 测试，并按需启用文件级并行。

## Requirements

### Requirement: 按固定上游基线选择受影响的测试

根 `package.json` MUST 将上游基线记录为完整的 40 位小写十六进制 Git 提交 ID（`upstreamBaseline`）。`test:changed` MUST 以该 ID 作为 `bun test --changed` 的基准，校验格式、对应对象为提交且是 `HEAD` 的祖先，并在启动测试前打印实际基线。基线缺失、无效或不是 `HEAD` 的祖先时，命令 MUST 以非零状态退出，MUST NOT 启动 `bun test`、回退到分支名或其他远端引用、或隐式联网解析。同步上游后 MUST 在同一提交中更新该字段。

#### Scenario: 只运行受当前分支改动影响的测试
- **WHEN** 当前分支相对记录的基线有改动，且 Bun 的变更选择导入图识别到测试依赖这些改动
- **THEN** `bun run test:changed` 只运行这些测试；未合入当前 `HEAD` 的上游改动不运行。

#### Scenario: 合并提交前的 fork 改动仍被选中
- **WHEN** 同步上游时以合并提交接入新的上游基线，且 fork 改动分布在合并提交之前
- **THEN** 基线是合入的上游提交，合并提交之前的 fork 改动仍属于选择范围。

#### Scenario: 缺少有效的上游基准
- **WHEN** `package.json` 未记录基线、基线不是完整的 40 位小写十六进制提交 ID、对应对象不是提交，或基线不是 `HEAD` 的祖先
- **THEN** 命令以非零状态退出，且 MUST NOT 启动 `bun test`、退回默认基准、隐式联网或改用其他远端引用。

#### Scenario: 不依赖上游远端配置
- **WHEN** 本机没有配置 `upstream` remote，或本地分支名与上游不同
- **THEN** `test:changed` 仍使用记录的基线，结果与配置了 `upstream` 的环境一致。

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

`test:changed` MUST 作为根 `package.json` 的独立脚本入口。接入该脚本 MUST 保持 CI、`test:ts` 等现有 TypeScript 入口及 Rust 入口的分块、调度、超时、环境清理和运行范围。各入口可以独立新增测试用例。Rust 测试仍通过 `bun run test:rs` 运行。

#### Scenario: 既有入口保持原行为
- **WHEN** 使用 `bun run test:ts`、CI 测试任务或 `bun run test:rs`
- **THEN** 这些入口按各自配置运行。新增 `test:changed` 的基线选择和并行配置仅在调用该脚本时生效。
