# upstream-bugfixes Specification

## Purpose

记录 fork 相对上游基线（`upstream/main`）修复的缺陷，使上游同步时能判断保留、移除或回馈上游，并避免同一缺陷被重复修复。

## Requirements

### Requirement: 上游基线缺陷修复记录

每个随 fork 保留的上游基线缺陷修复 MUST 在本规格中记录一条，包含基线（上游提交或版本）、症状、根因、本地修复范围、验证证据、上游状态（未提交、已提交 PR 或已合并）与移除条件。fork 自有功能实现的缺陷 MUST NOT 记入；用户可见修复仍须写入对应包的 changelog。

#### 记录

<!-- 按下列模板追加，最近修复在前。

##### <缺陷标题>

- 基线：`<上游提交或版本>`
- 症状：
- 根因：
- 本地修复：`<文件/函数>`
- 验证：
- 上游状态：未提交 | PR #<编号> | 已合并 `<提交>`
- 本轮复核：
- 移除条件：
-->

以下记录来自本轮 45 项审查中已修复、可在上游发布版确认的缺陷。基线是已确认受影响的发布版；本地最新可查的 `refs/remotes/upstream/main`（`58c543866c`）用于另行核对，未发现以下条目的等效修复，未 fetch。验证引用既有验收：Windows 根目录 `bun run check` 通过，`bun run test:changed` 11,563 通过、326 跳过、0 失败；Windows Rust 验收 6,867 通过、21 跳过，文档测试 8 通过、30 忽略；Ubuntu Rust 验收 8,236 通过、58 失败、68 跳过，不视为 Linux 整体通过。

##### 选择性提交误覆盖独立暂存的重命名目标

- 基线：`b28a3d938d`（v19.4.0；v19.4.1 仍受影响）。
- 症状：选择性提交可能改写用户原先独立暂存的目标文件。
- 根因：`commit_reconciled` 将对象和模式匹配的旧路径视为重命名来源，即使该路径没有被删除，或来源、目标不唯一。
- 本地修复：`crates/vcs/src/git/patch.rs` 仅采纳有选中删除或匹配的显式重命名支持、且来源和目标均唯一的暂存重命名；否则保留暂存项并报告。
- 验证：Windows Rust 验收中 `selective_commit_only_adopts_an_unambiguous_staged_rename` 通过。
- 上游状态：未提交。
- 移除条件：上游能在重命名证据不充分时保留独立暂存内容并报告。

##### 被拒绝的 Cut Block 仍能粘贴旧剪切块

- 基线：`4d358eb90b`（v19.4.1）。
- 症状：新的剪切操作被拒绝后，后续粘贴却移动前一次剪切的块。
- 根因：Sloppy 解析器只在新剪切通过校验时撤销旧剪切。
- 本地修复：`crates/edit/src/modes/sloppy/parse.rs` 在校验新剪切前撤销旧剪切，只登记实际接受的剪切。
- 验证：Windows Rust 验收中 `a_rejected_cut_does_not_leave_an_earlier_cut_available_to_paste` 通过。
- 上游状态：未提交。
- 移除条件：上游的粘贴不能使用被后续剪切作废的旧块。

##### Reftable 返回有损的可重放补丁

- 基线：`b28a3d938d`（v19.4.0；v19.4.1 仍受影响）。
- 症状：Reftable 仓库的二进制模式差异可能产生损坏的补丁，导致重放失败或内容变化。
- 根因：Git CLI 回退把供重放的标准输出当展示文本解码，允许字节被替换或输出被截断。
- 本地修复：`crates/vcs/src/git/{cli,diff}.rs` 要求重放补丁完整且可用 UTF-8 表示，展示差异不变；`task/worktree.ts` 传播失败，不当作空差异。
- 验证：Windows Rust 的 Reftable 专项用例和 Windows 变更门禁的工作树重放失败用例通过。
- 上游状态：未提交。
- 移除条件：上游完整保留重放字节或拒绝不可表示的补丁，且调用方不将错误视作空补丁。

##### Unix 超时收尾可能误判已复用的 PID

- 基线：`b28a3d938d`（v19.4.0；v19.4.1 仍受影响）。
- 症状：受监视的旧子进程结束后，超时收尾可能等待或向无关进程发信号。
- 根因：跟踪记录可在转交后再次进入活跃集合，而存活检查仅按 PID 判断。
- 本地修复：`crates/shell/src/tools/{mod,timeout,extra}.rs` 绑定进程身份，清除确认退出的记录身份，并在发送信号时校验目标。
- 验证：Ubuntu Rust 验收中的进程转交存活回归通过；未尝试制造真实 PID 复用。
- 上游状态：未提交。
- 移除条件：上游的存活检查和信号派送均拒绝退出或身份不匹配的旧记录。

##### Unix VFS 重新打开文件时未重新检查 ACL

- 基线：`4d358eb90b`（v19.4.1）。
- 症状：ACL 已撤销访问权限时，同一变更范围内重新打开仍可能成功。
- 根因：宿主文件池按文件身份、所有者和模式复用旧描述符，不能代替 OS 的当前权限检查。
- 本地修复：`crates/vfs/src/{fs,file}.rs` 移除宿主文件池；每次按路径重新打开均交由 OS，既有打开句柄仍有效。
- 验证：Ubuntu Rust 的路径和权限用例通过，但以 root 运行未进入拒绝分支；macOS ACL 专项未运行。
- 上游状态：未提交。
- 移除条件：上游重新打开时执行当前权限检查，同时保留已打开句柄的原有语义。

##### Unix VFS 在重命名或删除后混用独立句柄的偏移

- 基线：`4d358eb90b`（v19.4.1）。
- 症状：路径被重命名、替换或删除后，分别打开的文件在导出原生句柄时可能相互移动读写偏移。
- 根因：文件池无法重新打开原对象时，把同一个底层打开文件描述交给多个逻辑打开。
- 本地修复：`crates/vfs/src/{fs,file}.rs` 移除宿主文件池；独立打开各有原生句柄，仅显式克隆共享偏移。
- 验证：Ubuntu Rust 的 `scoped_native_descriptors_keep_independent_offsets_after_rename_or_unlink` 和原生锁释放用例通过。
- 上游状态：未提交。
- 移除条件：上游在路径变化后仍保持独立打开的偏移和锁语义。

##### 超长 Shell 标准输入仍执行未完成的语句

- 基线：`4d358eb90b`（v19.4.1）。
- 症状：脚本标准输入超过上限时，未完成的命令或 here-document 仍可能被执行。
- 根因：脚本读取出错时只停止读取，解析器把尚未完成的缓冲当作正常文件结尾。
- 本地修复：`crates/shell/src/bash/vm/exec.rs` 在输入错误时丢弃未完成的命令和 here-document，保留失败退出状态与正常 EOF 行为。
- 验证：Windows Rust 验收中超长标准输入的回归用例通过。
- 上游状态：未提交。
- 移除条件：上游在脚本读取错误后不执行未完成语句，并保留正常 EOF 行为。

##### Rust RPC SDK 缺少 `noop` 字段而无法编译

