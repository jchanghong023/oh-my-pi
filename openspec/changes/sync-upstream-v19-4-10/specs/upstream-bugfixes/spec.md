## ADDED Requirements

### Requirement: 相对 resume 路径的 profile 归属按 `--cwd` 目标解析

从任意工作目录启动时，`--cwd <root> --resume <相对路径>` 的自动 profile 归属判定 MUST 使用与会话打开相同的目标目录解析。在上游修复前，用户 MUST 使用绝对 `--resume` 路径，或从 `--cwd` 根目录启动，使两次解析一致，避免选中错误的 profile。

#### Scenario: 从外部目录以相对路径恢复会话

- **WHEN** 在另一目录运行 `omp --cwd <root> --resume profiles/work/agent/sessions/s.jsonl`，且继承 `OMP_PROFILE=home`
- **THEN** pinned v19.4.10 的 profile 归属判定按启动目录解析，可能选中 `home` 的设置与凭据，或误报 `--profile` 冲突；使用绝对 `--resume` 路径或从 `<root>` 启动不受影响。

##### 缺陷记录

- 基线：`ef465a626f142ab7c31f812dae4a510193e31a6c`（v19.4.10）。
- 症状：从外部目录以 `--cwd` 加相对 `--resume` 启动时，自动的 profile 归属可能指向错误的 profile，导致使用其设置与凭据或误报冲突。
- 根因：pinned `packages/coding-agent/src/cli.ts:528` 对原始（可能相对的）参数直接调用 `profileOwningPath(extracted.resume)`；`main.ts:1775` 先以 `applyStartupCwd` 应用 `--cwd`，`main.ts:1344` 才用 `SessionManager.open(sessionArg, ...)` 打开会话，因此相对路径只在 opener 中按目标 cwd 解析。基线 `67e3ac158b31c811b126d7e0e201ce62c60001b7` 与 fork HEAD `be9394ba54059f6f324cfc7f5de37b2cd2813a24` 中 `profileOwningPath` 出现次数为 0，缺陷由 pinned 新功能引入，不破坏 fork 既有契约。
- 本地修复：未做。针对该上游问题的草稿补丁已撤回。
- 验证：仅静态对照 pinned 的两条路径；未运行 CLI，未观察实际错误 profile 或冲突。变通为绝对 `--resume` 路径，或从 `--cwd` 根目录启动。
- 上游状态：未提交；缺陷在 pinned release 中仍存在。
- v19.4.10 复核：仅记录上游缺陷，本合并未加入本地修复。
- 移除条件：上游在调用 `profileOwningPath` 前按 `--cwd` 目标解析相对 `--resume`，且 profile 归属与 `SessionManager.open` 的解析一致，并有覆盖从外部目录启动该组合的回归用例。

### Requirement: Spotlight 预检判定使用与实际发送一致的账户凭据

在同一 profile 存在多个有效 Stencil Cloud 登录时，Spotlight 可用性与预检判定 MUST 使用与实际请求相同的账户凭据或已解析账户状态；在单凭据实现下，MUST NOT 因只读取首个缓存凭据而把实际可用账户误判为不可用。

#### Scenario: 优先级较高的第二个 Cloud 登录已获得授权

- **WHEN** 同一 profile 有两个有效 Cloud 登录，探针把 grant 记在第二个 token 上，而预检只读第一个缓存行
- **THEN** pinned v19.4.10 可能仍隐藏 `/compact spotlight`，即使实际请求使用的第二个账户已被服务授予。

##### 缺陷记录

