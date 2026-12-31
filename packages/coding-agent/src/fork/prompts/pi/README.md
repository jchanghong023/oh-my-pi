# PI 提示词索引

`profile.ts` 的 `usePiToolPrompt(session)` 只判断 `session.piMode`；工具描述跟随启动模式，不随主/子代理或层级切换。行为要求见 `openspec/specs/fork-runtime/spec.md` 的 `--pi` 与 `PI 主代理与各级子代理共用工具描述` 两条。`.d.md.ts` 由 `bun run gen:prompts` 生成，勿手改。

|文件|生效场景|选文位置|
|---|---|---|
|`system/pi.md`|PI 主代理基础系统提示（`--pi` 且未显式 `--system-prompt`/模板）|`system.ts` 的 `renderPiMainPrompt()`，由 `cli/args.ts` 设置|
|`system/pi.md`|未声明 `tools` 的 PI 子代理短基础提示|`system.ts` 的 `renderPiSubagentPrompt(toolNames)`；`sdk.ts` 在 `piShortPrompt` 时使用，`task/executor.ts` 与 `task/persisted-revive.ts` 设置|
|`system/subagent-system-prompt.md`|PI 子代理附加系统提示；Windows 且有 `bash` 时追加 `tools/bash-windows.md`|`subagent.ts` 的 `renderSubagentPrompt()`；`task/executor.ts` 与 `task/persisted-revive.ts` 调用|
|`system/browser-user-session.md`|PI 模式浏览器 eval prelude 指引|`tools/browser/prelude-definition.ts` 的 `guidance`|
|`tools/read.md`|PI 模式 `read` 描述|`tools/read.ts` 的 `description`|
|`tools/grep.md`|PI 模式 `grep` 描述|`tools/grep.ts` 的 `description`|
|`tools/edit.md`|PI 模式且 edit mode 为 `sloppy` 时的 `edit` 描述|`edit/index.ts` 的 `description`|
|`tools/write.md`|PI 模式 `write` 描述|`tools/write.ts` 的 `description`|
|`tools/task.md`|PI 模式 `task` 描述|`task/index.ts` 的 `description`|
|`tools/todo.md`|PI 模式 `todo` 描述|`tools/todo.ts` 的 `description`|
|`tools/wait.md`|PI 模式 `wait` 描述|`tools/wait.ts` 的 `description`|
|`tools/bash-main.md`|PI 模式 `bash` 描述（主/子代理一致）|`fork/prompts/tools/bash.ts` 的 `renderBashDescription()`|
|`tools/eval-main.md`|PI 模式 `eval` 描述（主/子代理一致）|`fork/prompts/tools/eval.ts` 的 `renderEvalDescription()`|
|`tools/eval.md`|非 PI 且 `completionOnlyWait` 时的 `eval` 描述；同时是公开包导出 `./prompts/tools/eval`|`fork/prompts/tools/eval.ts` 的 `renderEvalDescription()`|
|`tools/bash.md`|源码运行时未引用；保留公开包导出 `./prompts/tools/bash`|`packages/coding-agent/package.json` 的 `exports`|

`system/pi.md` 与 `system/subagent-system-prompt.md` 同时是公开包导出。非 PI 模式回退到上游 `packages/coding-agent/src/prompts/` 对应模板；`fork/prompts/tools/bash.ts` 与 `fork/prompts/tools/eval.ts` 同时服务普通和 PI 模式。
