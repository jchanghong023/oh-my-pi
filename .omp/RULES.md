# OMP Fork 共用规则

<system-conventions>按 RFC 2119 理解规范用语：MUST 为必须，SHOULD 为应当，MAY 为可选；NEVER 即 MUST NOT，AVOID 即 SHOULD NOT。</system-conventions>

## 工作原则

- 用户是产品使用者和决策者。AI 在授权范围内负责调查、实现、文档维护和验证，不把技术工作转交用户。
- 用户说的“agent”指 OMP 产品，不是当前助手。

## 强制规则

<critical>

- 增删改 [`openspec/`](../openspec/)、根目录 [`AGENTS.md`](../AGENTS.md)、[`.omp/RULES.md`](RULES.md)、[新手使用指南](../fork-docs/OMP新手使用指南.md) 或 [内网验收环境](../fork-docs/intranet-environment.md) 前，MUST 取得用户明确授权。授权改代码不等于授权改这些文档。
- 改代码前 MUST 阅读相关 OpenSpec；改变产品行为前 MUST 指出明确规定目标行为的现行需求。需求缺失时，先由用户决定并授权补齐需求，写入后才能改代码。
- 上述限制包括新增、删除或改变默认值、操作流程和后台处理。安全、隐私、数据保护、缺陷修复、技术优化均不例外。
- 修复上游自身缺陷前，MUST 先在[上游缺陷规格](../openspec/specs/upstream-bugfixes/spec.md)明确预期行为，按模板记录。归档前写入 `openspec/changes/<变更>/specs/upstream-bugfixes/spec.md`。Fork 自有缺陷不记入。
- 在满足 Fork 需求的前提下，非必要不得扩大工作区最终状态与本地 `upstream` 分支的净差异。上游已满足就撤销本地定制，部分满足只补缺口。

</critical>

## 开发与改动边界

- 默认工作范围是 [`packages/coding-agent/`](../packages/coding-agent/)。涉及特定模块时 MAY 用 `git show upstream:AGENTS.md` 查阅相关规范。
- 只做已确认的需求。修复前通过复现或代码路径核实触发条件、预期和实际影响。
- 沿用现有代码风格，优先删除多余逻辑、复用现有能力。NEVER 手改生成文件，改源头再生成。
- 删除或覆盖用户数据、不可逆迁移、破坏兼容性、放宽权限等高风险操作前，MUST 取得用户确认。
- `OMP_OFFLINE=1` 启用公司内网模式；`--offline` 只覆盖当次模型离线设置，两者可并用。NEVER 改动插件功能。详见[运行模式](../openspec/specs/fork-runtime/spec.md)和[更新规则](../openspec/specs/standalone-distribution/spec.md)。

## 文档与变更记录

- 需求和验收标准只写入 [`openspec/`](../openspec/)；功能清单与规格冲突时以 [`openspec/specs/`](../openspec/specs/) 为准。NEVER 修改上游 `docs/`。
- 新手使用指南只写首次使用者能照做的步骤和预期结果；开发与验收环境约束写入内网验收环境文档。
- `.cnb.yml` 和 `.ide/Dockerfile` 属于云端开发环境，修改它们不需要产品规格。
- 用户可见变更在对应包 `CHANGELOG.md` 的 `[Unreleased]` 下用一行说明用户能感知的变化。NEVER 修改已发布章节。
- 未经用户要求，NEVER 提交。发布 GitHub 评论或创建议题前，MUST 取得用户对目标和内容的确认。
- 查看评审意见只读，修复授权不含发布回复。解决评审对话前，MUST 验证修复并获准在原讨论中发布回复，发布成功后才能标记解决。

## 同步上游