- 基线：`ef465a626f142ab7c31f812dae4a510193e31a6c`（v19.4.10）。
- 症状：多有效 Cloud 登录下，优先级较高的账户已获得探针 grant，但预检按首个缓存行查不到该判定，`/compact spotlight` 可能保持隐藏。
- 根因：pinned 的通用认证路径只取单个缓存凭据（`packages/coding-agent/src/stencil/credential.ts` 的通用 peek），再以单个判定查询（`packages/coding-agent/src/spotlight/access.ts`），缺少与实际发送账户一致的解析状态；没有回退到其他有效账户的机制。
- 本地修复：未做。当前实现为单凭据、单判定；fork 中曾出现的 any-valid-token union 属实验且未保留，不作为上游缺陷的本地修复，也不得作为上游行为描述。
- 验证：仅静态比对 pinned 的通用 peek 与单判定路径；未运行探针、未观察实际 compaction 结果。该 first-row 局限被接受为既有 pinned 行为。
- 上游状态：未提交；缺陷在 pinned release 中仍存在。
- 移除条件：上游预检使用与发送时一致的已解析账户或对应 token 判定，且多个有效 Cloud 登录下首次预检即可查到对应 grant。

### Requirement: Windows 全量 Rust 门禁的 omp-ast 语料样本阈值稳定

Windows 完整 checkout 上的 omp-ast 基线测试 MUST NOT 因 walker 可见语料和文件大小导致的采样量波动而硬失败；上游修复前，该失败按平台/fixture 假设记录，不得通过修改上游断言或注入语料消除。

#### Scenario: 语料采样式在 40 个文件阈值处失败

- **WHEN** Windows 全量 Rust 门禁运行 `omp-ast block::tests::pruned_walk_matches_unpruned_on_repo_corpus_sample`
- **THEN** `crates/ast/src/block.rs:1540` 的 `files.len() > 40` 在本次观测得到 38，等价性比较尚未执行即失败；该结果只观察到一次，不称为 flaky，也不归因于任意目录顺序。

##### 缺陷记录

- 基线：`ef465a626f142ab7c31f812dae4a510193e31a6c`（v19.4.10）。
- 症状：全量 Windows Rust 门禁 `cargo nextest`（命令见 `.tmp/test-rs.log:12`）为 7011 passed / 1 failed / 27 skipped；唯一失败是上述用例，失败块见 `.tmp/test-rs.log:63541–63560`。
- 根因：上游基线测试的数据相关启发式。`repo_files(Some(768*1024))`（`crates/ast/src/block.rs:1457–1507`）按 `gitignore:true`、`skip_git:true`、默认剪枝隐藏项、仅留 `.ts/.py/.rs`，先 `files.sort()`（`:1485`），再以 `len/240` 跨步取样、跳过空与 `>64 KiB` 文件、达 768 KiB 即停；38 是该语料与预算下的样本量。`files.sort()` 已归一化目录顺序，目录顺序本身不是致因。
- 本地修复（测试侧采样器）：`crates/ast/src/block.rs` 的测试辅助 `repo_files` 由按 768 KiB 字节预算跨步取样改为按样本数取样：形参 `byte_budget`→`max_sample`，先过滤空文件与 >64 KiB 文件（仍按 `files.sort()` 排序），再以 `eligible[i * eligible.len() / max_sample]` 均匀取 48 个文件；调用点 `:1534` 改为 `repo_files(Some(48))`。`files.len() > 40` 与 comparisons `> 300` 断言未降低，未注入伪造语料，未改产品 walker。此为先前“生成确定性且有界语料”方向的本地实现，不代表上游已修复。
- 验证：2026-12-10 Windows 实际环境聚焦 `bun run test:rs -E 'test(pruned_walk_matches_unpruned_on_repo_corpus_sample)'` → 1 passed / 7038 skipped、exit 0；同日 `OMP_FORCE_RUST_TASKS=1 bun run test:rs` 全量 7012 passed / 27 project skips / 0 fail、doctests 通过，`OMP_FORCE_RUST_TASKS=1 bun run check` exit 0。先前只读 blob/语料对照结论仍成立：测试 blob `7c68b85e4f82289aac2971e209e54176f5f69f8f` 与 walker 在 pin/原 fork 中一致；本轮变更仅在该测试辅助函数与调用点，未改断言或产品代码。原全量失败（38 样本）与 `.tmp/test-rs.log:12`、`:63541–63560` 保留为历史观察；历史 runner 副本存于证据目录 `pre-existing-test-rs.log`，当前 `.tmp/test-rs.log` 为通过后的运行日志。
- Windows 全量验收（2026-12-10）：真实继承 TEMP/PATH/python3、原生 19.4.10 addon，串行执行，未新增排除/过滤、未改超时或 TEMP。`OMP_FORCE_RUST_TASKS=1 bun run check` exit 0（格式/类型/静态，仅既有 unused-import/unused-dependency 告警）；`bun run test:ts` 256 chunks 全通过、0 失败；`OMP_FORCE_RUST_TASKS=1 bun run test:rs` nextest 7012 passed / 27 project skips / 0 fail、doctests 通过。全文件聚焦：plan-review 82/0、recap-journal 12/0、perf aggregate+report 12/0（两文件）、openrouter-oauth 4/0、advisor-toggle 42/0、Rust 语料样本 1/0。证据：`F:/Temp/User/omp-verify-userfix-20261210-134931-24460/final-summary.txt`（含 F1–F6、07-check、08-test-ts、09-test-rs 日志）。原全量失败 runner 日志的历史副本为该目录 `pre-existing-test-ts.log` / `pre-existing-test-rs.log`；仓库 `.tmp/test-ts.log` / `.tmp/test-rs.log` 现为通过后的运行日志。上述修复仅在当前本地工作树，上游仍为未提交/未接受，不表示后续 release 已修复。
- 上游状态：未提交；精确 pin 中仍为相同断言，不推断当前远端 tip。
- v19.4.10 复核：归为上游平台/data fixture，不作为产品缺陷或合并回归。
- 移除条件：上游调整采样或阈值使该用例在 Windows 完整 checkout 稳定通过，或不再作为门禁硬失败。