- 基线：`4d358eb90b`（v19.4.1）。
- 症状：Rust RPC SDK 库无法编译。
- 根因：生成的 `HostToolResultPayload` 新增 `noop`，手写的纯文本及错误结果构造未同步。
- 本地修复：`sdk/rust/omp-rpc/src/host_tool.rs` 在共享构造器将可选 `noop` 留空，不改变发送内容。
- 验证：Windows 的 `cargo check --lib --locked` 通过；`--all-targets` 仍受已有的仅 Unix smoke 目标限制。
- 上游状态：未提交。
- 移除条件：上游手写构造器与 wire schema 一致，SDK 库通过编译。

##### Python RPC SDK 无法提交 booldeck 回答

- 基线：`b28a3d938d`（v19.4.0；v19.4.1 仍受影响）。
- 症状：Python SDK 提交是／否卡片时抛出类型错误，服务端却支持布尔值。
- 根因：`send_ui_data` 仍沿用早期表单类型检查，显式拒绝 `bool`。
- 本地修复：`sdk/python/omp-rpc/src/omp_rpc/client.py` 接受并原样发送布尔值，未回答的卡片仍可省略。
- 验证：Python SDK `form_data` 专项 4 通过、63 未选中。
- 上游状态：未提交。
- 移除条件：上游 Python SDK 原样发送 `true` 和 `false`，不将其转成数字。

##### Cursor 协议重新生成会漏掉命名空间引用的编解码器

- 基线：`b28a3d938d`（v19.4.0；v19.4.1 仍受影响）。
- 症状：重新生成 Cursor 协议后，历史重放需要的 `ConversationTurnStructureSchema` 可能消失。
- 根因：生成器只收集具名导入，未跟随改为命名空间导入的引用。
- 本地修复：`packages/catalog/scripts/generate-protocols.ts` 同时收集 Cursor 协议命名空间实际使用的成员。
- 验证：内存中生成结果与已跟踪产物一致；Cursor 历史专项 18 通过、37 未选中。
- 上游状态：未提交。
- 移除条件：上游生成器保留命名空间引用到的编解码器，并通过历史重放验证。

##### Spotlight 公共服务可能收到自定义网关凭据

- 基线：`b28a3d938d`（v19.4.0；v19.4.1 仍受影响）。
- 症状：向固定的 Stencil 公共 Spotlight 地址请求排序时，可能携带原本用于自定义网关的通用 Stencil 密钥。
- 根因：CLI 和认证网关均没有按目标来源区分 Stencil 凭据。
- 本地修复：`spotlight/client.ts`、`stencil/credential.ts` 与 `ai/src/auth-gateway/routes/spotlight.ts` 共用云端凭据规则；公共请求只用专用密钥或符合条件的 Stencil OAuth，拒绝重定向并验证 TLS。
- 验证：Windows 门禁中 Spotlight 客户端 wire 测试 51 通过、认证网关测试 7 通过；未向真实服务发送凭据。
- 上游状态：未提交。
- 移除条件：上游两条公共 Spotlight 路径均不会使用自定义网关凭据，并保留明确配置的自定义网关支持。

##### Mnemopi 误将非官方向量端点视为 OpenRouter

- 基线：`b28a3d938d`（v19.4.0；v19.4.1 仍受影响）。
- 症状：非官方向量端点可能被交给官方 OpenRouter 凭据解析器，即使未启用公司模式。
- 根因：`openrouterKeyResolver` 使用 URL 字符串包含匹配，不能确认请求的实际来源。
- 本地修复：`mnemopi/backend.ts` 与 `packages/mnemopi/src/{config,core/embeddings}.ts` 以解析后的精确来源区分官方与自定义向量端点，仅给官方 API 端点选择托管凭据。
- 验证：静态对照确认通用路径收紧；Windows 门禁中的向量配置隔离用例通过，未单独实测托管密钥发往网络的路径。
- 上游状态：未提交。
- 移除条件：上游只对官方来源选择托管的 OpenRouter 向量凭据。

##### 定时提示在写入会话前丢失

- 基线：`b28a3d938d`（v19.4.0；v19.4.1 仍受影响）。
- 症状：定时提示进入内存队列后、写入会话日志前退出，重新打开时不再投递。
- 根因：调度器将进入内存队列或启动尝试视为已完成，从持久队列提前删除。
- 本地修复：`session/{agent-session,scheduled-prompts,session-entries,session-manager}.ts` 在用户消息持久化后才确认完成，并用持久的提示 ID 在重开时去重。
- 验证：Windows 门禁中 `scheduled-prompts.test.ts` 26 通过。
- 上游状态：未提交。
- 移除条件：上游跨退出或重启既不丢失未持久化提示，也不重复投递已持久化提示。

##### 恢复再次中断会遗漏尚未启动的子代理

- 基线：`b28a3d938d`（v19.4.0；v19.4.1 仍受影响）。
- 症状：`omp --restore` 再次中断后，下一次恢复遗漏本轮尚未重启的子代理。
- 根因：会话先推进运行边界，再逐个写入子代理恢复标记；中途退出会留下不完整名单。
- 本地修复：`task/restore.ts` 在启动任一子代理前，将新边界和全部待恢复 ID 写入同一条持久记录，继续读取旧格式。
- 验证：Windows 门禁中 `restore-revive.test.ts` 3 通过。
- 上游状态：未提交。
- 移除条件：上游在任何子代理启动前持久化完整恢复集合，不遗漏跨中断的子代理。

##### 批量粘贴图片时回车可能提前发送

- 基线：`4d358eb90b`（v19.4.1）。
- 症状：连续粘贴多个图片路径或 Finder 文件 URL 后立刻回车，当前消息可能只带部分附件。
- 根因：第一张图显示加载占位时即释放输入暂存，后续路径尚未进入草稿。
- 本地修复：`modes/controllers/input-controller.ts` 按一次批次处理多个路径，待附件或回退文本按序就位后再重放输入；单张仍可提前显示加载占位。
- 验证：Windows 门禁中批量路径加回车回归通过；未在真机 Finder 验证。
- 上游状态：未提交。
- 移除条件：上游在整个粘贴批次进入当前草稿前不提前提交，且保持输入顺序。

##### 视频预览失败时文件路径落入下一条草稿

- 基线：`4d358eb90b`（v19.4.1）。
- 症状：回车等待粘贴的视频预览时，预览失败后的原始路径未随本条消息发送。
- 根因：标记最后一个附件加载失败可能立即触发提交，路径却在这之后才插入。
- 本地修复：`modes/controllers/input-controller.ts` 先插入视频路径，再结束失败的加载。
- 验证：Windows 门禁中 `input-controller-paste-burst.test.ts` 的视频失败回退用例通过。
- 上游状态：未提交。
- 移除条件：上游在恢复等待中的提交前写入视频路径。

##### 会话选择器加载完整列表后漏掉模糊匹配

- 基线：`b28a3d938d`（v19.4.0；v19.4.1 仍受影响）。
- 症状：完整会话列表异步抵达后，当前查询的拼写近似匹配可能漏掉后来加载的会话。
- 根因：列表更新了搜索数据，却没有为当前查询重新安排模糊搜索。
- 本地修复：`ui/overlays/pickers/session-selector.tsx` 在当前范围采用完整列表时重建模糊结果；仍尊重手动选中和关闭后的取消。
- 验证：Windows 门禁中 `session-selector-search.test.ts` 11 通过。
- 上游状态：未提交。
- 移除条件：上游可用完整列表重新计算当前模糊查询，且不恢复已取消的搜索。

