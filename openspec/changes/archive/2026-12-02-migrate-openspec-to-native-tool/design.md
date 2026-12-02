# Design

## Context

见 `proposal.md`。`src/cli.ts` 与 `src/cli-commands.ts` 分别处理 OpenSpec 的提前分派和命令注册，`src/spec-driven/openspec-cli.ts` 启动随包 CLI。`scripts/embed-bundled-workflows.ts` 将该 CLI 与 schema、技能一起打包；npm 还直接发布并导出 `src`。以下 `src/`、`scripts/` 路径相对于 `packages/coding-agent/`。

## Goals / Non-Goals

**Goals:** 在内置工具接口上用类型化数据串起 OpenSpec 操作，复用随包核心的路径、schema 和验证行为；源码、独立版和 npm 都使用同一套实现。

**Non-Goals:** 不创建通用命令分派器，不让 OpenSpec 代写工件正文，不替代项目本身的构建或测试工具。

## Decisions

1. **工具始终顶层展示。** 在 `src/tools/builtin-names.ts` 和 `src/tools/registry.ts` 注册 `openspec`，沿用 `read` 的 `essential` 加载方式与 `read` 权限级别。所有动作都使用同一权限级别，不增加工具专用开关，不按动作升级权限，不弹审批或确认。不要通过 Bash 的工具命令挂载机制发布它。
2. **按动作定义输入。** 使用包含 `action` 的封闭参数集合；以 `context`、`init`、`list`、`show`、`schemas`、`status`、`instructions`、`validate`、`archive` 和 `new_change` 表达工作流操作，补齐内置技能所需的模板、诊断及生命周期查询。参数使用变更名、工件 ID、schema 名等领域值，而不是 argv；返回可读取的结构化根目录、状态、路径、指引、验证结果或诊断，不抓取 stdout。工具不接受 `command`、自由格式参数、任意工作目录或文件移动目标。
3. **在进程内复用核心。** 以会话工作目录解析最近的 OpenSpec 根；除 `init` 外，没有根时返回 `no_openspec_root`，不隐式初始化。使用 `resolveOpenSpecRoot`、`createChange`、`loadChangeContext`、`formatChangeStatus`、`generateInstructions` 和 `Validator` 等现有函数；将仅有终端封装的逻辑拆成返回数据的核心函数。调用不改全局 cwd、环境变量或进程退出状态，不使用终端交互、编辑器启动或生命周期命令执行。生命周期查询只返回配置和指引。
4. **归档移动与正文编辑分开。** 从 `vendor/openspec/src/core/archive.ts` 复用日期命名、路径校验、目标冲突检查和安全移动。`archive` 提供只读预检和实际移动，预检返回目标路径及已有阻塞；移动前由核心重新检查。它不自动合并或重写规格。技能需要同步正文时，用原生文件工具处理，完成后再移动；批量归档逐个调用同一操作，不另设 Shell 路径。相比直接调用 `ArchiveCommand.execute`，这避免继承终端提示和自动规格写入。
5. **独立交付核心，资源包只留数据。** 参考 npm 中 `#openwiki-vendor` 的源码入口与发布端进程内 bundle：源码直接引用随包核心入口，独立版编入主产物，npm 的源码/SDK 入口引用发布的 OpenSpec 核心 bundle，不能引用仓库外层 `vendor/`。继续使用共享资源缓存加载 schema、技能和许可；用实际资源目录解析内置 schema，不依赖 CLI bundle 的文件布局。删除 OpenSpec CLI 成员、标记和构建步骤，不替换为运行时提取的可执行脚本。

## Risks / Trade-offs

- 删除子命令后，技能、参考资料、schema 指引和诊断中的命令示例可能变成死入口 → 同一变更迁完可达引用，并更新 UF-25、内网快速指南和 changelog。
- 归档预检到移动之间目标可能被占用 → 复用核心在移动时的目标检查，不覆盖目标；若正文已经写入，归档失败如实报告，不宣称已归档。
- 仅在源码树内验证会掩盖发布端资源查找问题 → 在脱离源码树的发布形态下执行实际 schema 解析和工作流操作，不只检查帮助或版本输出。

## Migration Plan

工具、技能引用和打包产物同时切换，同一次交付移除 `omp openspec`；不更改现有 OpenSpec 项目的文件格式，不保留双入口。