### Requirement: OpenRouter OAuth 固定端口断言遵循双栈回退契约

OpenRouter OAuth fixture MUST NOT 在生产实现允许 `portFallback:true` 时仍要求固定端口；上游修复前，该失败按 Windows fixture 假设记录，不得通过放宽产品实现或测试断言消除。

#### Scenario: 固定端口被生产回退为随机端口

- **WHEN** Windows 全量 TS 的 `packages/ai` chunk 运行 `packages/ai/test/openrouter-oauth.test.ts`
- **THEN** `:35` 期望 `"54549"`、实得 `"64088"`；后者符合 `portFallback:true` 的已广播 redirect_uri，该结果仅观察到一次。

##### 缺陷记录

- 基线：`ef465a626f142ab7c31f812dae4a510193e31a6c`（v19.4.10）。
- 症状：`bun scripts/ci-test-ts.ts local-ts` 的 `packages/ai` chunk（`bun test --parallel=8 --timeout=30000`）观测 7975 pass / 230 skip / 1 fail / 22930 expect()，8206 tests across 566 files，exit 1；唯一失败见 `.tmp/test-ts.log:50–71`。
- 根因：fixture 在 `openrouter-oauth.test.ts:7–15` 用 `Bun.serve({ port, hostname: "localhost", ... }).stop(true)` 做单地址族、事后探测，并在 `loginWith` 完成后才断言固定端口。生产 `packages/ai/src/registry/oauth/callback-server.ts:555–597` 绑定 `127.0.0.1`，并在 `ipv6LoopbackAvailable()` 时追加 `::1`；任一 companion `EADDRINUSE` 触发端口 0 回退并广播实际端口（`:408–433`）。规则 `packages/catalog/src/compat/rules/auth/openrouter.kdl:6,10,14` 与编译产物 `portFallback:true` 允许该端口；`canBind("localhost")` 不等于登录时双栈可持有该端口。54549 的实际占用/保留方未做 socket 检查，不作断言。
- 本地修复（测试 fixture）：`packages/ai/test/openrouter-oauth.test.ts` 移除 `canBind("localhost")` 的单地址族事后探测，改为在 `loginWith` 中收集 `onProgress` 消息：若未出现端口 unavailable 提示则断言固定 54549，若出现则断言实际回调端口为合法 1–65535 且不等于 54549；生产 `callback-server.ts` 的双栈绑定与 `portFallback:true` 契约未改。该实现与“验证登录流程实际广播并绑定的 loopback 回调”方向一致，仍不强制产品固定端口。
- 验证：2026-12-10 Windows 实际环境聚焦 `bun test packages/ai/test/openrouter-oauth.test.ts`（全文件、`--parallel=1 --timeout=30000`）→ 4 pass / 0 fail、exit 0；同日 `bun run test:ts` 256 chunks 全通过 / 0 失败，`OMP_FORCE_RUST_TASKS=1 bun run check` exit 0。原先 `:35` 期望 54549、实得 64088 的全量失败与 `.tmp/test-ts.log:50–71` 保留为历史观察；未做 socket 占用检查，54549 的实际占用方仍不作断言；历史 runner 副本为证据目录 `pre-existing-test-ts.log`，当前 `.tmp/test-ts.log` 为通过后的运行日志。
- 上游状态：未提交；精确 pin 中仍为相同断言与双栈回退实现。
- v19.4.10 复核：归为上游平台/fixture，不是合并引入。
- 移除条件：上游 fixture 按生产双栈契约在登录前验证端口，或按 `portFallback:true` 接受实际广播端口，且该用例在 Windows 完整主机稳定通过。