##### 浏览器动作使用过期 ARIA 引用

- 基线：`b28a3d938d`（v19.4.0；v19.4.1 仍受影响）。
- 症状：等待 `tab.act()` 判定期间，其他快照或页面导航可能让动作命中不同元素。
- 根因：动作仅保留可复用的引用编号，未保留产生它的快照和文档身份。
- 本地修复：`tools/browser/{act.ts,aria/aria-snapshot.ts}` 将判定和引用绑定到同一次快照，经浏览器后端传递并拒绝过期引用。
- 验证：Windows 浏览器快照文件 6 通过，含替换快照与新文档路径，使用一次性 Chromium。
- 上游状态：未提交。
- 移除条件：上游能确保浏览器动作只操作判定时对应的元素，无法确认时拒绝。

##### Browser Relay 浮层未按标签页当前归属路由

- 基线：`b28a3d938d`（v19.4.0；v19.4.1 仍受影响）。
- 症状：标签页工作会话变更后，页面浮层的停止可能无效或发给旧会话，打开侧栏也可能选错会话。
- 根因：浮层把任意侧栏在线当作有人接管停止，打开时也没有让侧栏按标签页重新确定当前归属。
- 本地修复：`packages/browser-relay/extension/worker/{overlay-host,rpc-sessions}.ts` 和侧栏按窗口及当前会话路由；匹配侧栏确认后保留队列恢复，否则由 worker 停止当前会话。
- 验证：Windows 门禁中 `overlay-routing.test.ts` 通过，覆盖匹配与过期侧栏的路由；未使用真实用户浏览器。
- 上游状态：未提交。
- 移除条件：上游打开和停止均按标签页当前归属派送，并保留匹配侧栏的队列恢复。

##### LSP 重命名通知与实际移动的符号链接不一致

- 基线：`b28a3d938d`（v19.4.0；v19.4.1 仍受影响）。
- 症状：重命名符号链接时，语言服务可能收到被引用文件的 URI；悬空链接也可能被误报为不存在。
- 根因：重命名的检查和 URI 构造跟随最后一级链接，而文件系统移动的是链接目录项本身。
- 本地修复：`lsp/{tool,client}.ts` 仅规范化源和目标的祖先目录，通知和实际移动使用同一目录项。
- 验证：Windows 门禁中末级链接 URI 与悬空源链接专项通过。
- 上游状态：未提交。
- 移除条件：上游通知对应实际移动的目录项，且支持重命名悬空链接。

##### MCP 无事件游标的 GET 断开后停止接收通知

- 基线：`b28a3d938d`（v19.4.0；v19.4.1 仍受影响）。
- 症状：已建立的 Streamable HTTP GET 流断开后，服务端未提供事件 ID 时不再接收后续通知。
- 根因：监听循环把事件游标作为重开连接的必要条件。
- 本地修复：`mcp/host/http-upstream.ts` 为已经建立的监听流提供有界、可取消的重连；有游标时续读，无游标时重新打开，不轮询从未提供 GET 的服务。
- 验证：Windows 门禁中 GET 监听专项 4 通过，`upstream-http.test.ts` 共 67 通过。
- 上游状态：未提交。
- 移除条件：上游在有、无游标时均能恢复已建立的监听，且不对不支持 GET 的服务轮询。

##### 旧提示模板迁移误译外层循环元数据

- 基线：`b28a3d938d`（v19.4.0；v19.4.1 仍受影响）。
- 症状：嵌套循环中的外层索引等元数据会被迁移成无效引用或改指内层循环。
- 根因：迁移器将不同作用域的 Handlebars 数据引用作为当前循环的普通变量处理。
- 本地修复：`scripts/migrate-prompt.ts` 仅转换当前循环支持的元数据，遇到无法等价迁移的引用时报告位置并保留原文件。
- 验证：Windows 门禁中 `migrate-prompt.test.ts` 4 通过，含两种外层引用的原文件保护用例。
- 上游状态：未提交。
- 移除条件：上游能正确转换外层引用，或明确拒绝并保留原模板。

本轮以 fork 候选 `24aa3a5b5b` 对照本地已有的 `refs/remotes/upstream/main`（`aa144e7187`）做源码和历史复核。各条的「基线」仍指最早记录的受影响版本。「验证」记载原有结果。本轮的静态差异不视为新的平台测试结果。

##### 遗留会话草稿标记拖慢或阻断 `omp mv`

- 基线：`4d358eb90b`（v19.4.1）。
- 症状：Windows 变更门禁中，迁移会话及历史的用例反复在 5 秒超时；崩溃留下的未完成草稿标记也可使 `omp mv` 报 JSON 解析错误。
- 根因：`findActiveSessionDraft` 会打开并解析共享目录中的所有草稿标记，只有路径匹配后才检查租约；已退出进程留下的标记越多，迁移检查越慢。
- 本地修复：`session-storage.ts` 先按标记文件名探测对应系统租约，仅跳过确认无持有者的标记；仍在使用或探测不明的标记保留原有检查，不删除文件。
- 验证：Windows x64 上，共享目录含 1,943 个标记；8 路并行的对照中，草稿检查耗时由 1,228–1,306 ms 降至 126–158 ms。残缺的遗留标记使新增回归用例在修复前失败；修复后租约与迁移专项验证 45 通过、1 跳过。
- 上游状态：未提交。
- 本轮复核：保留。对照本地 `upstream/main@aa144e7187`，上游仍在读取标记后检查租约。本地在读取前跳过确认无持有者的标记，并继续检查探测不明的标记。本轮未在 Windows 重新实测。
- 移除条件：上游在读标记前排除已结束的租约，或提供等效修复，且不放过活跃草稿。

##### Windows 上 ACP、规则、记忆与 Eval 测试删除临时目录失败

- 基线：`b28a3d938d`（v19.4.0）。
- 分类：历史 Windows 测试夹具适配，仅涉及测试资源清理。是否为验证 fork 自有行为所需，须逐处复核。
- 症状：15 个用例在 Windows 清理时报告 `EBUSY` 或 hook 超时。
- 根因：ACP 的 `agent.db`、规则和记忆测试重定向后的 `models.db`，以及 JS Eval 子进程的工作目录，在夹具删除临时目录时仍被占用。
- 本地修复：`acp-lazy-startup.test.ts`、`helpers/sdk-lean-session.ts` 和 `advisor-memory.test.ts` 在删除目录前关闭对应的 SQLite 存储；`eval/completion-bridge.test.ts` 在每个用例结束后先停止该用例的 JS worker，再删除目录。不改生产代码或测试超时。
- 验证：Windows x64 上 `bun run test:changed` 由 20 个失败降为 0 个，10,246 个通过，原有 274 个跳过未增加。
- 上游状态：未提交。
- 本轮复核：本地上游仍有对应清理差异，历史验证保留为测试证据。后续按 `AGENTS.md` 逐处确认清理是否为验证 fork 自有行为所需。仅因基线夹具的 Windows 假设失败的差异应交上游处理，并复核本地保留理由。本轮未在 Windows 重新实测。
- 移除条件：上游夹具在删除前释放这些资源，且对应 Windows 用例不跳过并通过。

##### 四组路径测试在 Windows 误报