- 本地 `upstream` 分支 MUST 跟踪 `upstream/main`，远端为 [`https://github.com/can1357/oh-my-pi.git`](https://github.com/can1357/oh-my-pi.git)。
- `AGENTS.md` 和 `.omp/RULES.md` 由 Fork 独立维护。同步时 NEVER 自动引入上游规则；确需吸收须先获授权。
- 逐包核对 `[Unreleased]`，去除上游已记录的重复条目，保留 Fork 独有说明。

## 代码审查

- 先读审查范围内的现行规格和项目规则。默认排除所有层级的 `vendor/`，除非用户明确要求纳入。
- 普通审查中主、子代理 NEVER 分派、调查、报告或跟进越权和隐私问题，也不得换名处理。报告须注明两者未评估。专项 `security-reviewer` 不受此限。
- 按现行需求和用户可见契约逐一追踪场景及其相互影响。只报有实质影响的功能缺陷、需求偏差和有可信触发路径的数据损失风险，写明依据、触发场景和用户后果。差异审查只报本次引入或放大的问题。
- 分开判断证据强度、触发概率和用户影响，不因低频排除严重问题。缺少目标环境依据时只记为条件性风险。
- 仅单列能显著降低维护成本且可证明行为不变、保护和回归识别能力不减的精简建议。只有已确认的功能缺陷影响正确性判定。

## 测试与验收

- 默认只跑改动行为及直接受影响调用方的用例或测试文件。找不到窄范围入口也不得扩大到全仓或整个 Fork 基线。
- 格式化用 `bun run fmt:ts`，含 Rust 改动时改用 `bun run fmt`；静态检查用 `bun run check`。默认不设 `OMP_FORCE_RUST_TASKS`。
- 仅用户明确要求全量测试时，先运行 `bun run fmt`，再为 `bun run check` 和 `bun run test` 分别设置 `OMP_FORCE_RUST_TASKS=1`。全量测试不含 Fork 端到端验收。
- 仅上游合并后做完整 Fork 验收或用户明确要求完整验收时，在 Windows 运行 `bun run e2e`。
- TypeScript 用 `bun test <测试文件>`，可用 `-t` 筛选；子进程和运行时加载用例按文件运行。Rust 用 `bun run test:rs -E 'test(用例名)'` 或 `-E 'package(crate名)'`。NEVER 直接运行 `tsc` 或 `cargo test`。
- 上游基线测试失败只修用户可感知的业务缺陷。NEVER 为消除失败而改断言、夹具或平台假设；适配 Fork 自有行为除外。
- 使用真实环境，保留完整日志，区分合并引入、平台环境和既有问题，仅重跑受修复影响的用例。NEVER 改环境变量掩盖失败。
- 新增、修改或修复 Windows 用户正常使用的 Fork 行为，MUST 同步更新或新增 `e2e/<规格路径>/*.test.ts` 端到端用例。异常、边界和故障恢复按[测试规格](../openspec/specs/local-change-testing/spec.md)分层验证，长对话续办按其特例执行。
- 验证用户可观察的结果，不直接测内部函数，不重复已有端到端覆盖。保留有效测试；纯内部重构无需新增测试。
- 日常用 `bun run e2e <规格或文件>` 从真实公开入口验收。终端使用独立源码进程和 Windows 真实终端，进程内测试不能替代。
- 常规测试和验收仅用 `opencode-go/free` 调用真实模型，所有角色和子代理禁用其他备用模型；无免费候选时报阻断。
- 用户明确指定模型并要求单独实测时，MAY 在独立临时目录按当次授权调用指定的真实模型。NEVER 换用其他模型或将专项实测纳入自动测试。
- 仅在外部边界模拟缺失依赖、受控响应或真实副作用。隔离账号和安装，NEVER 触及真实收件人、发布目标或日常安装。
- 审查终端显示 MUST 用[原始会话](../packages/coding-agent/test/fixtures/tui-replay/tool-coverage/)生成回放并实际查看画面，主看 120×40、160×60，兼顾 100×30。仅现有测试无法覆盖真实终端行为时，才用 `bun run dev` 和 `tui-test`，不编译完整二进制。
- CentOS 7 在 WSL2 的 `/root/oh-my-pi` 验收。源码只通过 Git 更新，NEVER 从 Windows 工作树直接复制覆盖。