### Requirement: Windows 测试清理在删除临时 home 前关闭共享模型缓存

上游 collab 与 idle recap fixture MUST NOT 在 Windows 删除临时 home 时仍持有共享 `models.db` 连接；上游修复前，该类失败按 fixture 清理假设记录，不得通过增加重试或改 TEMP 路径掩盖。

#### Scenario: 临时 home 删除撞上共享模型缓存连接

- **WHEN** collab plan-review 与 idle recap journal 用例的 `afterEach` 删除各自临时 home
- **THEN** `fs.rmSync` 抛 `EBUSY`（errno -4082），残留目录含 `.omp/agent/models.db`；collab 相邻用例另出现 `RangeError`，后者仅为推断的级联，未证实生产递归。

##### 缺陷记录

- 基线：`ef465a626f142ab7c31f812dae4a510193e31a6c`（v19.4.10）。
- 症状：共 14 条失败。collab：UI/TUI chunk 15/59 的 `interactive-mode-plan-review.test.ts:394` 三处 `EBUSY`（`.tmp/test-ts.log:381,402,423`）与相邻三处 `RangeError`（`:393,414,435`），日志 `:369–436`；recap：8 个 `the idle recap journal of a session with an agent dir of its own` 用例在 `test/helpers/session-dirs-3.ts:35` 的 `removeSyncWithRetries` 报 `EBUSY`（`:3602–3682`）。这些失败保留为先前全量结果；2026-12-10 已针对两类 fixture 加入本地清理修复并复测，见下。
- 根因：collab `beforeAll` 的 `new ModelRegistry(authStorage)`（`interactive-mode-plan-review.test.ts:197`）未传 `cacheDbPath`，重定向 homedir 后默认 DB 落入 relay home；recap 的 `scopedSession()`（`src/config/model-registry.ts:1035–1036`）同样解析到 `<temp-agent-dir>/models.db`。`model-cache.ts:410–425` 明确要求 Windows 删除 agent 目录前调用 `closeModelCache()`，两类 fixture 均未调用；`runDeferred()` 只等 `host.stop()`。持有者由代码与残留文件推断，未做进程句柄快照。
- 独立 A/B：临时 `models.db` 保持打开时直接 `rm` 触发 EBUSY（1.6ms）；关闭 auth 并调用 `closeModelCache()` 后，项目 `TempDir.remove` 为 0.8ms。仅说明共享句柄生命周期，不声称这两套套件已全绿。
- 本地修复（测试 fixture）：collab 在 `interactive-mode-plan-review.test.ts:394` 的 `afterEach` 中 `await runDeferred()` 之后、卸载 relay 之前新增 `closeModelCache()`；recap 在 `test/session/recap-journal-storage.test.ts:51` 的 `afterEach` 中 `HistoryStorage.close()` 之后、`sqliteClient.end()` 之前新增 `closeModelCache()`。两者只关闭 fixture 自身持有的 scoped shared model cache，未改 `model-registry.ts`、生产 reclaim 路径、重试次数、TEMP 或测试断言。上游处置方向（未提交）仍为在删除临时 home 前关闭共享缓存或指定稳定 `cacheDbPath`。
- 本地修复结果（advisor fixture 为历史证据）：fork 侧仅调整 advisor 测试夹具（非 model-registry，也非上述 collab/recap），修正先前 Windows hook 超时与状态断言；fork 的 120×50ms（6s）对比 pin 的 40×50ms（2s）只放大既有句柄保留耗时，不是成因。代表性用例从 6.320552s 降至 0.124224s，临时目录被删除；官方 `bun run ci:test:coding-agent:singleton --full` 在一个进程中运行 160 files，1859 pass / 13 skip / 0 fail、445.01s，未改超时或分组；`bun run fmt:ts` 与 `bun run check`（默认含 TS/Rust）通过。该 445.01s 仅为 advisor-only 的旧全量证据，不能证明 collab/recap 已通过；此前全量非绿当时未被重跑，现已由 2026-12-10 全量复核替代。
- 验证：2026-12-10 Windows 实际环境聚焦 `bun test packages/coding-agent/test/interactive-mode-plan-review.test.ts` → 82 pass / 0 fail、12.06s、exit 0；`bun test packages/coding-agent/test/session/recap-journal-storage.test.ts` → 12 pass / 0 fail、2.25s、exit 0；`bun test packages/coding-agent/test/advisor-toggle.test.ts` → 42 pass / 0 fail、2.85s、exit 0。同日 `bun run test:ts` 256 chunks 全通过 / 0 失败，`OMP_FORCE_RUST_TASKS=1 bun run check` exit 0。原 14 条失败与文件行号保留为历史观察；先前只读源码/blob/残留目录结论仍成立（`in-memory-relay.ts`、`session-dirs-3.ts` blob `de41a64…` 在 fork/pin 中相同；重试次数差异只延迟失败，不是致因），本轮未做进程句柄快照，但两类 fixture 已在真实 Windows 环境通过。历史 runner 副本为证据目录 `pre-existing-test-ts.log`，当前 `.tmp/test-ts.log` 为通过后的运行日志。
- 上游状态：未提交；精确 pin 中两类 fixture 均未关闭共享缓存。
- v19.4.10 复核：perf 清理另立记录（其 DB 在 `finally` 显式关闭），不与本条合并。
- 移除条件：上游在两类套件删除临时 home 前关闭共享模型缓存（或指定稳定 cacheDbPath），且 Windows 全量运行中这 14 条失败不再出现。