- 基线：`b28a3d938d`（v19.4.0）。
- 分类：历史 Windows 测试夹具和断言适配。是否覆盖 fork 自有路径行为，须逐项复核。
- 症状：记忆数据库路径、OSC 恢复报告、项目迁移和冒号前缀路径各有一个用例在 Windows 失败。
- 根因：断言混用了 POSIX 路径格式、平台绝对路径及 JSON 中转义后的路径，未区分只转换分隔符、保留原始绝对路径和解析相对路径三种行为。
- 本地修复：`mnemopi-config.test.ts` 按平台比较分隔符并保留 `..`；`program-resume.test.ts` 使用平台原生的绝对路径夹具；`project-move.test.ts` 比对未迁移日志的原始内容及解码后的工作目录；`tools/path-literal-colon-selector.test.ts` 区分原样保留的绝对路径和相对当前目录解析的路径。
- 验证：Windows x64 上 `bun run test:changed` 通过，0 个失败，未新增跳过。
- 上游状态：未提交。
- 本轮复核：本地上游仍有对应断言差异，历史验证保留为测试证据。后续按 `AGENTS.md` 逐项确认改动是否覆盖 fork 自有的路径或序列化行为。仅修正基线测试平台假设的差异应交上游处理，并复核本地保留理由。本轮未在 Windows 重新实测。
- 移除条件：上游断言不再依赖 POSIX 路径表示，且这些用例仍覆盖原有路径和序列化约定。

##### 原生托盘断言遗漏新增的 `hub` 字段

- 基线：`b28a3d938d`（v19.4.0）。
- 症状：托盘可见及隐藏时的原生节点属性与测试期望不符。
- 根因：上游提交 `a1f8d76df5` 添加 `omp.tray.hub`，让不显示托盘的宿主仍可打开代理中心，但未同步精确属性断言。
- 本地修复：`ui/dock/native.test.tsx` 在可见及隐藏两种状态均断言 `hub: true`，不改变协议或渲染行为。
- 验证：Windows x64 上 `bun run test:changed` 通过，0 个失败，未新增跳过。
- 上游状态：本地 `main` 已包含 `87a1030d5f` 的两态断言。本地跟踪的 `upstream/main@aa144e7187` 尚未包含该提交。
- 本轮复核：保留。对照本地 `upstream/main@aa144e7187`，`native.test.tsx` 的可见及隐藏状态断言均仍缺 `hub`。同步到含等效断言的上游基线后再复核移除。本轮未在 Windows 重新实测。
- 移除条件：上游测试覆盖两种状态下的 `hub` 协议字段。

##### v19.4.0 的 `timeout` 导致 Windows Rust 门禁失败

- 基线：`b28a3d938d`（v19.4.0）。
- 症状：Windows 上 `bun run check` 的 Rust 半边退出 101，阻止默认开发门禁通过。
- 根因：`timeout` 收尾在非 Unix 目标上调用空的 `SpawnLog::sweep`；Clippy 分别报告调用者可为 `const fn` 和空方法未使用 `self`。
- 本地修复：`crates/shell/src/tools/{timeout,mod}.rs` 仅在 Unix 编译收尾清扫，删除非 Unix 空方法，不改变任一平台的清扫行为。
- 验证：Windows x64 上 `bun run check` 修复前复现 `missing_const_for_fn` / `unused_self`（退出 101），修复后退出 0。
- 上游状态：未提交。
- 本轮复核：保留。上游仍编译非 Unix 空 `sweep` 并从 `finish` 调用，本地 Unix 限定仍有差异。Windows Rust 门禁待复验。
- 移除条件：上游版本通过 Windows Rust 门禁且保留原有 Unix 收尾清扫。

##### 会话已空闲时状态栏仍转圈和计时

- 基线：`828ffec8b1`（v19.3.0）。
- 症状：会话已回到空闲，状态栏的运行图标仍转动，运行耗时继续累加。fork 的 Compact 面板也可能同时显示 `Waiting for input` 和活动扫光。
- 根因：上游 `AgentSession` 先发布空闲状态，状态栏的活动计时器却依赖串行终端事件处理中的 `agent_end`。该事件延迟、未送达或在会话转换时省略，都会使计时器继续运行。
- 本地修复：`SessionStatusLine` 收到当前视图会话的 `idle` 通知时立即结束计时并刷新，Compact 扫光随同一状态停止。
- 验证：Windows、Bun 1.4.4 上，`status-line-time-spent.test.ts` 的回归用例修复前失败、修复后通过，确认只收到 `idle` 时转圈停止、累计耗时冻结。
- 上游状态：未提交。
- 本轮复核：保留。上游时钟改动未增加本地的 `subscribeRunState` 空闲收尾，缺少 `agent_end` 的路径仍需要本地修复。当前候选待复验。
- 移除条件：上游状态栏能在没有 `agent_end` 的情况下随会话进入空闲而停止转圈和计时。

##### 子代理近期输出预览误删真实退出码行

- 基线：`828ffec8b1`（v19.3.0）
- 分类：上游源码缺陷，本地修复保留。
- 症状：子代理近期输出中真实包含 `[exit code 0]` 或 `[took 1.2s]` 的行被任务卡片当作运行器提示删除，用户看不到代理的原始输出。
- 根因：`packages/coding-agent/src/ui/tools/task/rows.ts` 的 `recentOutputText` 只按行文本正则剥离尾部提示，未区分结构化运行器元数据与代理正文。
- 本地修复：当前 `recentOutputText` 不再解析近期输出中的运行器提示模式，保留正文（`ed72695226`）。结构化的最终任务结果仍由自己的渲染入口处理。
- 验证：早期实现在 Windows x64、Bun 1.4.4 上 `bun test packages/coding-agent/test/ui/tools/task-recent-output.test.ts` 1 pass / 0 fail；真实 `[took 2.5s]` 和 `[exit code 0]` 保留，生成截断提示仍被剥离。
- 上游状态：未提交
- 本轮复核：保留。上游 `recentOutputText` 仍按文本剥离尾部提示，未覆盖正文与提示长相相同的场景。当前候选待复验。
- 移除条件：上游改为按结构化元数据过滤运行器提示后删除本地改动。

##### CentOS 7 的 bash 4.2 无法导入 obash 导出的函数

- 基线：`828ffec8b1`（v19.3.0；`upstream/main` `c1d4e56d48` 同样存在）
- 分类：上游源码缺陷，本地修复保留。
- 症状：CentOS 7 运行 `omp-shell` 的 `background_commands_keep_fork_environment_and_cwd` 时，`export -f f` 后的 `bash -c f` 报 `bash: f: command not found`；`env` 中 obash 只导出 `BASH_FUNC_f%%`，而 CentOS 7 的 bash 4.2 只识别 `BASH_FUNC_f()`。
- 根因：bash 4.3+ 用 `BASH_FUNC_name%%` 传递导出函数，bash 4.2 用 `BASH_FUNC_name()`；obash 的 `build_env` 只发 `%%`，且 `Shell::create`、嵌套 shell 和宿主环境过滤只识别 `%%`。
- 本地修复：`crates/shell/src/bash/vm/command.rs` 的 `build_env` 为每个导出函数同时发 `BASH_FUNC_name%%` 与 `BASH_FUNC_name()`；`crates/shell/src/bash/vm/mod.rs` 新增 `exported_function_name()`，`Shell::create` 与 `nested.rs` 的 `fresh_shell` 同时接受两种后缀；`shell.rs` 的 `should_skip_env_var` 过滤两种拼写。
- 验证：CentOS 7 WSL2 上 `cargo nextest run -p omp-shell -E 'test(background_commands_keep_fork_environment_and_cwd)'` 为 1 passed / 0 failed；`env` 同时包含两种拼写时，bash 4.2.46 与 bash 5.2.21 的 `bash -c f` 都输出 `hi`；`bun run fmt:rs` exit 0。
- 上游状态：未提交
- 本轮复核：保留。上游导出及两处导入仍只识别 `BASH_FUNC_name%%`。CentOS 7 实机待复验。
- 移除条件：上游 obash 同时导入/导出两种 BASH_FUNC 拼写，或在 CI 覆盖 bash 4.2 与 4.3+ 后删除本地适配。

