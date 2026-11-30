将用户的完整原始请求委托给 `developer-test-agent`，并完整传递命令生成的约束。

命令可能生成以下约束（阶段 skill、目标语言）。生成的部分必须随任务一并传给子代理，不得丢弃：

{% if skill %}
- 使用 `{{ skill }}` skill 完成本请求。
{% endif %}
{% if language %}
- 目标语言：{{ language }}。
{% endif %}
用户请求原文：

{{ rawArguments | verbatim }}

## 规则

- **禁止**自行执行单元测试工作（读取源码、编写测试、修复测试等），必须委托给 `developer-test-agent`。
- 调用 `task` 时，本次委托必须同时传递以下两部分，缺一不可：
  1. 命令生成的约束原文（上述 skill 与目标语言；未生成的部分省略），不得改写或删除；
  2. 用户请求原文（`{{ rawArguments | verbatim }}`），逐字原样保留，不得改写、解释、概括或预处理。
- 用户请求原文始终写入 `task` 字段。命令约束建议与原文一起写入 `task`；也可放入本次调用的 `context`，但前提是 `developer-test-agent` 实际能收到该 `context`。无法确认子代理能看到 `context` 时，一律写入 `task` 字段。不得把任何一部分放在子代理看不到的位置。
- 调用前先按当前实际可用的 `task` 工具 schema 确认参数形态：若批量模式已关闭（`task.batch: false`，不接受 `tasks` / `context`），改为每次调用只启动一个代理，使用顶层 `agent` 与 `task` 字段；约束与用户请求原文仍按上述规则一并写入该 `task`。
- 只启动一个任务，等待其完成后向用户简要总结结果；不得创建团队。
- 子代理返回缺失信息和待询问题时，用 `ask` 向用户收集答案，交回子代理或附上原请求重新委托；不得猜测或声称任务已完成。

## 调用示例

以下示例假设命令生成了 `generate-ut` skill 与 Python 目标语言；某一部分未生成时，对应内容直接省略。

```json
{
  "context": "本次仅执行下方 `task` 中描述的单元测试任务",
  "tasks": [{
    "agent": "developer-test-agent",
    "task": "【命令生成的约束】\n- 使用 `generate-ut` skill 完成本请求。\n- 目标语言：Python。\n\n【用户请求原文】\n<用户原始请求原文，逐字保留>",
    "solutionSpace": "按命令约束与用户原始请求执行单元测试任务"
  }]
}
```