### Requirement: perf 测试清理在删除临时目录前释放 SQLite 句柄

上游 perf fixture MUST NOT 在 Windows 以立即 `fs.rm` 删除仍可能被 SQLite/Bun 延迟释放的临时目录；上游修复前，该类失败按 fixture 清理假设记录，不得改产品 reclaim 路径或测试断言。

#### Scenario: perf 临时目录在 teardown 删除失败

- **WHEN** `packages/coding-agent/test/perf/aggregate.test.ts:35` 与 `test/perf/report.test.ts:25` 的 `afterEach` 立即删除目录
- **THEN** 观察到 4 条 `EBUSY`（errno -4082），残留目录仅含 32,768 字节 `perf.db`，无 WAL 或锁文件；数据断言与生产 reclaim 断言均通过。

##### 缺陷记录

- 基线：`ef465a626f142ab7c31f812dae4a510193e31a6c`（v19.4.10）。
- 症状：`aggregate.test.ts:35`（`.tmp/test-ts.log:3265–3287`）与 `report.test.ts:25`（`:3308–3330`）共 4 条 teardown `EBUSY`；失败发生在清理而非断言。
- 根因：上游 fixture 立即删除目录，而 `bun:sqlite` 句柄释放尚未可观测；“延迟释放”与证据一致，但未证明进程级持有者或精确占用来源，不声称确定性复现。生产 `aggregatePerfDir()` 与 `loadPerfReport()` 均在 `finally` 关闭 DB（`src/perf/aggregate.ts:59,156–158`；`src/perf/report.ts:135–149`），`queryReport` 完整消费迭代器（`:152–170,263+`），WAL `FileLock` 也在 `finally` 释放。
- 本地修复（测试 fixture）：`packages/coding-agent/test/perf/aggregate.test.ts:35` 与 `test/perf/report.test.ts:25` 的 `afterEach` 从立即 `await fs.rm(dir, { recursive: true, force: true })` 改为仓库已有的 `await removeWithRetries(dir)`（分别从 `@oh-my-pi/pi-utils` 导入）；未改产品 reclaim 路径、测试断言、DB 关闭顺序或 TEMP。上游处置方向（未提交）为在 `finally` 显式关闭 DB 后调用健壮删除；显式 `finally` 关闭仍为 pin 原状。
- 验证：2026-12-10 Windows 实际环境聚焦 `bun test packages/coding-agent/test/perf/aggregate.test.ts packages/coding-agent/test/perf/report.test.ts` → 两文件合计 12 pass / 0 fail、447ms、exit 0；同日 `bun run test:ts` 256 chunks 全通过 / 0 失败，`OMP_FORCE_RUST_TASKS=1 bun run check` exit 0。原 4 条 `EBUSY` 与 `.tmp/test-ts.log:3265–3287`、`:3308–3330` 保留为历史观察，未证明进程级持有者；四个相关文件与两份测试为 pin 新增、与 pin 一致且无 fork delta 的旧结论仍成立，本轮仅在两份测试的 teardown 加入 `removeWithRetries`。历史 runner 副本为证据目录 `pre-existing-test-ts.log`，当前 `.tmp/test-ts.log` 为通过后的运行日志。
- 上游状态：未提交；精确 pin 中仍为立即删除 fixture。
- v19.4.10 复核：与共享模型缓存清理不同，此处已有显式 `finally` 关闭，分开记录。
- 移除条件：上游在 perf teardown 中先释放 SQLite 句柄再删除目录，且 Windows 全量运行中这四处不再失败；或采用等效 GC-aware 清理且不影响断言。