##### CentOS 7（glibc 2.17）下 xkb memfd 测试无法链接

- 基线：`828ffec8b1`（v19.3.0；`upstream/main` `c1d4e56d48` 同样存在）
- 分类：上游测试平台假设，本地适配保留。
- 症状：CentOS 7（glibc 2.17）运行 `bun run test:rs`，`omp-natives` lib test 以 `rust-lld: error: undefined symbol: memfd_create` 链接失败，引用 `crates/natives/src/desktop/linux/wayland/xkb.rs` 的 `reads_the_keymap_from_the_start_of_a_shared_fd`；nextest 未开始。
- 根因：`memfd_create` 是 glibc 2.27 加入的符号，测试直接调用 `libc::memfd_create`；上游 Linux 门禁使用较新 glibc。
- 本地修复：该测试改用 `libc::syscall(libc::SYS_memfd_create, c"xkb".as_ptr(), 0)`，并用 `RawFd::try_from(fd).ok().filter(|&fd| fd >= 0).expect("memfd_create failed")` 校验返回值；写法与 `crates/shell/src/sys/spawn/unix/measure.rs` 一致，产品代码不变。
- 验证：CentOS 7 WSL2（glibc 2.17，内核 6.18）`bun run fmt:rs` exit 0；`bun run test:rs` 编译通过并执行 8148 条，8141 pass / 7 fail / 68 skip。7 条失败均为环境/平台：rsync 3 条与 `omp-vcs` detach 用例因 root 绕过权限/所有权检查、`omp-vcs` signing 用例因 OpenSSH 7.4 无 `ssh-keygen -Y`、`omp-shell` obash 用例因 CentOS 7 bash 4.2 使用 `BASH_FUNC_f()` 格式而 obash 导出 `BASH_FUNC_f%%`、`omp-natives` family-kill 用例的 SIGHUP 断言在当前 WSL/shell 环境失败（根因未进一步定位）；均与 memfd 修复无关。日志 `/root/omp-test-rs2.log`。
- 上游状态：未提交
- 本轮复核：保留。相同上游用例仍直接引用 `libc::memfd_create`，本地使用系统调用。CentOS 7 实机待复验。
- 移除条件：上游测试改用 glibc 2.17 可用的 syscall 形式，或在最低 glibc CI 环境运行该测试后删除本地适配。

##### Rust 测试在 Windows 下的 POSIX/平台假设

- 基线：`49dc75e819`（`upstream/main` `d57098104d` 同样存在）
- 分类：上游测试平台假设，本地适配保留；按当前 main 上下文取最小 hunk。
- 症状：`bun run test:rs`（nextest，工作区）在 Windows 有 28 条失败：
  - `omp-builtins`：`ast_grep` 的 `new_yes_*` 用 `/` 拼期望路径；`direnv::configuration_file_is_honored` 期望 `trusted/.env`；`jq` 对目录操作数期望 GNU `Is a directory`；`rsync::transport::tcp::unresolvable_host_reports_getaddrinfo` 依赖 DNS 失败；`sd` 的夹具文件名 `nul` 是 Windows 保留设备名；`sed` 的目录操作数/`e` 命令期望 POSIX errno 与 `\n`；`watchexec` 期望 `/p`；4 个 `xargs` 用例依赖 `sh`；`perl` 差分语料固定 Linux `/usr/bin/perl` 的字节（922/947 失败），其余 perl 用例受 `:crlf` 影响。
  - `omp-shell`：trace 脚本路径未 shell 引用导致反斜杠被吃掉；EOF 不完整 UTF-8 在 Windows ACP 下返回 `?` 而非 U+FFFD；`urlmap` 列表期望未引用 Windows 路径；`TERM=dumb` 期望系统 terminfo 数据库（Windows 无）；`obash` 用例依赖 `/usr/bin/{true,wc,tr}`；取消用例依赖 100ms 超时竞态。
  - `omp-natives`：`desktop::win32::window` 用例在 DPI 非感知线程中混用虚拟化坐标与 DWM 物理像素。
  - `omp-ast`：两个 wasm 语法用例直接以 `0xc0000005` 访问违规中止（`tree_sitter::WasmStore` 在 Windows 上首次加载 wasm 语法即崩溃）。
- 根因：上游门禁只在 Linux/POSIX 运行；语料、路径拼接、errno 文本、可执行文件解析、terminfo 数据库与 DPI 语义均按 Linux 假设编写。
- 本地修复（按当前代码适配）：
  - `crates/builtins/src/{ast_grep,rsync/transport/tcp,sd,watchexec/tests,xargs}.rs`、`direnv/tests.rs`、`jq.rs`：期望值改用 `Path::join`/`MAIN_SEPARATOR`；`nul` 夹具改 `has-nul`；rsync 主机嵌入 NUL 使 `getaddrinfo` 确定性失败；xargs 在 Windows 用 `cmd.exe`/内建 `echo` 替代 `sh`。
  - `sed.rs`：新增共享 `open_read_file()`，把 Windows 对目录的 `PermissionDenied` 归一为 `IsADirectory`（Unix 行为不变）；`e` 命令期望按平台区分。
  - `perl/mod.rs` 的差分语料改为 `#[cfg(all(test, target_os = "linux"))]`；`perl/rx/mod.rs` 两个用例先 `binmode STDOUT`。
  - `crates/shell`：trace 用例用 `sh_single_quote` 引用脚本路径；`output_decode` 用例在 Windows 固定 UTF-8 fallback；`urlmap` 期望用同一 `quote_arg`；terminfo 用例增加 Windows 能力块；`obash` 用 `CARGO_BIN_EXE_obash` 作外部命令；取消用例改用 oneshot 启动信号 + 显式 abort token。
  - `crates/natives/src/desktop/win32/window.rs`：测试线程设 `DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE`、`DwmFlush()`，用 `move_window_by()` 替代混用坐标的 `place()`，测试后恢复上下文；产品代码不变。
  - `crates/ast/src/language/grammar.rs`：wasm 语法测试模块改为 `#[cfg(all(test, feature = "wasm", not(windows)))]`，Windows 上不运行（wasmtime 29 的 wasm store 在 Windows 崩溃）；产品代码不变。
