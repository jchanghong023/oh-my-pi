# Tasks

## 1. 复用 Vibe

- [x] 1.1 内置 `/requirements`、`/proposal` 和 `/team`，复用 Vibe 的命令使用、上下文与工具生命周期、派工、会话恢复和显示。仅传递模式配置，保持原 `/vibe` 行为。
- [x] 1.2 用内置模式配置选择提示词和 worker 名单，复用默认 `scout`、`reviewer` 和原 worker 执行器。

## 2. 文档模式

- [ ] 2.1 删除 `requirement_write` 和 `openspec_plan`，两个模式启用原生 `write` / `edit`。`/proposal` 直接启用内置 `openspec`，在执行层拒绝 `init` 和 `archive`。两个文档模式均不启用 `bash`。
- [ ] 2.2 参考 `/plan` 复用执行层目录检查。`/requirements` 只写项目的 `requirements/`，`/proposal` 只写最近已有 OpenSpec 项目的 `openspec/`。检查真实目标和补丁中的每个路径，保留原生工具描述及 TUI。
- [ ] 2.3 `/proposal` 在首条任务前复用现有 autoload，按名称加载会话中已发现的 `openspec-explore`，覆盖隐藏技能。提示词说明内置工具和写入边界，要求并行派 `scout` 调查可独立核实的问题。完整方案按 `openspec-propose` 补齐所需工件，指定工件按 `openspec-explore` 处理。
- [ ] 2.4 在提示词中约定完整方案写完且无阻塞项后询问是否审查。用户同意后复用现有派工并行启动三个只读 `reviewer`。汇总审查建议后，按 `openspec-explore` 确认工件和变更内容，仅更新用户选定范围。
- [ ] 2.5 更新 `/requirements` 提示词。并行派至少三个 `scout` 调研文档、知识库和网络资料，再用 `jch-grill-me` 澄清核心业务需求。向用户展示正文和实际路径，经确认后保存 `requirements/<议题>/requirement.md`，随首次保存创建缺少的目录。

## 3. Team 模式

- [x] 3.1 用 Team 提示词安排拆分、并行派工、在途调整和结果汇总；委派分片审查、整合审查和独立测试，不增加审查或验收运行时。

## 4. 集成验收

- [x] 4.1 核对三个入口和原 `/vibe` 的补全、进入、退出、会话恢复、显示及同一会话内的模式互斥。核对 Team 的在途派工、集中审查和独立验收。
- [ ] 4.2 在两个文档模式中验证原生 `write` / `edit` 只允许写入各自目录，整次拒绝跨模式路径、越界符号链接和含越界目标的混合补丁。核对原生显示及 `/vibe`、`/plan` 和其他模式行为。
- [ ] 4.3 对照上游核对最小差异：不新增工具、配置或界面，优先复用原生目录检查和工具实现。
  - 上游基线 `b28a3d938d`：三个入口共用 `/vibe` 流程；原 `/vibe` 保留 `fast`、`good` 和原工具集。进度提醒是已有 fork 差异。
  - 已补齐：旧 `/vibe` 在进入期间再次调用会退出；`/proposal` 和 `/team` 的默认 `reviewer` 首次及续派均使用原有 `yield`。
  - 定向测试另复现 Vibe 既有结算顺序问题：持久化尚未完成时运行中的 turn 已清除；未修改这段逻辑。
- [ ] 4.4 验证 `/proposal` 处理首条任务时能加载隐藏的 `openspec-explore`，且技能目录仍保持隐藏。验证独立的背景调查由多个 `scout` 并行完成，只讨论时没有写入，明确要求记录时使用内置 `openspec` 和原生 `write` / `edit`，完整方案按原技能补齐所需工件。验证没有 OpenSpec 项目时仍可讨论，`init`、`archive` 调用会被拒绝。
- [ ] 4.5 验证完整方案写完后才询问是否审查。用户接受时三个只读 `reviewer` 并行审查同一版工件，拒绝或未答复时不派工。验证审查只产生意见，后续写入仅更新用户选定的工件和内容。
- [ ] 4.6 在无源码、无 OpenSpec 和无 `requirements/` 的目录中验证 `/requirements` 先并行取证，再澄清业务需求。展示正文和目标后等待确认，确认后创建目录并保存。验证未确认时无写入、`openspec/` 未被创建。