### Requirement: Windows 追加回滚以精确文件身份保护被替换文件

追加回滚在 Windows 上 MUST 以精确文件身份识别被替换文件并拒绝回滚；上游修复前不得通过改测试断言或夹具掩盖该风险。

#### Scenario: 追加写入失败且会话文件被替换

- **WHEN** `packages/coding-agent/test/session-storage.test.ts` 的 `FileSessionStorage writer` 回滚用例在 Windows 触发一次性 `ftruncateSync` 失败并把 `openSync(fpath, "r+")` 重定向到替换文件
- **THEN** 原 pin 的非 bigint `fstatSync` 身份守卫未拒绝替换文件，实收原始 `disk full` 而非期望的 AggregateError 消息（`.tmp/test-ts.log:3584–3592`）。

##### 缺陷记录

- 基线：`ef465a626f142ab7c31f812dae4a510193e31a6c`（v19.4.10；fork HEAD `be9394ba` 同样存在）。
- 症状：回滚身份守卫未区分两个文件，`ftruncateSync(rollbackFd, originalSize)` 在替换文件上执行，原始写入错误在 `:525` 重新抛出；替换文件被截断至 4 字节的后果由代码推断，本次在 `:222` 先失败故未观测。
- 根因：`packages/coding-agent/src/session/session-storage.ts` 的回滚守卫用非 bigint `fs.fstatSync` 比较 `dev`/`ino`；同文件既有身份惯例（`statPathByHandle` `:328`、`#heldFile` `:389`、`#reopenIfReplaced` `:452`、锁检查 `:1302`，注释明确 bigint 保留 Windows 64 位文件 ID 精度）使用 `{ bigint: true }`，回滚守卫是唯一例外。测试 blob `f60e6060…` 与守卫在 fork 与 pin 中逐字节一致，非合并引入。
- 本地修复：已应用——`packages/coding-agent/src/session/session-storage.ts:508–509` 两处 `fstatSync` 均加 `{ bigint: true }`，并更新 `packages/coding-agent/CHANGELOG.md`；未改测试夹具。
- 验证：修复后 `bun test packages/coding-agent/test/session-storage.test.ts`（固定 fixture 未改）→ 37 pass / 1 skip / 0 fail；直接调用方 `bun test packages/coding-agent/test/session/sql-session-storage-manager.test.ts -t "saves the entry with the rewrite's next full write when its append fails"` → 1 pass / 7 skip / 0 fail。前者包含回滚后替换会话内容未被改写的断言（`:223`），故替换会话数据保留已由该测试覆盖；原始失败仍来自 Windows 全量运行日志 `.tmp/test-ts.log:3584–3592`，未被抹去。
- 上游状态：未提交；精确 pin 中仍为非 bigint 比较。
- v19.4.10 复核：属实际产品缺陷（可能截断替换文件），与 fixture 类问题分开归类。
- 移除条件：上游在追加回滚守卫中使用 bigint 或等效精确身份，使替换文件被拒绝且不被截断，且固定 fixture 在 Windows 通过。