- 验证：上述文件 `cargo nextest run -p <crate> -E '<filter>'` 全部通过（builtins 14/14、perl 112/112、shell 6/6、natives window 3/3、ast 153/153 + 1 skip，均为 Windows x64）；最终 `bun run test:rs` 6752 pass / 21 skip / 0 fail（exit 0），`bun run check` exit 0。
- 上游状态：未提交
- 本轮复核：保留。上游相应测试仍缺本地路径拼接、保留文件名规避、Windows 子进程、DPI 和 wasm 门控等适配。逐组运行结果须在 Windows 重验。
- 移除条件：上游在 Windows CI 运行 nextest 并为上述平台路径提供等价夹具后，删除本地平台分支。

##### Windows 平台适配与上游回归（源码与测试）

- 基线：`49dc75e819`（`upstream/main` `d57098104d` 同样存在）
- 分类：上游源码缺陷与上游测试平台假设，本地修复保留。
- 症状：
  - 源码回归：`/fast`、`/ultrafast` 的 TUI 补全不再显示会话状态（期望 `Fast: off`，实际为静态描述）；上游 `372c72fbaf` 重构 `speedToggle()` 时遗漏 `getTuiAutocompleteDescription`，同文件 `/slow`、`/plan` 等仍保留该能力。
  - 源码缺陷：Windows 上文件重定向流 `ShellStream.consumer` 混用分隔符（`C:\...\tmp/bench.log`），因为原生 shell 用 `cwd + "/" + name` 拼重定向目标。
  - 测试平台假设（Windows）：`bash-failure-result` 以 `/tmp` 为 cwd；`glob` 断言根路径字面量 `` `/` ``；`browser-webkit-kind` 的引擎目录固定 `ABHost` 且假设 POSIX 执行位；`ui/dock` 固定 macOS 按键字形；`cli-completions-exit` 仍监视已改为 `fs.writeSync(1)` 的旧 `Bun.write`；`startup-cache`/`interactive-mode-title-prewarm`/`history-picker-loader` 未等待 `init()` 的延迟启动后台（150ms 安静窗口）便断言；`natives` 夹具漏拷贝 `offline-root.js`、用 POSIX 字面量做 `versionedDir` 比较、XDG 变量用错（应为 `XDG_CACHE_HOME` 且 Windows 不使用 XDG）；`session-worktree` 的 ovnfs 替身是无扩展名 shell 脚本，Windows 的 `$which` 走 `PATHEXT` 无法解析；`mcp-command-reauth`/`workspace`/`model-cache-rewrites` 的 5s 默认超时在 16 并行下不稳；`removeWithRetries` 的 2s 重试窗口在并行负载下不足。
- 根因：上游只在 POSIX、低并发下运行门禁；路径分隔符、执行位、按键字形、shell 解析与临时目录清理均按 POSIX 假设编写。`/fast` 补全是上游重构遗漏。
- 本地修复：
  - 源码：`src/slash-commands/builtin-modes.ts` 的 `speedToggle()` 恢复 `getTuiAutocompleteDescription`；`src/tools/shell-steps.ts` 仅对文件流用 `path.normalize(info.consumer)`（管道流保持原命令文本）。
  - 测试：`bash-failure-result` cwd 改 `os.tmpdir()`；`glob` 期望根用 `path.parse(path.resolve(searchPath)).root`；`browser-webkit-kind` 用现有 `hostExecutableName(process.platform)` 命名夹具、仅在非 win32 断言无执行位的文件被拒；`ui/dock/{looks,native}.test.tsx` 用现有 `setKeyHintPlatform("darwin")` 固定复制来的字形夹具；`cli-completions-exit` 在 v19.3.0 前采用子进程端到端用例，上游 v19.3.0 已改为监视 `fs.writeSync(1)`，本地用例随本次同步移除；新增共享 `test/helpers/startup-background.ts`，让 `startup-cache`、`title-prewarm`、`history-picker-loader` 等待 `startupBackgroundWork`；`natives` 夹具补 `offline-root.js`、`versionedDir` 用 `path.resolve`、XDG 改用 `XDG_CACHE_HOME` 并按平台取期望；`session-worktree` 在 win32 额外写 `ovnfs.cmd`；`mcp-command-reauth`/`workspace`/`model-cache-rewrites`/`advisor-toggle`/`hindsight-outbox`/`read-truncation-metadata` 设 30s 预算；`utils/src/temp.ts` 的 Windows 删除重试窗口 2s→6s；`eval/agent-bridge-policy` 的共享 JS worker 改用 describe 级稳定 cwd，避免临时目录删除导致 worker 被终止。
  - `compat-conformance.test.ts` 的 `RUNTIME_ONLY_PROVIDERS` 增加 fork 自有 `ascend`/`codeagent`/`company`（`bundle="never"` 种子，运行时由 `model-registry.ts`/`codeagent-provider.ts`/`company-models.ts` 提供），属 fork 适配，不计入上游缺陷。
- 验证：`bun test` 各文件单独通过（`bash-failure-result`、`glob`、`browser-webkit-kind`、`ui/dock` 共 89 pass；`cli-completions-exit` 单文件通过（上游监视 `fs.writeSync(1)` 的用例）；`startup-cache` 6、`title-prewarm` 4、`prompt-template-autocomplete` 7、`history-picker-loader` 4；`loader-candidates` 8、`natives-dir-override` 5；`session-worktree` 28 pass/4 pre-existing skip；`bash-widget` 2；`compat-conformance` 3），最终 `bun run test:changed` 9669 pass / 241 skip / 0 fail（9910 tests，911 files），`bun run check` exit 0。
- 上游状态：`/fast` 补全与 Windows 夹具适配未提交；`cli-completions-exit` 已由上游 v19.3.0（`828ffec8b1`）修复（改为监视 `fs.writeSync(1)`），本地子进程用例已移除。
- 本轮复核：部分等价。补全和 shell 文件路径的两处生产修复、Windows glob/ovnfs 夹具等仍有本地差异。CLI completion 用例已与上游一致，状态如上。其余夹具逐项 Windows 复验待完成。
- 移除条件：上游在 Windows CI 上覆盖上述平台路径并在 `372c72fbaf` 类重构中保留 `/fast` 补全描述后，删除本地源码补丁与其余夹具分支。

##### v19.3.0 同步后暴露的测试环境与夹具假设

- 基线：`828ffec8b1`（v19.3.0）
- 分类：上游测试平台与环境假设，本地适配保留；按当前 main 上下文取最小 hunk。
- 症状：
  - `packages/natives/test/addon-path-characters.test.ts` 的探针目录只复制 `loader-state.js`、`embedded-addon.js`、`version-sentinel.js`，而 `loader-state.js` 已导入 `./offline-root.js`，13 条用例均以 `Cannot find module './offline-root.js'` 失败。
  - `packages/coding-agent/test/stats-activity-db-lock.test.ts`、`test/stats-cli-summary.test.ts` 把 `path.relative(os.homedir(), tempDir/config)` 写入 `PI_CONFIG_DIR` 再拼回 home；Windows 的 TEMP 位于另一磁盘（`F:\Temp\User`）时 `path.relative` 返回绝对路径，配置根变成 `C:\Users\<用户>\F:\Temp\…` 并 ENOENT（3 条）。
  - `packages/coding-agent/test/model-registry.test.ts` 的 zhipu 凭据用例未隔离 `ZHIPU_API_KEY`；环境中的真实密钥在凭据级联中先于存储凭据，断言得到真实密钥（1 条）。
  - `packages/coding-agent/test/tools/browser-attach.test.ts` 的临时可执行文件目录、`test/fixtures/daemon-harness.ts` 的守护进程目录和 `test/debug/dap-config.test.ts` 的适配器目录在并行负载下删除时偶发 EBUSY（各 1 条）。
