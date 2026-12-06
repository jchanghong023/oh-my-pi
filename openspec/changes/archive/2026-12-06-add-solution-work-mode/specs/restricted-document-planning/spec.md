# Spec Delta

## MODIFIED Requirements

### Requirement: 内置需求模式沿用 Vibe

fork MUST 内置 `/requirements`，无需额外安装或配置，沿用 `/vibe` 的补全、进入、退出、会话恢复和显示，可附带首条任务，不新增界面。`/vibe`、`/requirements`、`/solution`、`/team` 在同一会话内 MUST 互斥。

`/requirements` MUST 复用上游 Vibe 的内置主代理和派工方式，可派默认 `scout` 只读调研。标准 OpenSpec 工具和技能保持不变。

#### Scenario: 进入、恢复与退出
- **WHEN** 用户进入 `/requirements`，随后切换会话并恢复，最后退出模式
- **THEN** 附带的首条任务只提交一次，恢复和退出沿用 `/vibe`；进入和恢复提示标明 `/requirements` 与只读 `scout`，退出提示标明退出的是 `/requirements`，不得误报为普通 `/vibe`。未附带任务时等待用户输入。其他既有工作模式的提示不变。

## ADDED Requirements

### Requirement: 方案模式先查找已有 IR 需求稿

OMP MUST 内置终端命令 `/solution`，复用 `/requirements` 的补全、进入、退出、会话恢复和可选首条任务。主代理 MUST 按用户输入先在项目的 `docs/areq/` 找到并读取实际存在的 `requirements.md`，从其所在目录确定 IR；找不到或不能确定时先询问，不生成方案。命令不要求输入 IR 编号，不进行程序匹配或持久化 IR 绑定。

#### Scenario: 按用户线索找到需求稿
- **WHEN** 用户给出需求标题、描述、文档路径或编号等线索
- **THEN** 主代理先确定并读取对应的需求稿，再讨论该 IR 的 SR；没有明确对应文档时先询问，不拆分或写入。

#### Scenario: 恢复方案会话
- **WHEN** 用户切换会话再恢复，最后输入不带参数的 `/solution`
- **THEN** 恢复沿用现有工作模式，不重新提交首条任务；状态标明 `/solution`；再次输入命令退出并恢复原工具。

### Requirement: 方案模式拆分并保存 SR 文档

`/solution` MUST 以已保存的 IR 为输入，按可独立实施和验收的成果拆成至少一个 SR。主代理 MUST 自动生成新编号，从 `SR-001` 起按当前 IR 内已有最大序号顺延，保留已有 SR 的编号。MUST 先确认拆分、依赖、完整文档和实际保存路径，再用原生工具按需创建或更新获准的 SR 文档与依赖清单。不执行实施任务或测试计划。

#### Scenario: 保存一个或多个 SR
- **WHEN** 用户确认方案和保存路径
- **THEN** 每个 SR 目录分别保存 `proposal.md`（范围与原因）、`design.md`（设计）、`tasks.md`（实施任务）、`test-plan.md`（验收计划）、`spec.md`（行为规格）；IR 根保存 `sr-dependencies.json`，以 SR 编号为键、直接前置 SR 编号数组为值，无依赖为 `[]`，只引用当前 IR 下存在或本批将保存的 SR，不存在循环依赖。

#### Scenario: 追加 SR 或尚未获准保存
- **WHEN** 当前 IR 已有 SR，或用户仅确认拆分但未授权保存当前稿件
- **THEN** 新 SR 不占用已有编号或替已有 SR 重编号；未获保存授权不写入，已有文件将更新时先告知用户。

#### Scenario: 维护已有方案
- **WHEN** 用户确认更新已有 SR 的材料或依赖
- **THEN** 只更新获准的文档，保持已有编号与未授权变更的材料；依赖变更同步更新该 IR 的 `sr-dependencies.json`，保留未受影响的条目。不得保存零个 SR 的方案。

### Requirement: 仅按用户明确要求发起方案审查

仅当用户明确要求审查或检查方案时，`/solution` 主代理才 MUST 通过已有派工启动原生 `reviewer`，在任务说明中指定当前 IR 的已保存需求、SR 材料和依赖清单及审查重点。拆分、保存、更新或恢复会话 MUST NOT 自动触发审查。不得更改原生 `reviewer` 的行为，也不得以审查请求代替改稿授权。

#### Scenario: 发起审查方案
- **WHEN** 用户在 `/solution` 明确请求审查或检查方案，且当前 IR 有已保存的 SR 方案
- **THEN** 主代理派发原生 `reviewer`，据实回报覆盖缺口、材料不一致、不可验收项或依赖问题等发现；审查未完成时说明原因，不将其当作无发现。不得自动改写 SR 或依赖清单。

#### Scenario: 尚无已保存的方案
- **WHEN** 用户发起审查，但当前 IR 还没有已保存的方案
- **THEN** 提示先保存方案，不把空材料当作审查通过，也不替用户保存。

#### Scenario: 未请求审查
- **WHEN** 用户只要求拆分、保存、更新方案，或恢复已有方案会话，没有明确要求审查或检查
- **THEN** 主代理不派发 `reviewer`。

### Requirement: 方案模式限制文档写入与工具权限

`/solution` MUST 沿用 `/requirements` 的主代理工具白名单、原生 `write` / `edit` 和只读 `scout`。以会话主工作目录所在 Git 仓库根为项目根，无 Git 时用主工作目录。执行层 MUST 仅放行实际路径匹配 `docs/areq/<ir-id>/sr-dependencies.json` 或 `docs/areq/<ir-id>/<sr-id>/{proposal,design,tasks,test-plan,spec}.md` 的创建或更新；两种编号目录只要求各一级非空，不校验编号格式或内容。主代理仍 MUST 只写本次确认的 IR。

#### Scenario: 原生工具写入已允许路径
- **WHEN** 实际目标匹配上述两种方案路径之一
- **THEN** 原生工具允许创建或更新文件并保留预览及 Diff，SR 目录不必匹配自动编号约定。

#### Scenario: 拒绝越界目标
- **WHEN** 任一实际目标是 `requirements.md`、源码、`openspec/`、不允许的深度或文件名，或通过链接、路径恢复、`/add-dir` 指往允许范围外
- **THEN** 整次调用被拒绝，不创建目录、不修改文件；删除和移动仍被拒绝。

#### Scenario: 工具变化不扩大权限
- **WHEN** 方案模式中刷新或重新选择工具，或 Cursor 请求原生资源读取、直接文件修改
- **THEN** 仅原有方案模式主代理白名单继续生效；`scout` 仍只有已授权的只读能力；退出后恢复原有工具选择。