### Requirement: Shell 子作业准入的跨 root 容量语义明确

Shell 子进程登记 MUST NOT 被描述为 fork 原有的全局硬启动前保证；pin 新增的子进程登记使用启动前按 run 的剩余槽位快照，上游修复前并发 Shell roots 可超额注册，该限制保持未修补。

#### Scenario: 两个 Shell roots 同帧读取末位快照

- **WHEN** 两个并发 Shell roots 各自调用 `admit()` 并读取相同的 `availableSlots`
- **THEN** 两者都可启动并以 `admitted: true` 注册，登记行数超过 root 上限；该结论仅来自源码对照，未在 Windows 运行时复现。

##### 缺陷记录

- 基线：`ef465a626f142ab7c31f812dae4a510193e31a6c`（v19.4.10；fork HEAD `be9394ba` 用于对照）。
- 症状：pin 首次把 `&`/`nohup` 子进程纳入全局登记，但 `packages/coding-agent/src/exec/shell-job-controller.ts:188–196` 的 `admit()` 返回快照并注明并发 roots 各取当前空闲槽位，`:336` 以 `admitted: true` 注册；`bash-executor.ts:1109–1110` 传 `observeJobs`/`jobLimit`，`async/job-manager.ts:393,750` 对 admitted 作业跳过 JS 上限检查，pin blob 无补偿 `this.cancel(id)`。
- 根因：快照不是跨 root 保留；上游注释说明若保留全部空闲槽位会使忙碌 shell 的子进程饥饿。原 fork 没有 `shell-job-controller.ts`、无 `observeJobs`/`jobLimit`、原生侧无 `job_limit`/`unit_limit`/`admission`，`&`/`nohup` 作为 OS 残留进程处理（`exec/session-processes.ts:36–52,68–91,138–199`）；其严格启动前拒绝（`async/job-manager.ts:717–718`、`:777–779`）只覆盖当时登记的显式工具作业。不可声称保留了覆盖 shell 子进程的全局硬保证。
- 本地修复：缺陷保持未修补。合并中临时的 post-start cancel（`job-manager.ts:892–896`，新的 kill 行为、可能产生部分输出）及其专用测试已移除；当前行为回到 pin 对新登记 Shell 子作业的处理，未重写 fork 严格规格。显式 TS 作业的严格限制仍由 `async/job-manager.ts:832` 的 `!options.admitted` 守卫保留。
- 验证：仅只读 `git show`/grep/blob 对照；未运行测试、未做并发实测。
- 上游状态：未提交；精确 pin 中仍是快照且无补偿取消。
- v19.4.10 复核：归类为上游限制而非合并回归；旧版实现的严格上限只覆盖当时登记的工具作业；规格原文未改。
- 移除条件：上游在各 root/worker 间共享预启动原子上限（或等效机制），使并发 Shell roots 不能读取同一末位快照超额登记。