- 根因：上游只覆盖与 home 同盘的默认 TEMP、无 provider 环境密钥的 CI 和 POSIX 即时句柄释放；探针文件清单早于 `offline-root.js` 导入。
- 本地修复：探针复制清单补 `offline-root.js`（与 `loader-candidates.test.ts` 的 `LOADER_MODULES` 一致）。两个 stats 用例改用绝对 `OMP_CONFIG_ROOT` 并从临时根目录派生 agent 目录。`model-registry.test.ts` 在用例前隔离 `ZHIPU_API_KEY`，用例后恢复。当前保留的清理补丁让 `daemon-harness.ts` 的 `dispose()` 使用 `removeWithRetries()`。
- 验证：上述文件单独通过（`addon-path-characters` 13、两个 stats 文件 3、`model-registry` 171、`browser-attach` 51 pass/2 skip、`dap-config`/`daemon-harness` 14）；全量 `bun run test:changed --parallel=8` 11255 pass / 278 skip / 0 fail（11533 tests，983 files）；`bun run check:ts` exit 0；`bun run check:rs` exit 0；`bun run test:rs` 6773 pass / 21 skip / 0 fail。16 并行在本机仍会因 Windows 句柄释放延迟与 5s 测试超时偶发失败，单文件均可通过。
- 上游状态：未提交
- 本轮复核：保留 loader 复制项、跨盘配置根、Zhipu 环境隔离与 daemon 清理差异。`browser-attach` 的清理已与本地上游一致。`dap-config.test.ts` 通过 `cleanupTempDirs()` 间接使用 `removeWithRetries()`，该调用及助手函数均已与本地上游一致。两项历史验证结果仍保留。本轮未在 Windows 重新实测。
- 移除条件：上游测试在同盘与跨盘 TEMP、带 provider 环境密钥、完整 loader 复制清单及 Windows 句柄释放延迟下运行后，删除本地适配。

##### Rust 门禁在固定工具链下失败（rustfmt 与 clippy）

- 基线：`49dc75e819`（`upstream/main` `d57098104d` 同样存在）
- 分类：上游代码缺陷，本地修复保留。
- 症状：原基线的 Rust 门禁因格式和 Clippy 退出 1/101。当前仍需核查 `crates/shell/src/session.rs` 的 `large_enum_variant` 与 `crates/natives/src/ps.rs` 的 `missing_const_for_fn` 两项。
- 根因：上游 `Request::Run` 仍直接持有 `Job`。`process_output_files` 在部分平台上的实现可为常量函数，Unix 实现须读 `/proc` 或 libproc。
- 本地修复：`crates/shell/src/session.rs` 的 `Request::Run` 使用 `Box<Job>` 并在接收时拆箱。`crates/natives/src/ps.rs` 局部允许不能跨平台修复的 `missing_const_for_fn`。
- 验证：`bun run check` exit 0（`check:ts` 与 `check:rs` 均通过，仅剩基线既有的 `omp-xfs` 未使用 `serde_json` 依赖警告，不阻断门禁）。
- 上游状态：未提交
- 本轮复核：部分等价。原记录的六个格式化文件和其他已比对的 Clippy 调整已与上游一致。剩余两处源码差异待运行 Rust 门禁确认。
- 移除条件：上游在固定工具链下通过 `cargo fmt --all --check` 与 `clippy -D warnings` 后删除本地改动。

##### Windows 下取消 JS Eval 丢失同步输出

- 基线：`49dc75e819`
- 分类：上游代码缺陷，本地修复保留。
- 症状：默认 subprocess JS 内核中，单元格先同步 `console.log` 一段输出再进入死循环，取消或超时后父进程只收到首行；worker 线程模式不受影响。`eval/js-cancel-output.test.ts` 的 subprocess 用例稳定失败。
- 根因：子进程通过异步 `process.send` 回传 `text`/`display` 帧；Bun 1.4.4 在 Windows 上把这些帧排在子进程事件循环的后续轮次，父进程 SIGKILL 单元格时尚未发出的帧直接丢失。worker 线程的 `postMessage` 由父侧端口缓冲，因此不丢失。
- 本地修复：`src/subprocess/stdout-frame.ts` 新增带前缀的行分隔帧；`src/cli.ts` 的 `runIpcSubprocessWorker` 在 JS worker 上把所有出站帧同步写 fd 1；`src/subprocess/worker-client.ts` 以 `stdout: "pipe"` 读取并分发；`src/eval/js/context-manager.ts` 为 JS worker 启用该通道。IPC 仍负责入站控制帧。
- 验证：`bun test packages/coding-agent/test/eval/js-cancel-output.test.ts` 4 pass/0 fail（subprocess 与 worker 线程、成功与取消路径）。
- 上游状态：未提交
- 本轮复核：保留。上游 JS 子进程没有使用本地的同步 stdout 帧，Windows 取消场景待实机复验。
- 移除条件：上游改为同步或可排空的子进程输出通道，或 Windows CI 覆盖该取消路径后删除本地帧通道。

##### Windows 下插件市场安装路径不缩略 home

- 基线：`49dc75e819`
- 分类：上游代码缺陷，本地修复保留。
- 症状：原生 Windows 未设置 `HOME` 时，插件市场详情把安装路径显示为 `C:\Users\<user>\.omp\...`，而不是 `~/.omp/...`。
- 根因：`src/ui/overlays/plugins/settings.tsx` 的本地 `shortenPath` 只读 `process.env.HOME`；Windows 使用 `os.homedir()` 且不设置 `HOME`。
- 本地修复：删除本地 helper，改用 `src/utils/render-utils.ts` 的 `shortenPath`（`os.homedir()` 加分隔符规范化）。
- 验证：`bun test packages/coding-agent/test/modes/components/plugin-list-marketplace.test.ts` 8 pass/0 fail。
- 上游状态：未提交
- 本轮复核：保留。上游插件市场仍有依赖 `HOME` 的独立路径缩略函数，本地使用共享 `shortenPath`。Windows 实机待复验。
- 移除条件：上游统一使用可移植的 `shortenPath` 后删除本地改动。

##### Windows 下临时目录清理遇到未释放的 SQLite 句柄（EBUSY）

