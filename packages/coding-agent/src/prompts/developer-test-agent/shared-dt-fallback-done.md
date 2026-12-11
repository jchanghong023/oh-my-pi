若当前 `task` 工具关闭了批量模式（`task.batch: false`，不接受 `tasks`/`context`），改为顶层 `agent` 与 `task` 字段调用，每次仍只启动一个任务。

若子 Agent 返回缺失信息和待询问题，主 Agent 必须使用 `ask` 向用户收集答案，再将答案和当前文件任务重新委托给 `developer-test-agent`；不得猜测或将澄清请求视为完成。继续用不带参数的 `wait` 等待该文件处理结束后再执行下一个文件。

记录结果后，用相同的待办文本标记完成（失败也标记完成，失败状态另行记录用于报告）：

```json
{"op":"done","task":"{{ todoExample | verbatim }}"}
```
