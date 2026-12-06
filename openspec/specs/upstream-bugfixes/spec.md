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

初始记录来自此前 45 项审查中已修复、可在上游发布版确认的缺陷；各条「基线」是已确认受影响的版本，不随同步变更。「验证」保留对应历史验收结果，不代表在 v19.4.4 重新执行。初始审查引用的 Windows 根目录 `bun run check` 通过，`bun run test:changed` 11,563 通过、326 跳过、0 失败；Windows Rust 验收 6,867 通过、21 跳过，文档测试 8 通过、30 忽略；Ubuntu Rust 验收 8,236 通过、58 失败、68 跳过，不视为 Linux 整体通过。

**v19.4.4（`a9fcb2a51b`）同步复核：** 对照上一发布版 `95ebe3e61d` 和合并前 fork `884fd87969` 的源码与提交，以下旧缺陷已由发布版覆盖，不再活动跟踪。fork 原始修复记录在 `19aa13bd17`；下列是实际进入发布版的上游提交，并非宣称上游合并了该 fork 提交。本轮未运行历史用例或平台验收。

- 选择性提交覆盖独立暂存的重命名目标（`b28a3d938d`，v19.4.1 仍受影响）：[#21693](https://github.com/can1357/oh-my-pi/pull/21693) `7e71d3d55a` 仅采纳有选中删除或匹配的显式重命名证据、且源和目标均唯一的暂存重命名。
- 被拒绝的 Cut Block 留下旧剪切块（`4d358eb90b`）：[#21692](https://github.com/can1357/oh-my-pi/pull/21692) `bcbdf90c9f` 在校验新剪切前撤销旧剪切。
- 超长 Shell 标准输入执行未完成语句（`4d358eb90b`）：[#21691](https://github.com/can1357/oh-my-pi/pull/21691) `493ed3b605` 在读取错误时丢弃未完成命令及 here-document，不改变正常 EOF。
- Python RPC SDK 拒绝 booldeck 回答（`b28a3d938d`，v19.4.1 仍受影响）：[#21694](https://github.com/can1357/oh-my-pi/pull/21694) `6d023d830d` 原样发送 `true` 和 `false`，上游回归断言收到的是布尔值。
- Cursor 协议重新生成遗漏命名空间编解码器（`b28a3d938d`，v19.4.1 仍受影响）：[#21696](https://github.com/can1357/oh-my-pi/pull/21696) `77ed445972c3279be9006209bdb0d31b37c1cefb` 和 `5fcd73333e` 收集普通及仅类型的命名空间引用。发布版生成产物包含 `cursor.ts` 历史读写使用的 `ConversationTurnStructureSchema`；本轮未重跑历史重放。
- 普通批量图片粘贴提前发送、视频预览失败后路径落入下一草稿（均为 `4d358eb90b`）：[#21701](https://github.com/can1357/oh-my-pi/pull/21701) `84a6f60210` 延迟整批输入重放，并在结束失败的附件加载前写入视频路径。随后引入的取消顺序问题另见下文。
- LSP 符号链接重命名通知与实际移动不一致（`b28a3d938d`，v19.4.1 仍受影响）：[#21698](https://github.com/can1357/oh-my-pi/pull/21698) `c8471758f9` 只规范化祖先路径，检查和移动末级目录项（含悬空链接）；`4fc205d2a8` 保留已打开文档的 URI，并处理重命名后的关闭通知。
- MCP 无游标的 GET 断开后停止接收通知（`b28a3d938d`，v19.4.1 仍受影响）：[#21699](https://github.com/can1357/oh-my-pi/pull/21699) `7de7408012` 与 `a02e139675` 支持已建立监听有、无游标时可取消地重开，限制无进展重试次数，不轮询未提供 GET 的服务；显式 `timeout:0` 与首次 GET 一样不限制单次连接时长。

v19.4.3（`95ebe3e61d`）包含 `4ca10c01b2`，已在上游将 Shell 请求的 `Job` 装箱，并让 Windows 的进程输出查询和 `timeout` 空清扫不再触发对应 Clippy 错误。这些已解决的 Rust 门禁问题不再作为活动缺陷跟踪；fork 的 Unix 子进程身份追踪仍适用，见下文。

**v19.4.3 Windows 验收夹具适配（非产品缺陷）：** `eval/write-journal.test.ts` 的 Python 文件写入用例保留对两次写入快照的精确断言。初始文件仍是 LF；Python 文本模式的写入按平台断言换行（Windows 为 CRLF）。删除临时工作目录前释放该用例复用的 Python 内核，不修改产品行为。上游用例采用等效断言和清理顺序后移除此适配。

##### Windows 全量 TS 验收的测试平台假设

- 基线：`0c829830874b67f7e2a7759126e42890ca4d44c3`（v19.4.5）。
- 分类：上游测试夹具和平台假设，非产品缺陷；按用户明确授权仅调整测试侧。
- 症状：Windows x64 上 `bun run test:ts` 有 86 条失败，涉及 34 个测试文件：假 WebKit 主机无法启动、按钮名/区域设置断言不符、跨盘 TEMP 拼出 `C:\Users\jiang\F:\Temp\User\...`、临时目录与 SQLite WAL 删除时 `EBUSY`、Git 配置反斜杠与 `/tmp` 路径、环境 profile 泄漏。
- 根因：上游用例假设 POSIX shebang 可执行、英文 Chrome、TEMP 与 home 同盘、POSIX 路径与即时文件句柄释放，以及无命名 profile 的环境；本机 TEMP 位于 `F:\Temp\User`，会话带有 `OMP_PROFILE=glm`。
- 本地修复：`test/tools/webkit-fake-host.ts` 在 Windows 生成 `.cmd` 垫片；断言按平台派生路径与本地化名称；测试拆除前关闭 SQLite/会话/模型缓存句柄；测试内部隔离 profile 环境变量；`project-move`、`commit-git-config-global`、`python-executor.lifecycle` 等夹具按 Windows 路径与执行方式调整。未修改产品源码、环境变量或测试行为语义。
- 验证：上述文件的分范围重跑均 0 失败（WebKit 21、浏览器/扩展 73、路径夹具 4+3+35+86、锁清理两轮 215+5、环境隔离两轮 80 pass/6 skip）；`bun run fmt`、`OMP_FORCE_RUST_TASKS=1 bun run check` exit 0；Rust 全量 6958 pass/27 skip 且 doctest 通过。全量 TS 复跑在用户要求下停止，停止前已跑分桶均为 ✓、失败数 0，不据此宣称全量通过。
- 上游状态：未提交。
- 移除条件：上游测试在 Windows 跨盘 TEMP、命名 profile、中文 Chrome 与真实句柄释放条件下能直接通过，且不再依赖 shebang 假主机。

##### Windows 构建依赖 `zip` 命令

- 基线：`0c829830874b67f7e2a7759126e42890ca4d44c3`（v19.4.5；相关上游实现来自 `17d5292dc4b`）。
- 分类：上游构建平台假设，本机环境补齐工具后通过。
- 症状：Windows x64 执行 `bun run build` 时，`packages/browser-relay/scripts/build-extension.ts:64` 的 `zip -qr` 报 `bun: command not found: zip`，整个构建以 exit 1 结束。
- 根因：发布浏览器扩展 ZIP 的步骤直接调用 POSIX `zip`，Windows 不自带该命令；仓库的 `scripts/pack-sdk.ts` 已有 Windows 使用 `System32/tar.exe --format=zip` 的先例，但该构建脚本没有对应分支。
- 本地修复：按用户决定在本机通过 scoop 安装 Info-ZIP `zip` 3.0（`scoop install zip`），仓库代码未改动。
- 验证：安装后 `bun run build` 六个工作区均 `Exited with code 0`；`command -v zip` 指向 scoop shim，`zip -v` 报告 Zip 3.0。
- 上游状态：未提交。
- 移除条件：上游在该构建脚本中为 Windows 使用内置 tar 或其他跨平台 ZIP 实现，未安装 `zip` 的 Windows 环境也能完成 `bun run build`。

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
- 本轮复核：v19.4.4 未改动 `crates/shell/src/tools/` 的超时收尾；上游仍按 PID 判断存活并向 PID 或进程组发信号。保留 fork 的进程身份检查及仅在 Unix 执行的超时清扫。
- 移除条件：上游的存活检查和信号派送均拒绝退出或身份不匹配的旧记录。

##### Unix VFS 重新打开文件时未重新检查 ACL

- 基线：`4d358eb90b`（v19.4.1）。
- 症状：ACL 已撤销访问权限时，同一变更范围内重新打开仍可能成功。
- 根因：宿主文件池按文件身份、所有者和模式复用旧描述符，不能代替 OS 的当前权限检查。
- 本地修复：`crates/vfs/src/{fs,file}.rs` 移除宿主文件池；每次按路径重新打开均交由 OS，既有打开句柄仍有效。
- 验证：Ubuntu Rust 的路径和权限用例通过，但以 root 运行未进入拒绝分支；macOS ACL 专项未运行。
- 上游状态：未提交。
- 本轮复核：v19.4.4 未改动 `crates/vfs/src/` 的宿主文件重开；v19.4.3 引入的 Windows 路径查找不代替 Unix 权限检查。
- 移除条件：上游重新打开时执行当前权限检查，同时保留已打开句柄的原有语义。

##### Unix VFS 在重命名或删除后混用独立句柄的偏移

- 基线：`4d358eb90b`（v19.4.1）。
- 症状：路径被重命名、替换或删除后，分别打开的文件在导出原生句柄时可能相互移动读写偏移。
- 根因：文件池无法重新打开原对象时，把同一个底层打开文件描述交给多个逻辑打开。
- 本地修复：`crates/vfs/src/{fs,file}.rs` 移除宿主文件池；独立打开各有原生句柄，仅显式克隆共享偏移。
- 验证：Ubuntu Rust 的 `scoped_native_descriptors_keep_independent_offsets_after_rename_or_unlink` 和原生锁释放用例通过。
- 上游状态：未提交。
- 本轮复核：v19.4.4 未改动 `crates/vfs/src/` 的宿主文件池；fork 仍保持独立打开各有原生句柄。
- 移除条件：上游在路径变化后仍保持独立打开的偏移和锁语义。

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

##### 取消批量粘贴时，已排队的回车抢在路径回退之前发送

- 基线：`a9fcb2a51b`（v19.4.4，源自 `7e2fb9a67d`）。
- 症状：多路径粘贴仍在处理时，先按回车、再按 Esc 取消，可能先发出不完整草稿，剩余路径落入下一条草稿。若为等齐路径而一直等待不响应取消的读取（如慢速 NFS），提交和后续输入也会卡住。
- 根因：取消信号立即释放输入暂存，已排队的回车可能抢在路径回退之前重放；但仅延后重放、等待读取自行结束，也无法保证取消及时生效。
- 本地修复：`modes/controllers/input-controller.ts` 将图片、视频附件的准备（包括会话附件写入）与更新草稿分开。取消时移除加载占位，将尚未就绪的路径以原始文本保留在当前草稿，再重放已排队的回车和后续输入；不等待未完成的读取或写入，迟到结果不再发布到草稿。视频预览仍受超时约束。
- 回归验证：`bun test packages/coding-agent/test/input-controller-paste-burst.test.ts`。
  - `includes every canceled path in the waiting submission before replaying later input`：整批路径随本条消息提交，后续输入归入下一条草稿。
  - `submits canceled paths before an unresolved image read finishes and ignores its late result`：图片读取未完成时仍可提交，迟到的读取结果不改变草稿。
  - `submits canceled paths while a clipboard attachment write is pending and ignores its completion`：剪贴板附件写入未完成时仍可提交，迟到的写入结果不改变草稿。
- 上游状态：未提交。
- 移除条件：上游取消时先移除加载占位并写入整批回退路径，再重放输入；不等待未完成的读取或写入，且迟到结果不影响草稿。视频预览仍有超时。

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

##### 旧提示模板迁移误译外层循环元数据

- 基线：`b28a3d938d`（v19.4.0；v19.4.1 仍受影响）。
- 症状：嵌套循环中的外层索引等元数据会被迁移成无效引用或改指内层循环。
- 根因：迁移器将不同作用域的 Handlebars 数据引用作为当前循环的普通变量处理。
- 本地修复：`scripts/migrate-prompt.ts` 仅转换当前循环支持的元数据，遇到无法等价迁移的引用时报告位置并保留原文件。
- 验证：Windows 门禁中 `migrate-prompt.test.ts` 4 通过，含两种外层引用的原文件保护用例。
- 上游状态：未提交。
- 移除条件：上游能正确转换外层引用，或明确拒绝并保留原模板。

以下历史复核以 fork 候选 `24aa3a5b5b` 和当时本地的 `refs/remotes/upstream/main`（`aa144e7187`）为对照；不是 v19.4.4 同步目标。条目仍保留原受影响基线及历史验证；本轮静态复核不是新的平台测试结果。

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

##### 子代理近期输出预览误删真实退出码行

- 基线：`828ffec8b1`（v19.3.0）
- 分类：上游源码缺陷，本地修复保留。
- 症状：子代理近期输出中真实包含 `[exit code 0]` 或 `[took 1.2s]` 的行被任务卡片当作运行器提示删除，用户看不到代理的原始输出。
- 根因：`packages/coding-agent/src/ui/tools/task/rows.ts` 的 `recentOutputText` 只按行文本正则剥离尾部提示，未区分结构化运行器元数据与代理正文。
- 本地修复：当前 `recentOutputText` 不再解析近期输出中的运行器提示模式，保留正文（`ed72695226`）。结构化的最终任务结果仍由自己的渲染入口处理。
- 验证：早期实现在 Windows x64、Bun 1.4.4 上 `bun test packages/coding-agent/test/ui/tools/task-recent-output.test.ts` 1 pass / 0 fail；真实 `[took 2.5s]` 和 `[exit code 0]` 保留，生成截断提示仍被剥离。
- 上游状态：已提交 [PR #21405](https://github.com/can1357/oh-my-pi/pull/21405)。
- 本轮复核：保留。上游 `recentOutputText` 仍按文本剥离尾部提示，未覆盖正文与提示长相相同的场景。当前候选待复验。
- 移除条件：上游改为按结构化元数据过滤运行器提示后删除本地改动。

##### CentOS 7 的 bash 4.2 无法导入 obash 导出的函数

- 基线：`828ffec8b1`（v19.3.0；`upstream/main` `c1d4e56d48` 同样存在）
- 分类：上游源码缺陷，本地修复保留。
- 症状：CentOS 7 运行 `omp-shell` 的 `background_commands_keep_fork_environment_and_cwd` 时，`export -f f` 后的 `bash -c f` 报 `bash: f: command not found`；`env` 中 obash 只导出 `BASH_FUNC_f%%`，而 CentOS 7 的 bash 4.2 只识别 `BASH_FUNC_f()`。
- 根因：bash 4.3+ 用 `BASH_FUNC_name%%` 传递导出函数，bash 4.2 用 `BASH_FUNC_name()`；obash 的 `build_env` 只发 `%%`，且 `Shell::create`、嵌套 shell 和宿主环境过滤只识别 `%%`。
- 本地修复：`crates/shell/src/bash/vm/command.rs` 的 `build_env` 为每个导出函数同时发 `BASH_FUNC_name%%` 与 `BASH_FUNC_name()`；`crates/shell/src/bash/vm/mod.rs` 新增 `exported_function_name()`，`Shell::create` 与 `nested.rs` 的 `fresh_shell` 同时接受两种后缀；`shell.rs` 的 `should_skip_env_var` 过滤两种拼写。
- 验证：CentOS 7 WSL2 上 `cargo nextest run -p omp-shell -E 'test(background_commands_keep_fork_environment_and_cwd)'` 为 1 passed / 0 failed；`env` 同时包含两种拼写时，bash 4.2.46 与 bash 5.2.21 的 `bash -c f` 都输出 `hi`；`bun run fmt:rs` exit 0。
- 上游状态：已提交 [PR #21402](https://github.com/can1357/oh-my-pi/pull/21402)。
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
- 根因：上游门禁只在 Linux/POSIX 运行；语料、路径拼接、errno 文本、可执行文件解析、terminfo 数据库与 DPI 语义均按 Linux 假设编写。
- 本地修复（按当前代码适配）：
  - `crates/builtins/src/{ast_grep,rsync/transport/tcp,sd,watchexec/tests,xargs}.rs`、`direnv/tests.rs`、`jq.rs`：期望值改用 `Path::join`/`MAIN_SEPARATOR`；`nul` 夹具改 `has-nul`；rsync 主机嵌入 NUL 使 `getaddrinfo` 确定性失败；xargs 在 Windows 用 `cmd.exe`/内建 `echo` 替代 `sh`。
  - `sed.rs`：新增共享 `open_read_file()`，把 Windows 对目录的 `PermissionDenied` 归一为 `IsADirectory`（Unix 行为不变）；`e` 命令期望按平台区分。
  - `perl/mod.rs` 的差分语料改为 `#[cfg(all(test, target_os = "linux"))]`；`perl/rx/mod.rs` 两个用例先 `binmode STDOUT`。
  - `crates/shell`：trace 用例用 `sh_single_quote` 引用脚本路径；`output_decode` 用例在 Windows 固定 UTF-8 fallback；`urlmap` 期望用同一 `quote_arg`；terminfo 用例增加 Windows 能力块；`obash` 用 `CARGO_BIN_EXE_obash` 作外部命令；取消用例改用 oneshot 启动信号 + 显式 abort token。
  - `crates/natives/src/desktop/win32/window.rs`：测试线程设 `DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE`、`DwmFlush()`，用 `move_window_by()` 替代混用坐标的 `place()`，测试后恢复上下文；产品代码不变。
- 验证：上述剩余项目的 Windows 专项用例通过（builtins 14/14、perl 112/112、shell 6/6、natives window 3/3）；此后 `bun run test:rs` 6752 pass / 21 skip / 0 fail（exit 0），`bun run check` exit 0。
- 上游状态：未提交
- 本轮复核：保留。上游相应测试仍缺本地路径拼接、保留文件名规避、Windows 子进程和 DPI 适配。逐组运行结果须在 Windows 重验。
- 移除条件：上游在 Windows CI 运行 nextest 并为上述平台路径提供等价夹具后，删除本地平台分支。

##### Windows 测试夹具的路径与平台假设

- 基线：`49dc75e819`（`upstream/main` `d57098104d` 同样存在）
- 分类：上游测试平台假设，本地适配保留。
- 症状：`bash-failure-result` 以 `/tmp` 为 cwd；`glob` 断言根路径字面量 `/`；`browser-webkit-kind` 假设 POSIX 执行位；`ui/dock` 固定 macOS 按键字形；后台启动用例过早断言，原生加载、ovnfs 及若干并行用例也依赖 POSIX 路径或时序假设。
- 根因：夹具按 POSIX 路径、执行位、进程启动与临时目录清理语义编写；低并发不能暴露相同的超时。
- 本地修复：
  - `bash-failure-result` cwd 改 `os.tmpdir()`；`glob` 用 `path.parse(path.resolve(searchPath)).root`；`browser-webkit-kind` 用现有 `hostExecutableName(process.platform)` 命名夹具、仅在非 Windows 断言执行位；`ui/dock/{looks,native}.test.tsx` 用 `setKeyHintPlatform("darwin")` 固定夹具字形。
  - `test/helpers/startup-background.ts` 让 `title-prewarm` 和 `history-picker-loader` 等待 `startupBackgroundWork`；`natives` 夹具补 `offline-root.js`、用 `path.resolve` 比较 `versionedDir`、使用 `XDG_CACHE_HOME` 并按平台取期望；`session-worktree` 在 Windows 额外写 `ovnfs.cmd`。
  - `mcp-command-reauth`、`workspace`、`model-cache-rewrites`、`advisor-toggle`、`hindsight-outbox` 和 `read-truncation-metadata` 的测试预算设为 30 秒；`utils/src/temp.ts` 将 Windows 删除重试窗口从 2 秒延长到 6 秒；`eval/agent-bridge-policy` 的共享 JS worker 使用 `describe` 级稳定工作目录。
- 验证：Windows 相关文件历史专项通过；`bun run test:changed` 9669 pass / 241 skip / 0 fail（9910 tests，911 files），`bun run check` exit 0。
- 上游状态：其余 Windows 夹具适配未确认有等效上游修复。
- 移除条件：上游夹具能在相同 Windows 路径、权限与时序条件下验证这些用例。

##### v19.3.0 同步后暴露的测试环境与夹具假设

- 基线：`828ffec8b1`（v19.3.0）
- 分类：上游测试平台与环境假设，本地适配保留；按当前 main 上下文取最小 hunk。
- 症状：
  - `packages/natives/test/addon-path-characters.test.ts` 的探针目录只复制 `loader-state.js`、`embedded-addon.js`、`version-sentinel.js`，而 `loader-state.js` 已导入 `./offline-root.js`，13 条用例均以 `Cannot find module './offline-root.js'` 失败。
  - `packages/coding-agent/test/stats-activity-db-lock.test.ts`、`test/stats-cli-summary.test.ts` 把 `path.relative(os.homedir(), tempDir/config)` 写入 `PI_CONFIG_DIR` 再拼回 home；Windows 的 TEMP 位于另一磁盘（`F:\Temp\User`）时 `path.relative` 返回绝对路径，配置根变成 `C:\Users\<用户>\F:\Temp\…` 并 ENOENT（3 条）。
  - `packages/coding-agent/test/model-registry.test.ts` 的 zhipu 凭据用例未隔离 `ZHIPU_API_KEY`；环境中的真实密钥在凭据级联中先于存储凭据，断言得到真实密钥（1 条）。
  - `packages/coding-agent/test/fixtures/daemon-harness.ts` 的守护进程目录在并行清理时偶发 `EBUSY`。
- 根因：上游只覆盖与 home 同盘的默认 TEMP、无 provider 环境密钥的 CI 和 POSIX 即时句柄释放；探针文件清单早于 `offline-root.js` 导入。
- 本地修复：探针复制清单补 `offline-root.js`（与 `loader-candidates.test.ts` 的 `LOADER_MODULES` 一致）。两个 stats 用例改用绝对 `OMP_CONFIG_ROOT` 并从临时根目录派生 agent 目录。`model-registry.test.ts` 在用例前隔离 `ZHIPU_API_KEY`，用例后恢复。当前保留的清理补丁让 `daemon-harness.ts` 的 `dispose()` 使用 `removeWithRetries()`。
- 验证：历史 Windows 专项覆盖原生探针、stats 路径、模型目录和 daemon 清理；`bun run test:changed --parallel=8` 11255 pass / 278 skip / 0 fail，`bun run check:ts` 和 `bun run check:rs` exit 0，`bun run test:rs` 6773 pass / 21 skip / 0 fail。
- 上游状态：未提交
- 移除条件：上游测试在同盘与跨盘 TEMP、带 provider 环境密钥、完整 loader 复制清单及 Windows 句柄释放延迟下运行后，删除本地适配。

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

##### Windows 下临时目录清理遇到未释放的 SQLite 句柄（EBUSY）

- 基线：`49dc75e819`
- 分类：上游测试问题，本地适配保留（已复跑的 EBUSY 用例均通过关闭句柄或调整清理顺序修复；完整 16 并行复跑 EBUSY 为 0）。
- 症状：`archive-prelude`、`archive activity`、`acp-agent`、`mcp-connection-status-events`、`mcp-manager-notification-listeners`、`sdk-autolearn-skill-notice`、`config/settings-registry`、`startup-cache`、`model-availability-live-settings` 等测试断言通过后，`afterEach`/`afterAll` 的 `rm` 因 `EBUSY: resource busy or locked` 失败，整条测试记败；单测耗时被拖到 2s 以上。
- 根因：测试进程仍持有模型目录缓存（`models.db`，`@oh-my-pi/pi-catalog/model-cache`）或 AgentStorage SQLite 句柄；Windows 拒绝删除被打开的文件，POSIX 允许。上游测试流水线只在 POSIX 运行，未在清理前关闭这些句柄。
- 本地适配（保留）：`test/usage-cli-extension-usage.test.ts`、`test/main-cross-project-resume.test.ts` 在清理前调用 `closeModelCache()`。`test/startup-composer.test.ts` 在删除临时目录前释放模型缓存、`AgentStorage` 与 `HistoryStorage`。`test/sdk-model-selection.test.ts` 关闭历史和模型存储，再用异步 `removeWithRetries()` 清理。
- 验证：上述文件 `bun test` 全绿（各文件 91/91、24/24、11/11、5/5 等）；16 并行 `bun run test:changed` 复跑 EBUSY 为 0，剩余 48 条失败均属其他平台/基线问题。
- 上游状态：未提交
- 本轮复核：保留 usage、跨项目恢复、启动和 SDK 模型选择夹具仍在使用的清理。Windows 实机待复验。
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
- 症状：`test/skills.test.ts` 的碰撞用例在开发者真实 `~/.claude/skills`、`~/.agents/skills` 存在时失败（项目祖先扫描把真实 home 的 `.claude/skills` 当作项目技能）。
- 根因：用例把 `os.homedir()` 指向临时 home，但夹具项目仍建在真实 home 的临时目录下；祖先扫描因此越过被 mock 的 home 并读取真实 home 的技能目录。
- 本地适配（保留）：`test/skills.test.ts` 的 `projectWithProviderCopies` 和 displaced 夹具在隔离 home 内建项目，使祖先扫描在 mock home 停止。
- 验证：`bun test test/skills.test.ts` 62 pass / 1 skip。
- 上游状态：未提交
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

#### Scenario: 记录新的基线缺陷修复

- **WHEN** 修复随 fork 保留的上游基线缺陷
- **THEN** 在同一次改动中新增一条记录，上述字段齐全；无法确认的项标注未验证，不得省略。

#### Scenario: 仅属于 fork 功能的缺陷

- **WHEN** 缺陷只出现在 fork 自有功能实现中
- **THEN** 不记入本规格，按对应能力处理。

#### Scenario: 上游同步核对

- **WHEN** 同步新的上游基线
- **THEN** 逐条核对上游状态和本地补丁。确认上游已有等效修复且本地补丁可删除时，从活动记录移除。仍需保留的修复保留原受影响基线，并更新复核与验证结果。

### Requirement: 关闭 SDK 会话不清理其他会话的子代理

同一进程中，关闭一个 SDK 顶层会话 MUST 只释放归属于该会话的已托管子代理，不影响其他会话继续使用各自的子代理。

#### Scenario: 两个项目的临时会话各自有子代理

- **WHEN** 同一进程中的两个项目各自打开一个临时 SDK 会话，分别有已托管的子代理，且宿主关闭其中一个会话
- **THEN** 被关闭会话的子代理被释放，另一个会话仍能访问并使用自己的子代理；关闭另一个会话时才释放它的子代理。

##### 缺陷记录

- 基线：`a9fcb2a51bc7`（v19.4.4）。
- 症状：关闭一个 SDK 会话后，另一个会话仍在，但它的子代理被销毁并注销。
- 根因：顶层会话关闭时调用全局子代理管理器的全量清理，没有按根会话过滤。
- 本地修复：`sdk.ts` 将顶层会话的根会话 ID 交给 `registry/agent-lifecycle.ts`，仅释放归属匹配的子代理；进程退出时保留全量清理。
- 验证：Windows 上使用两个项目的内存 SDK 会话复现关闭 A 销毁并注销 B 子代理；修复后 `sdk-session-isolation.test.ts`、`registry/agent-lifecycle.test.ts`、`acp-session-effects.test.ts` 合计 53 通过，覆盖 A 更换会话后关闭仍清理自己原有和当前的子代理，B 的子代理仍可获取，直到关闭 B。
  - 持久化补充验证：在 Windows 上用一个 Bun 进程打开两个项目的三个文件会话，以本地模拟模型并发对话，三份聊天记录分别落盘。关闭 A 的一个会话只回收其所属子代理，B 的子代理仍可获取，B 仍能继续对话；重新打开 A 的会话后可沿原记录继续对话。全部关闭后，从全新的 Bun 进程按项目列出历史并打开三份记录，确认各自的会话 ID、工作目录和两轮完整对话均正确，未串话。
- 上游状态：本地修复未提交上游；未核验是否已有等效上游修复。
- 移除条件：上游在并存顶层会话关闭时按根会话释放子代理，并通过双会话回归。