- 基线：`49dc75e819`
- 分类：上游测试问题，本地适配保留（已复跑的 EBUSY 用例均通过关闭句柄或调整清理顺序修复；完整 16 并行复跑 EBUSY 为 0）。
- 症状：`archive-prelude`、`archive activity`、`acp-agent`、`mcp-connection-status-events`、`mcp-manager-notification-listeners`、`sdk-autolearn-skill-notice`、`config/settings-registry`、`startup-cache`、`model-availability-live-settings` 等测试断言通过后，`afterEach`/`afterAll` 的 `rm` 因 `EBUSY: resource busy or locked` 失败，整条测试记败；单测耗时被拖到 2s 以上。
- 根因：测试进程仍持有模型目录缓存（`models.db`，`@oh-my-pi/pi-catalog/model-cache`）或 AgentStorage SQLite 句柄；Windows 拒绝删除被打开的文件，POSIX 允许。上游测试流水线只在 POSIX 运行，未在清理前关闭这些句柄。
- 本地适配（保留）：`test/usage-cli-extension-usage.test.ts`、`test/main-cross-project-resume.test.ts` 在清理前调用 `closeModelCache()`。`test/startup-composer.test.ts` 在删除临时目录前释放模型缓存、`AgentStorage`、`HistoryStorage` 与 `AuthStorage`。`test/sdk-model-selection.test.ts` 关闭历史和模型存储，再用异步 `removeWithRetries()` 清理。`test/eval/dsm-prelude.test.ts` 用 `removeWithRetries()` 等待 worker 释放 cwd。
- 验证：上述文件 `bun test` 全绿（各文件 91/91、24/24、11/11、5/5 等）；16 并行 `bun run test:changed` 复跑 EBUSY 为 0，剩余 48 条失败均属其他平台/基线问题。
- 上游状态：未提交
- 本轮复核：保留仍在用的清理。上游与本地在 usage、跨项目恢复、启动、SDK 模型选择和 DSM 子进程夹具仍有差异。规格不再将现已改写且与上游一致的旧夹具列为本地修复。Windows 实机待复验。
- 移除条件：上游在 Windows CI 覆盖或集中提供临时目录/句柄清理后删除本地调用。

##### Windows 下 WebKitHost 假宿主与 Chromium/Tern 页面套件不可用

- 基线：`49dc75e819`
- 症状：`tools/browser-webkit-host`（7）、`tools/browser-webkit-kind`（7）、`tools/browser-webkit-open`（9）、`tools/browser-webkit-observation`（5）、`tools/browser-tern-tab`（1）、`tools/browser-stealth-native`（1）、`tools/browser-queries`（1）、`tools/browser-implicit-roles`（1）失败；WebKitHost 报 `Executable not found in $PATH` 或等待进程握手超时。
- 根因：测试用的假宿主是无扩展名、依赖 shebang 的脚本，Windows 的 `Bun.which`/进程启动不会按 POSIX 方式解析执行；其余用例需要本机 Chromium/Puppeteer 与 Tern 页面套件，测试环境未提供。上游流水线假定 POSIX 可执行文件与本机浏览器。
- 本地修复：未修复（无仓库改动）。
- 验证：基线全量日志与当前 new 工作树隔离复跑均失败，失败集合一致。
- 上游状态：未提交
- 本轮复核：上游与本地 `webkit-fake-host.ts` 仍用 `#!/bin/sh` 启动，Windows 假宿主问题尚无等价修复证据。引擎定位夹具的独立本地适配见 Windows 平台适配条目，真实浏览器套件的环境缺口待复验。
- 移除条件：上游为假宿主提供 Windows 可执行包装，或在 CI 中声明浏览器依赖并按能力跳过。

##### 测试假设 `$HOME` 下没有 `.claude`/`.agents` 技能

- 基线：`49dc75e819`
- 分类：上游测试问题，本地适配保留。
- 症状：`test/skills.test.ts` 的 collision 用例与 `test/cli/skill-list.test.ts` 在开发者真实 `~/.claude/skills`、`~/.agents/skills` 存在时失败（项目祖先扫描把真实 home 的 `.claude/skills` 当作项目技能）。
- 根因：用例把 `os.homedir()` 指向临时 home，但夹具项目仍建在真实 home 的临时目录下；祖先扫描因此越过被 mock 的 home 并读取真实 home 的技能目录。
- 本地适配（保留）：`test/skills.test.ts` 的 `projectWithProviderCopies` 和 displaced 夹具在隔离 home 内建项目，使祖先扫描在 mock home 停止。
- 验证：`bun test test/skills.test.ts` 62 pass/1 skip；`bun test test/cli/skill-list.test.ts test/skillshare/pack.test.ts` 14 pass/1 skip。
- 上游状态：未提交
- 本轮复核：部分等价。上游 `4e7f76dbd8` 已把 CLI 技能列表的项目置于隔离 home 下。本地仍需为 `skills.test.ts` 隔离碰撞夹具。当前候选待复验。
- 移除条件：上游把夹具放在 mock home 下或显式传入 `repoRoot`/`home` 停止扫描。

##### skillshare 打包路径长度用例超过 Windows MAX_PATH

- 基线：`49dc75e819`
- 分类：上游测试问题，本地适配保留。
- 症状：`test/skillshare/pack.test.ts > enforces file count and path length limits` 在 Windows 上以 `ENOENT` 失败，因为 260+ 字符的夹具路径无法创建。
- 根因：用例未区分平台，Windows 默认 `MAX_PATH` 限制使超长路径夹具无法落盘；上游流水线只跑 POSIX。
- 本地适配（保留）：拆成两个用例：路径长度用例 `test.skipIf(process.platform === "win32")`，文件数量用例保留并在所有平台执行。
- 验证：`bun test test/skillshare/pack.test.ts` 8 pass/0 fail（含 1 skip）。
- 上游状态：未提交
- 本轮复核：保留。上游仍在同一用例中创建超长路径且未限定平台，本地用例拆分仍有差异。Windows 实机待复验。
- 移除条件：上游拆分用例或启用 Windows 长路径。

##### Windows Python 探测命中 Microsoft Store 占位符

- 基线：`49dc75e819`
- 症状：`python3` 解析到 `WindowsApps\python3.exe` 的 Store 存根，Python Eval/venv 相关探测失败。
- 根因：上游解释器探测按 `$PATH` 顺序取第一个 `python3`，Windows 的 Store 执行别名排在真实 Python 之前且不会报错。
- 本地修复：`src/eval/py/venv.ts` 新增 `isWindowsStorePythonAlias`；`src/eval/py/runtime.ts` 的 `enumeratePythonRuntimes` 与 `enumerateEvalPythonRuntimes` 过滤命中 `WindowsApps` 的候选；`venv.ts` 的 `systemPython` 改用 `$whichAll` 过滤后依次探测，避免 Store 别名遮蔽后续真实解释器。本机改名不再必需。
- 验证：`bun test test/core/python-kernel-env.test.ts` 11 pass/0 fail，含新增 win32 用例（mock PATH 仅含 `WindowsApps` 别名与真实解释器，断言只返回后者）；`bun run check:ts` exit 0。
- 上游状态：未提交
- 本轮复核：保留。上游 `runtime.ts` 与 `venv.ts` 都未过滤 WindowsApps 候选，本地 `9b5f6d2532` 的修复仍有差异。Windows 实机待复验。
- 移除条件：上游在解释器探测中排除 `WindowsApps` 存根后，删除该 helper 与两处过滤，并恢复本机 `python3.exe` 文件名。

#### Scenario: 记录新的基线缺陷修复

- **WHEN** 修复随 fork 保留的上游基线缺陷
- **THEN** 在同一次改动中新增一条记录，上述字段齐全；无法确认的项标注未验证，不得省略。

#### Scenario: 仅属于 fork 功能的缺陷

- **WHEN** 缺陷只出现在 fork 自有功能实现中
- **THEN** 不记入本规格，按对应能力处理。

#### Scenario: 上游同步核对

- **WHEN** 同步新的上游基线
- **THEN** 逐条核对上游状态和本地补丁。确认上游已有等效修复且本地补丁可删除时，从活动记录移除。仍需保留的修复保留原受影响基线，并更新复核与验证结果。
