# upstream-bugfixes Specification

## Purpose

记录 fork 相对上游基线（`upstream/main`）修复的缺陷，使上游同步时能判断保留、移除或回馈上游，并避免同一缺陷被重复修复。

本文「同步远端」指随同步移动的 `upstream/main`；各条「基线」保留已确认受影响的版本。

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

v19.4.9（`67e3ac158b31c811b126d7e0e201ce62c60001b7`）复核：保留现有本地修复。Git 的 `core.hooksPath` 展开修复没有改变 Reftable 补丁读取；粘贴新增的密钥选项没有改变批量取消与回退的次序。上游仍未改动 Unix 超时的进程身份判断、VFS 重新打开、Mnemopi 凭据选择、子代理恢复集合持久化及 JS Eval 子进程输出通道。上游会话导航改为原地移动，没有替代定时提示的持久确认或 SDK 按根会话释放子代理。平台夹具条目的历史验证与移除条件不变，不视为本版重新实测。

v19.4.11（`466650e50829dfbc461ec28540dc2394d9cabe0f`）复核：保留现有本地修复，未发现上游替代。相比 v19.4.10，v19.4.11 的 `crates/` 变更只有 `crates/natives/src/hpatch/mod.rs`，没有改动 Unix 超时的进程身份、VFS 宿主文件池、文档根与固定文件名匹配、fold 的 UTF-8 locale 选择或 xkb 的 memfd 测试。本轮确认的 Rust 变更：`crates/vfs/src/{fs,file}.rs` 仍移除 VFS 宿主文件池；`crates/edit/src/path_policy.rs` 的文档根与固定文件名在 Windows 上按 ASCII 大小写不敏感、Unix 上精确；`crates/builtins/src/fold.rs` 的 UTF-8 测试在 `C.UTF-8` 不可加载时回退 `en_US.UTF-8`；`crates/natives/src/desktop/linux/wayland/xkb.rs` 的 memfd 测试改用 `SYS_memfd_create` 系统调用。平台夹具条目的历史验证与移除条件不变，不视为本版重新实测。

v19.5.1（`1260b67459232c47a4bfacc979d95c929f6e3525`）复核：本次仅对合并冲突实际触及的上游文件做源码对照，其余条目未逐条重新实测，状态与移除条件不变。上游本版将以磁盘租约目录为载体的会话所有权改为 daemon 内存租约（`packages/coding-agent/src/session/lease-client.ts`；`packages/utils/CHANGELOG.md` 明确删除 `getSessionOwnersDir()`），原 fork-runtime 的租约目录要求已按该架构改写。`session-manager` 的 ACP 关闭只清理原始空会话仍无上游替代：上游 `dropOnCloseIfEmpty()` 不携带 stub 文件与标头身份，也没有命名工作模式的保留规则，保留本地修复。会话导航的精确末端（`exactLeaf`）与 Undo 恢复仍为 fork 行为，v19.5.1 未提供等价选项。

v19.6.0（`f8e5b80af1229795be26731e0904864a0090f3de`）复核：仅对批量粘贴取消与 ACP 显式关闭两条记录做源码对照，未重跑测试。相较上次同步点 `09b153697ccc1e51916f3ac3caddbd1ca632ece9`，上游 `input-controller.ts` 仅新增 `/precise` 的草稿分派，取消粘贴仍立即释放暂存输入，不替代 fork 在路径回退后才重放输入的修复。上游 ACP 关闭仍调用无参 `dropOnCloseIfEmpty()`，未替代 fork 对原始空占位会话文件与标头的校验。两条修复继续保留；其余条目未逐条复核。

v19.8.16（`83588ff44170f7d425c20e3d09a708fb8ee18a76`）复核：逐条对照上次同步点（v19.8.15 之后的 `cf2b9937a19969038699e0c1f1fc808293ba17bf`）以来的上游提交（含合并）与合并前 fork（`bad6afacc3492ac042faa066fefd9aef994221b9`）。以下为源码和夹具复核，未逐项重跑历史验收；未发现本版新增的完整替代，原受影响基线、历史验证与移除条件不变。

- 终端与浏览器：上游改动 TUI 渲染和响应式更新，未替代等待光标回复时拆分 Esc。`input-controller.ts` 只精简 Finder 粘贴注释，仍需在取消后先回填路径再重放输入。`/copy` 与 `/rewind` 共用筛选不替代 Undo 的 `exactLeaf`。ARIA 元素身份修复 `882827c09d` 已在两端上游基线中；本地差异仍是隐藏菜单按 `scanId` 隔离，未见专门回归。
- 会话与存储：上游 `agent-session.ts` 的压缩失败状态清理不替代定时提示落盘确认与去重、ACP 原始空会话校验。保留 SQL/Redis 附件清理重试、追加回滚的 bigint 文件身份、长路径扫描和指定 ID 扫描前后的占用检查。
- 代理与服务：本地 SDK 关闭已按 `releaseRootRuntime(session.instanceKey)` 限定释放范围；仍需在恢复前一并记录全部待恢复 ID、按注册实例清理推测启动、预留新代理名称及 Team 满额时排队续派。MCP 清单部分失败报告、末个本地租约断开等待、发现期间释放后阻止连接均无上游替代。保留会话内启用语言服务时的状态更新与预热。
- Shell 与 Eval：#24844、#24846 保留会话环境和命令链中的变量变更，未替代 Linux locale 探测、Windows direnv 路径列表处理、PTY 程序名诊断或 Unix 超时进程身份检查。#24845 处理单元结束后仍运行的任务写文件及工具调用报错，不替代 Windows 取消时同步输出、前台求值转后台时的名额检查。上游改动跟踪脚本的环境注入，未收紧 `d172cc18dc` 的发布失败处理；仍需限定 Windows `EPERM` 且目标内容一致。跨 root 的 Shell 子作业仍无原子预准入，本地也未修补。
- 原生与文件：上游新增 WASM 分支并拆分 `task/native.rs`，没有解决 Windows 注册时提前创建 Tokio 池的问题，仍需本地首次安装同步。`path_policy.rs` 改用严格百分号解码，未替代 Windows 文档根及固定名称比较。保留 Reftable 重放补丁完整性检查、VFS 重开时检查当前权限及独立打开的偏移隔离、seccomp 自读探测与 rsync 取消结果一致性；上游 rsync 传输编码改动不涉及退出码。
- 启动与工具：#24054 修复短 `pr://` 的仓库解析，不替代 GitHub 提及从工作区根目录查询。保留静态帮助免加载原生模块、`--` 后按正文处理、扩展与根命令的 skill 参数归属、显式同名技能去重、按 `--cwd` 判断相对恢复路径归属及 daemon 运行目录固定。上游模型语法与审批变更未替代 Codex `--max-context` 帧错误降级、Mnemopi 官方来源凭据限制、Cursor 最终文本预览、预演禁止推送、拒绝计划模式时保留任务或旧模板外层循环引用保护。
- Windows 夹具：上游为两个原生加载探针增加 `wasm.js` 和依赖目录链接；`offline-root.js` 是 fork 加载器的导入，仍需随探针复制。Fleet 新增 Bash 卡片用例，未补本地 `getLeafId`。两项 stats 跨盘适配在共享的 `useStatsSandbox`；保留密钥及 profile 隔离、daemon 清理、WebKit `.cmd`、路径与本地化断言、启动等待、Python 写入换行与内核清理、JS worker 释放，以及 ACP、规则、记忆、usage、恢复、启动、SDK、计划评审、回顾与 perf 的缓存或目录清理。技能隔离 home 与 skillshare 路径用例拆分仍有差异。两项 dock 字形固定已由上游 `3704e726e0` 覆盖；合并前 `model-cache-rewrites.test.ts` 未见历史记录中的 30 秒设置，不计作现存补丁。真实浏览器套件仍待环境验证；扩展打包仍调用 `zip -qr`，不是仓库修复。
- Rust 夹具：上游 `ast_grep`、`sd` 更换差异库，direnv、rsync 与 Shell trace 更换编码库，未替代 Windows 路径、目录错误、命令、Perl、终端、取消及 DPI 适配。保留 `omp-ast` 按样本数采样、fold 探测可加载的 UTF-8 locale 和 xkb 测试直接调用 memfd 系统调用；Windows 与 CentOS 7 结果沿用历史记录。

##### 旧版 Pi 模块注册表将纯类型声明作为运行时模块加载

- 基线：上游 v19.9.0（`b07ddb6ca52430f54152e66b4212a3b8d524171b`）。
- 症状：在 Fork 的 Windows 和 Linux 独立版 AOT 构建中，Bun 1.5.0 于 `BindModules` 阶段报 `the file was bound without BindOptions::runtime`，无法生成可执行文件。
- 根因：上游新增 `@oh-my-pi/pi-utils/bun/global`，仅指向 `types/bun-global.d.ts`。模块收集器把显式导出的 `.d.ts` 当作可执行的 `.ts`，生成了对声明文件的动态导入。
- 本地修复：`packages/coding-agent/scripts/legacy-pi-virtual-module.ts` 的 `collectBundledPiEntries` MUST 排除纯声明入口，保留实际可加载的模块和类型声明文件，不关闭 AOT。
- 验证：在 `5031943dad` 使用 Bun 1.5.0（`9749a871a`）对照编译。原清单在 Windows x64 modern 和 Linux x64 baseline 均复现崩溃；仅从内存清单移除 `bun/global` 后两端均编译成功，`--version` 均输出 `omp/19.9.0`。
- 上游状态：未提交。
- 本轮复核：上游基线与 Fork 的模块收集器、`pi-utils` 导出配置相同；AOT 为 Fork 的构建方式。
- 移除条件：上游已避免将纯类型声明注册为运行时模块，撤销本地修复后两端均能正常构建并保留可执行模块。

##### `/mcp resources` 和 `/mcp prompts` 将服务器失败误报为空

- 基线：`056783de1d6e8d8017e5546f3cbc4aac4753f529`。
- 症状：已配置的服务器无法连接、拒绝授权或无法返回清单时，共用文本命令会隐去失败；若没有其他条目，就显示没有资源或提示模板，让用户误以为查询成功。
- 根因：`listFromServers` 静默跳过逐台服务器的连接或清单查询异常，仅凭收集到的条目数判断是否为空。
- 本地修复：`packages/coding-agent/src/slash-commands/helpers/mcp.ts` 保留成功返回的条目，按服务器报告失败及安全的状态或类别，并标记命令失败；提示用 `/mcp test <名称>` 排查连接，或在需要授权且使用 OAuth 时用 `/mcp reauth <名称>` 重新授权。不输出远端错误正文、凭据或错误中的 URL；查询都成功但清单为空时仍显示为空。
- 验证：`packages/coding-agent/test/mcp-command-catalog.test.ts` 覆盖两条文本命令在部分失败时保留成功条目、报告失败服务器和 HTTP 401，并给出重新授权入口；唯一服务器失败时，资源查询不误报为空，输出不泄露模拟令牌。未执行真实 OAuth。
- 上游状态：未提交。
- 移除条件：上游的共用命令同时保留成功条目、明确报告失败并提示连接排查或重新授权，不泄露远端错误正文或凭据；换用上游实现后上述定向回归通过。

##### Codex 连接建立后遇到 WebSocket 帧错误未切换到 HTTP 流式传输

- 基线：`197d70f47b60a47df7190c43e7ed01b5d1c1247e`。
- 症状：请求发出后遇到 `Invalid WebSocket frame: FIN must be set`，可安全重发的请求仍报错，后续重试可能反复使用故障通道。
- 根因：流式错误筛选未放行已有的连接故障类别，无法进入立即切换备用通道的分支。
- 本地修复：原先在 `--max-context` 下遇到帧错误后重连或临时回退 HTTP。现行 `bounded-context-recovery` 要求受限会话从首轮起仅使用 HTTP 流式传输，不再依赖帧错误后的通道切换。普通模式沿用上游行为。
- 验证：以 `omp --pi --max-context 98k` 连续对话、断流重试和恢复会话，确认均无 Codex WebSocket 握手，不重复执行已交付的工具操作；不带该参数时仍按原配置选择通道。
- 上游状态：未提交。
- 移除条件：受限会话已全程仅使用 HTTP 且上述回归通过时，移除仅为该模式保留的帧错误重连和临时降级处理，不改变普通模式。

##### Esc 紧接光标位置回复时被误识别为 Alt+F3

- 基线：v19.6.0（`f8e5b80af122`）。
- 症状：在终端按 Esc 退出工具历史时，若光标查询回复紧随按键到达，历史面板可能仍然打开。
- 根因：输入分词器将 Esc 和数字开头的光标位置回复合成一个组合键，解码器无法识别其中的回复。实测 `ESC ESC [1;1R` 被识别为 Alt+F3。
- 本地修复：仅在等待光标位置时，`packages/tui/src/driver/input/decoder.ts` 将已确认的光标回复与前面的 Esc 分开交付；没有待处理查询时保留组合键解析。
- 验证：Windows 单跑 `bun test packages/coding-agent/test/interactive-terminal-e2e.test.ts -t 'keeps reply space'`，66 项断言通过，覆盖工具历史退出、连续缩放、草稿保留和差异视图关闭。
- 上游状态：未提交。
- 移除条件：上游能在保留正常组合键的同时分别交付 Esc 和待处理的光标回复，且上述用例通过。

##### CentOS 7 缺少 C.UTF-8 时 fold 多字节测试按字节计列

- 基线：`466650e50829dfbc461ec28540dc2394d9cabe0f`（v19.4.11；`crates/builtins/src/fold.rs` 的 `utf8_locale()` 在 Linux 固定使用 `C.UTF-8`）。
- 症状：CentOS 7 的 `locale -a` 只有 `C`、`en_US.utf8`、`POSIX`，`fold` 的多字节用例在无法加载的 `C.UTF-8` 下按字节计列，CJK 宽度与换行断言失败。
- 根因：测试 helper 假设 Linux 门禁镜像总能加载 `C.UTF-8`，未探测可加载性；CentOS 7 只提供 `en_US.UTF-8`（`en_US.utf8`）名称。
- 本地修复：`crates/builtins/src/fold.rs` 的 `utf8_locale()` 先用 `crate::locale::locale_loadable("C.UTF-8", libc::LC_CTYPE_MASK)` 探测，不可加载时回退 `en_US.UTF-8`，并在 Unix 断言该 locale 可加载；产品 `fold` 实现不变。
- 验证：未在本轮重新运行；建议在没有 `C.UTF-8` 的 CentOS 7 上运行 `bun run test:rs -E 'package(omp-builtins) & test(utf8_locale_counts_display_columns_and_never_splits_characters)'`。
- 上游状态：未提交。
- 移除条件：上游测试自行选择主机可加载的 UTF-8 locale，或在最低 glibc CI 环境覆盖该用例后删除本地回退。

##### Windows 文档根与固定文件名按大小写不敏感匹配

- 基线：`466650e50829dfbc461ec28540dc2394d9cabe0f`（v19.4.11；`crates/edit/src/path_policy.rs` 与 pin 一致，无该规则）。
- 症状：Windows 上文档根的实际磁盘大小写与补丁/配置中的拼写不同（如磁盘为 `Docs/Areq/...`、输入为 `docs/areq/...`），或固定文件名写成 `PROPOSAL.MD`（在大小写不敏感文件系统上就是同一文件），原生 `write`/`edit` 在预览后按策略拒绝整次调用；计划模式 TS 侧已按大小写不敏感比较。
- 根因：Rust 文档策略对文档根做逐字节前缀剥离，并与固定文件名做 `OsStr` 精确比较；Windows 文件系统及 TS 守卫均大小写不敏感。
- 本地修复：`crates/edit/src/path_policy.rs` 用 `same_physical_path` 按组件 ASCII 大小写不敏感比较文档根，`strip_physical_prefix` 解析相对路径，`fixed_name_eq` 在 Windows 上大小写不敏感匹配固定文件名；Unix 保持精确，符号链接或联接替换仍被拒绝。测试见 `crates/edit/tests/session.rs` 的 `windows_document_root_matches_its_disk_case`、`windows_document_root_strips_missing_components_case_insensitively`、`windows_solution_mode_allows_uppercase_fixed_filenames` 与 Unix 的 `unix_document_root_stays_case_sensitive_across_missing_components`。
- 验证：未在本轮重新运行；建议 Windows 上运行 `bun run test:rs -E 'package(omp-edit) & binary(session) & test(windows_)'`，Unix 上运行 `bun run test:rs -E 'package(omp-edit) & binary(session) & test(unix_document_root_stays_case_sensitive_across_missing_components)'`。用户可见行为见 `restricted-document-planning` 规格。
- 上游状态：未提交。
- 移除条件：上游在文档策略中按宿主文件系统语义比较文档根与固定文件名，且上述 Windows 与 Unix 用例在对应平台通过。

##### Windows session deletion leaves artifacts orphaned in SQL/Redis storage

- 基线：`67e3ac158b31c811b126d7e0e201ce62c60001b7`（v19.4.9；`packages/coding-agent/src/session/indexed-session-storage.ts` 与该基线零差异）。
- 症状：Windows 上用 SQL/Redis 存储删除会话时，transcript 被删但其 artifacts 未被删除，永久留存在 SQL 表/Redis 与进程索引中；transcript 已消失后重试删除会提前 ENOENT 退出，孤儿无法经正常路径清除。`session-delete-purge-order.test.ts` 两用例失败（artifact 删除失败注入未触发、Redis strings 残留 1）。
- 根因：附件前缀按 `/` 匹配，漏掉 Windows 索引的反斜杠路径。日志先于附件删除，中途失败后重新打开存储，删除入口因找不到日志提前返回，不再查找残留附件。
- 本地修复：`packages/coding-agent/src/session/indexed-session-storage.ts` 统一路径分隔符后按完整目录前缀匹配，保留后端原始键；日志缺失时仍清理该会话的残留附件，不删除同名前缀的相邻会话。
- 回归验证：Windows 单文件重跑 `session-delete-purge-order.test.ts` 7/7、`sql-session-storage.test.ts` 17/17、`redis-session-storage.test.ts` 9/9。
- 上游状态：未提交。
- 移除条件：上游在 Windows 正确匹配附件目录，且附件清理中断、日志已删除后重新打开存储并重试仍能清除残留，不影响相邻会话。

##### Undo after rewinding can drop an unanswered prompt（已退役）

- 基线：`67e3ac158b31c811b126d7e0e201ce62c60001b7`（v19.4.9）。
- 症状：会话以尚未得到回复的提示结束时，先回退再点击 Undo，界面提示已撤销，但会话落在该提示之前。
- 根因：Undo 使用普通回退的定位规则；选择用户消息时，该规则定位到消息之前，而不是恢复保存的原位置。
- 本地修复：Undo 在 `selector-controller.ts` 通过 `AgentSession.navigateTree` 恢复确切的旧末端条目；普通回退仍应用提示与工具批次边界。
- 回归验证：会话历史导航用例断言回退再撤销能恢复持久化的未回复提示。
- 上游状态：未提交。现行上游没有此一键撤销入口。
- 移除条件：随 Fork 一键撤销功能移除，该修复和专属用例已退役；普通回退仍保留分支，`/tree` 的草稿保护见 `terminal-interaction`。

v19.4.3（`95ebe3e61d`）包含 `4ca10c01b2`，已在上游将 Shell 请求的 `Job` 装箱，并让 Windows 的进程输出查询和 `timeout` 空清扫不再触发对应 Clippy 错误。这些已解决的 Rust 门禁问题不再作为活动缺陷跟踪；fork 的 Unix 子进程身份追踪仍适用，见下文。

**v19.4.3 Windows 验收夹具适配（非产品缺陷）：** `eval/write-journal.test.ts` 的 Python 文件写入用例保留对两次写入快照的精确断言。初始文件仍是 LF；Python 文本模式的写入按平台断言换行（Windows 为 CRLF）。删除临时工作目录前释放该用例复用的 Python 内核，不修改产品行为。上游用例采用等效断言和清理顺序后移除此适配。

##### Windows 全量 TS 验收的测试平台假设

- 基线：`0c829830874b67f7e2a7759126e42890ca4d44c3`（v19.4.5）。
- 分类：上游测试夹具和平台假设，非产品缺陷；按用户明确授权仅调整测试侧。
- 症状：Windows x64 上 `bun run test:ts` 有 86 条失败，涉及 34 个测试文件：假 WebKit 主机无法启动、按钮名/区域设置断言不符、跨盘 TEMP 拼出 `C:\Users\jiang\F:\Temp\User\...`、临时目录与 SQLite WAL 删除时 `EBUSY`、Git 配置反斜杠与 `/tmp` 路径、环境 profile 泄漏。
- 根因：上游用例假设 POSIX shebang 可执行、英文 Chrome、TEMP 与 home 同盘、POSIX 路径与即时文件句柄释放，以及无命名 profile 的环境；本机 TEMP 位于 `F:\Temp\User`，会话带有 `OMP_PROFILE=glm`。
- 本地修复：`test/tools/webkit-fake-host.ts` 在 Windows 生成 `.cmd` 垫片；断言按平台派生路径与本地化名称；测试拆除前关闭 SQLite/会话/模型缓存句柄；测试内部隔离 profile 环境变量；`project-move`、`commit-git-config-global`、`python-executor.lifecycle` 等夹具按 Windows 路径与执行方式调整；`daemon/session-leases-module.test.ts` 的移动后路径按平台 `path.join`/`path.normalize` 断言，`fleet/fleet-threads.test.ts` 的 sessionManager 夹具补充 `getLeafId`。未修改产品源码、环境变量或测试行为语义。
- 验证：上述文件的分范围重跑均 0 失败（WebKit 21、浏览器/扩展 73、路径夹具 4+3+35+86、锁清理两轮 215+5、环境隔离两轮 80 pass/6 skip）；后续全量 TS 复核仅 `daemon/session-leases-module.test.ts` 与 `fleet/fleet-threads.test.ts` 失败，两文件定向重跑 35 通过、0 失败；`bun run fmt`、`OMP_FORCE_RUST_TASKS=1 bun run check` exit 0；Rust 全量 6958 pass/27 skip 且 doctest 通过。全量 TS 复跑在用户要求下停止，停止前已跑分桶均为 ✓、失败数 0，不据此宣称全量通过。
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
- 本地修复：`modes/controllers/input-controller.ts` 将图片、视频和音频附件的准备（包括音频路径解析和会话附件写入）与更新草稿分开。取消时移除加载占位（含从视频识别为纯音频的 WebM 的两个占位），将尚未就绪的路径以原始文本保留在当前草稿，再重放已排队的回车和后续输入；不等待未完成的路径解析、读取或写入，迟到结果不再发布到草稿。视频预览仍受超时约束。
- 回归验证：Windows 定向回归包含 `packages/coding-agent/test/input-controller-paste-burst.test.ts`，新旧用例均通过。
  - `includes every canceled path in the waiting submission before replaying later input`：整批路径随本条消息提交，后续输入归入下一条草稿。
  - `submits canceled paths before an unresolved image read finishes and ignores its late result`：图片读取未完成时仍可提交，迟到的读取结果不改变草稿。
  - `submits canceled paths while a clipboard attachment write is pending and ignores its completion`：剪贴板附件写入未完成时仍可提交，迟到的写入结果不改变草稿。
  - `submits the original paths and replays typing while the audio %s is stalled`：分别暂停音频路径探测、会话附件写入和纯音频 WebM 准备，确认不必等它们完成即可按原始路径提交、重放后续输入，且迟到结果不附加音频或更改草稿；未访问真实共享盘。
- 上游状态：未提交。
- 移除条件：上游取消图片、视频或音频粘贴时，先移除加载占位并写入整批回退路径，再重放输入；不等待未完成的路径解析、读取或写入，且迟到结果不影响草稿。视频预览仍有超时。

##### 浏览器动作使用过期 ARIA 引用

- 基线：`b28a3d938d`（v19.4.0；v19.4.1 仍受影响）。
- 症状：等待 `tab.act()` 判定期间，其他快照、页面导航或菜单扫描可能让动作命中不同元素。
- 根因：动作仅保留可复用的引用编号和隐藏菜单项的页面临时标记，未确认它们仍指向判定时的元素。
- 本地修复：上游 PR #24453（`882827c09d`）把 ARIA 引用绑定到元素与文档身份后，撤销 fork 的快照编号绑定和各浏览器后端的 `snapshotId` 传递，改用上游实现；`tools/browser/act.ts` 仅保留隐藏菜单标记的扫描前缀，防止判定期间其他菜单扫描（如 `tab.observe()`）重标记同一元素。
- 验证：合并 `a5437f9f44` 后 `bun run check` 通过；`browser-snapshot-plus.test.ts`、`browser-menus.test.ts`、`browser-nav-frames-dialogs.test.ts`、`browser-read-after-navigation.test.ts`、`browser-tern-tab.test.ts`、`browser-webkit-open.test.ts`、`browser-aria-snapshot.test.ts` 合计 105 通过，`browser-in-process-run.test.ts`、`browser-screenshot-plus.test.ts`、`browser-tab-call.test.ts`、`browser-busy-tab.test.ts`、`browser-cmux-observation.test.ts` 合计 47 通过；隐藏菜单标记的扫描隔离无专门用例。
- 上游状态：ARIA 引用部分已合并 `882827c09d`（PR #24453，尚未包含在 v19.8.14 及之前版本）；隐藏菜单标记的扫描隔离未提交。
- 移除条件：上游为 `tab.act()` 的隐藏菜单标记按扫描隔离，或能确认菜单项仍是判定时的元素；移除后上述浏览器测试通过。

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

##### CentOS 7（glibc 2.17）下 xkb memfd 测试无法链接

- 基线：`828ffec8b1`（v19.3.0；`upstream/main` `c1d4e56d48` 同样存在）
- 分类：上游测试平台假设，本地适配保留。
- 症状：CentOS 7（glibc 2.17）运行 `bun run test:rs`，`omp-natives` lib test 以 `rust-lld: error: undefined symbol: memfd_create` 链接失败，引用 `crates/natives/src/desktop/linux/wayland/xkb.rs` 的 `reads_the_keymap_from_the_start_of_a_shared_fd`；nextest 未开始。
- 根因：`memfd_create` 是 glibc 2.27 加入的符号，测试直接调用 `libc::memfd_create`；该 syscall 还需要 Linux ≥3.17 的内核。上游 Linux 门禁使用较新 glibc 与内核。
- 本地修复：该测试改用 `libc::syscall(libc::SYS_memfd_create, c"xkb".as_ptr(), 0)`，并用 `RawFd::try_from(fd).ok().filter(|&fd| fd >= 0).expect("memfd_create failed")` 校验返回值；写法与 `crates/shell/src/sys/spawn/unix/measure.rs` 一致，产品代码不变。
- 验证：CentOS 7 WSL2（glibc 2.17，内核 6.18）`bun run fmt:rs` exit 0；`bun run test:rs` 编译通过并执行 8148 条，8141 pass / 7 fail / 68 skip。7 条失败均为环境/平台：rsync 3 条与 `omp-vcs` detach 用例因 root 绕过权限/所有权检查、`omp-vcs` signing 用例因 OpenSSH 7.4 无 `ssh-keygen -Y`、`omp-shell` obash 用例因 CentOS 7 bash 4.2 使用 `BASH_FUNC_f()` 格式而 obash 导出 `BASH_FUNC_f%%`、`omp-natives` family-kill 用例的 SIGHUP 断言在当前 WSL/shell 环境失败（根因未进一步定位）；均与 memfd 修复无关。日志 `/root/omp-test-rs2.log`。
- 上游状态：未提交
- 本轮复核：保留。相同上游用例仍直接引用 `libc::memfd_create`，本地使用系统调用。v19.4.11（`466650e50829`）的 `xkb.rs` 未改动，v19.4.10→v19.4.11 的 Rust 变更也不含该文件。CentOS 7 实机待复验。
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
- 本地修复：假宿主部分已修复（历史记录为未修复）：`test/tools/webkit-fake-host.ts` 在 Windows 生成 `ABHost.cmd` 垫片，Unix 仍用 `#!/bin/sh`，详见「Windows 全量 TS 验收的测试平台假设」条目。Chromium/Puppeteer 与 Tern 页面套件依赖本机浏览器，本环境未提供，仍未修复。
- 验证：基线全量日志中本条各用例失败（历史背景）；假宿主启动用例随后随 `.cmd` 垫片在「Windows 全量 TS 验收的测试平台假设」条目下分范围重跑通过（WebKit 21）。真实浏览器套件用例未在本环境验证，不据此宣称这些用例通过。
- 上游状态：未提交
- 本轮复核：上游 `webkit-fake-host.ts` 仍用 `#!/bin/sh` 启动（基线 `f8e5b80` 同样如此），Windows 假宿主问题上游仍无等价修复；但本地已改为 Windows 写 `ABHost.cmd` 垫片、Unix 保留 `#!/bin/sh`，故本条原先「本地仍用 shebang、无仓库改动」的历史陈述对当前工作树已不成立（可由 `git diff f8e5b80 -- packages/coding-agent/test/tools/webkit-fake-host.ts` 核对）。引擎定位夹具的独立本地适配见 Windows 平台适配条目；Chromium/Puppeteer 与 Tern 真实浏览器套件的环境缺口仍未验证。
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

##### Windows 验收的环境依赖与上游用例差异

- 基线：`b417d79affbf235aa9f04d7e10bb83f5f01bda0a`，Windows x64、Bun 1.5.0。
- 分类：测试环境、路径及资源生命周期；不以其他平台通过代替 Windows 通过。上游状态：未提交。
- 链接权限：当前用户没有创建符号链接权限，技能、插件、配置、工作树、会话、更新和文件工具等 120 项在建链时返回 `EPERM`，另有 3 项 URL 链接用例无法用 `ln -s` 建链。`utils/test/browsers.test.ts` 解压 Linux 样本后 `readlink` 返回 `EINVAL`，与 Windows 无权限时提取普通文件副本的行为一致。不得把普通文件视为已验证链接行为。
- 路径与目录隔离：`utils/test/bun.test.ts`、`agent-session-acp-permission`、`path-literal-colon-selector`、`media-gen` 和 `event-controller-read-grouping` 依赖 POSIX 路径、`HOME` 或未缩写的临时目录；`discovery/custom-context-files` 从临时项目向上查找时还会发现真实用户目录的规则。Python RPC `test_client.py` 将系统路径与固定 `/tmp/...` 比较，导致路径及模拟恢复失败分支在 Windows 不成立。
- 句柄清理：`cli/auth-services-broken-extensions` 和 `perf/digest` 共 23 项删除临时目录报 `EBUSY`，分别残留 `legacy-pi-extension-cache.db` 或 `models.db`、`perf.db`。仅凭残留文件不能确认句柄持有者。`mcp-session-tool-views` 同时连接四个本地服务时在 `connectServers` 等待超过 30 秒，未进入正常的工具调用验证；阻塞根因未确认。
- 本地处理及验证：未更改上游断言、权限或平台假设。上述失败用例在 Ubuntu 26.04 复测通过，文件写入权限用例以非 root 账号执行。Python RPC 在 Windows 有 6 项失败（含子用例），Ubuntu 113 项及 37 个子用例通过。原始上游 Windows 对照也复现了摘要数据库删除失败、四服务连接超时和图库路径不符。
- 移除条件：相同 Windows 条件下，上游能区分链接与降级副本、路径等价性、临时目录归属，完成资源清理和并行连接，且对应验证通过。

##### Windows 测试依赖与浏览器兼容性

- 基线：`b417d79affbf235aa9f04d7e10bb83f5f01bda0a`。分类：环境依赖与浏览器兼容性；上游状态：未提交。
- 症状与根因：构建缺少 CMake；WindowsApps 的 `python3.exe` 是商店入口而非解释器，Eval 和 Binary Ninja 工作进程断管、缺少文件或启动超时。Edge 将 `chrome://version/` 重定向至 `edge://version/`，另有崩溃恢复、PDF 下载和截图用例失败。Windows 下页面与部分 Worker 返回的浏览器标识不一致，具体原因未确认。
- 本地处理及验证：隔离提供构建依赖和 Python 3.13，保留原检查及断言。Windows Rust 静态检查、测试及上述 Python 子进程用例通过；Chrome for Testing 159 下版本页、崩溃恢复、PDF 用例通过。项目锁定的 Chrome 157 下，Windows 原始上游和 Fork 的 `browser-stealth-native`、`stealth/worker` 各有一项失败；相同版本 Ubuntu 6 项通过。
- 移除条件：Windows 验收环境提供可运行的工具链与真实解释器，受支持浏览器通过对应的页面、进程和 Worker 测试。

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

**本轮复核（v19.4.4，`a9fcb2a51bc7`；仅源码对照，未重新运行验证）：** 保留本文件七项本地修复（`62df94d76d`）。上游未替代 PTY 启动失败时的程序名诊断、普通 Linux Bash 的 locale 回退、Windows direnv 路径列表处理或 Eval 并发发布时对完整匹配脚本的复用。`f1bfc3c6a3` 修正 Windows 重启时的 `--cwd` 转发，未解除静态帮助经 dotenv 提前加载原生 addon 的依赖。`b77d0c383c` 让 daemon 套接字权限错误立即返回，但仍未将客户端解析的绝对 `OMP_DAEMON_DIR` 传给子进程。远端 MCP HTTP GET 监听重连的修复不涉及本地租约；最后一个本地连接断开时仍需等待它触发的空闲服务停止，不能提前停止仍共享或在用的服务。

### Requirement: PTY 启动失败时指明可执行文件

PTY 启动失败时 MUST 报告未能启动的可执行文件并保留系统错误，不在新增的诊断上下文中包含命令参数。

#### Scenario: 不存在的可执行文件
- **WHEN** PTY 请求启动不存在的程序，且系统错误没有包含程序名
- **THEN** 失败消息仍指出该程序，且该启动失败不占用会话名。

##### 缺陷记录

- 基线：`95ebe3e61d`（v19.4.3）。
- 症状：中文 Windows 上失败消息只有系统错误，不能判断哪个程序没有启动。
- 根因：原生 PTY 把子进程创建错误原样返回，缺少启动目标。
- 本地修复：`crates/natives/src/pty.rs::run_pty_sync` 在既有错误上补充程序名，保留清理逻辑。
- 验证：Windows `bun run build:native` 后运行 `bun test ./.omp/tests/tui.test.ts --parallel=1 --timeout=30000 -t 'cleans up a failed executable launch and permits reusing its session name'`，1 通过。原 `missing.exe` 断言及会话名复用均未修改。
- 上游状态：未提交。
- 移除条件：上游提供等效诊断且原启动失败与会话名复用用例通过。

### Requirement: 本地 MCP 断开等待其不再共享的服务退出

显式断开最后一个本地 MCP 连接时，若本地服务已开始停止，断开 MUST 在该停止完成后返回。仍共享或正在执行工作的服务 MUST NOT 因此被提前终止。

#### Scenario: 最后一个本地连接断开
- **WHEN** 当前连接释放最后一份租约，且空闲服务随即开始停止
- **THEN** 断开等待服务退出，调用方可释放该服务的工作目录与文件。

##### 缺陷记录

- 基线：`95ebe3e61d`（v19.4.3）。
- 症状：`disconnectAll()` 已返回，但 Windows 上本地 MCP 子进程仍可能占用工作目录，清理报 `EBUSY`。
- 根因：`LocalMcpHost.release()` 与 `HostLink.close()` 未将已启动的停止操作传递给等待断开的调用方。
- 本地修复：`packages/coding-agent/src/mcp/{link.ts,host/contract.ts,host/local.ts}` 先交付断开，再等待最后一个本地租约实际触发的停止。
- 验证：Windows、CentOS 7 分别运行 `bun test ./test/mcp-manager-notification-listeners.test.ts ./test/mcp-host/local-host.test.ts ./test/mcp-host/integration-local.test.ts ./test/mcp-host/link-transport.test.ts --parallel=1 --timeout=30000`（`packages/coding-agent`），各 35 通过、0 失败。原 Windows 失败用例保留目录清理和通知断言。
- 上游状态：未提交。
- 移除条件：上游的本地断开等待服务退出，同时保留共享/在用服务的独立生命周期。

### Requirement: Windows 的静态 CLI 帮助不依赖原生 addon

Windows 上静态帮助 MUST 能在原生 addon 不可用时显示；读取启动 dotenv 不得为此触发 Windows 原生路径展开，也不得改变实际子进程的项目路径比较。

#### Scenario: 禁用 addon 显示帮助
- **WHEN** Windows 上 Bun 禁用 addons，并启动带 `--help` 的 CLI
- **THEN** CLI 正常显示帮助并退出，不因加载 addon 失败而退出。

##### 缺陷记录

- 基线：`95ebe3e61d`（v19.4.3）。
- 症状：`bun --no-addons … --help` 报无法加载 Windows 原生 addon；同一场景 `--version` 正常。
- 根因：启动阶段读取 profile dotenv 时，项目路径的 8.3 展开过早触发原生加载。
- 本地修复：`packages/utils/src/{dirs,dotenv-pin}.ts` 先使用可访问的 cwd 读取 dotenv，在实际需要比较子 Shell 的 dotenv 来源时才规范化路径。
- 验证：Windows、CentOS 7 的 `eval/process-entry-import.test.ts`、`cli-preset-flag.test.ts`、`profile-bootstrap.test.ts` 各 47 通过；`dirs.test.ts`、`procmgr.test.ts`、`env.test.ts` 分别 53、56 通过。原 `--no-addons --help` 用例未改。
- 上游状态：未提交。
- 移除条件：上游静态帮助与 profile 启动不再需要原生 addon，且子 Shell 仍能正确区分 dotenv 来源。

### Requirement: 普通 Linux Bash 不默认注入已知不可用的 locale

普通 Linux Agent Bash 没有显式 locale 时，若检测到 `C.UTF-8` 不可用，MUST 选用可用的 locale，不得把此选择应用到已有明确约定的内网 locale 或用户指定的 locale。

#### Scenario: CentOS 7 只有 en_US.utf8
- **WHEN** 普通 Linux Agent Bash 启动，主机没有 `C.UTF-8`，但装有 `en_US.utf8`
- **THEN** 子进程使用可用的 UTF-8 字符类别，排序类别保持 `C`，不会因 OMP 注入的 locale 在 stderr 输出启动告警。

##### 缺陷记录

- 基线：`95ebe3e61d`（v19.4.3）。
- 症状：CentOS 7 外部 shell 即使成功也打印 `setlocale` 警告，污染 stderr。
- 根因：普通 Linux 无条件注入 `LANG=LC_ALL=C.UTF-8`，但该名称在本机不可用。
- 本地修复：`packages/coding-agent/src/exec/non-interactive-env.ts` 缓存主机 locale 探测结果，优先保留 `C.UTF-8`，否则用可用的 UTF-8 字符类别或 `C`，保持明确指定的值与原内网规则。
- 验证：CentOS 7 的 `locale -a` 只含 `C`、`en_US.utf8`、`POSIX`。`bun test ./test/non-interactive-env.test.ts ./test/commit-selective-shell.test.ts --parallel=1 --timeout=30000`（`packages/coding-agent`）26 通过、0 失败，覆盖真实 `/bin/sh` 的空 stderr 和排序 locale，并通过原先被告警阻断的两条归因用例。
- 上游状态：未提交。
- 移除条件：上游能在缺少 `C.UTF-8` 的 Linux 保持有效默认 locale 与各调用方的既有优先级。

### Requirement: direnv 保留 Windows 路径列表的分隔和盘符

Windows 下 direnv 的 PATH 等路径列表 MUST 以 `;` 分隔，添加和移除操作不得把盘符冒号当作列表分隔符。Unix 的路径列表行为不变。

#### Scenario: 路径列表包含多个盘符
- **WHEN** `.envrc` 向 Windows 路径列表添加本项目目录和来自其他盘的目录，再移除匹配的旧目录
- **THEN** 每条路径保留完整盘符，匹配项被移除，其余项和顺序按原规则保留。

##### 缺陷记录

- 基线：`95ebe3e61d`（v19.4.3）。
- 症状：加载 `.envrc` 后，Windows PATH 项被冒号误接或拆开，命令可能无法查找。
- 根因：内置 direnv 标准库对 Windows 也用 `:` 分割和拼接路径列表。
- 本地修复：原生 direnv 标准库按平台处理路径列表，Windows 新增项保留原生分隔符；Unix 保持原行为。
- 验证：Windows 重建 addon 后 `bun test ./test/direnv.test.ts ./test/non-interactive-env.test.ts --parallel=1 --timeout=30000`（`packages/coding-agent`）48 通过、0 失败，包含未修改的原失败用例及跨盘 PATH、用户变量、MANPATH 的新增回归。CentOS 7 `test/direnv.test.ts` 30 通过、1 个 Windows 专用回归跳过。
- 上游状态：未提交。
- 移除条件：上游原生 Windows `.envrc` 保留各盘符和路径列表边界，跨盘用例通过。

### Requirement: daemon 客户端和子进程使用同一运行目录

客户端启动 daemon 时 MUST 使用同一个已解析的绝对运行目录连接客户端与 daemon，不能要求两者从各自 cwd 或 home 重新得出相同路径。

#### Scenario: 子进程的 cwd 或 home 不同
- **WHEN** OMP 客户端在启动 cwd 中计算出 daemon 运行目录，后台进程以不同的 cwd 或 home 启动
- **THEN** 后台进程监听客户端预期的端点，Bash 不因访问错误端点而等待启动超时。

##### 缺陷记录

- 基线：`95ebe3e61d`（v19.4.3）。
- 症状：Windows 上 Bash 在子代理运行和复活后各停滞约 10 秒；使用相对 `OMP_DAEMON_DIR` 也会遇到子进程切换 cwd 后的重解析差异。
- 根因：客户端在当前进程计算端点，但 `spawnDaemon` 未把其绝对运行目录传给子进程。
- 本地修复：`packages/coding-agent/src/daemon/client.ts::spawnDaemon` 固定后台进程使用客户端已解析的绝对运行目录。只有显式覆盖才通过 `OMP_DAEMON_DIR` 传递；默认实例固定端点后仍执行常规启动维护。
- 验证：Windows 诊断确认模型和复活正确到达 Bash，两次各等待约 10 秒；撤除全部诊断后，原 `test/task/parked-subagent-shell-release.test.ts` 1 通过，`test/daemon/client.test.ts` 和 `test/daemon/touch.test.ts` 10 通过。CentOS 7 同三文件 11 通过。以上均以 `--parallel=1 --timeout=30000` 运行。未单独对相对目录参数运行 CLI 用例。
- 上游状态：未提交。
- 移除条件：上游让 daemon 启动直接使用客户端解析的运行目录，原 Windows 复活和 daemon 专项均通过。

### Requirement: 并发 Eval 调用可以共享首次发布的文件跟踪脚本

并发启动的 Eval 调用 MUST 能使用同一套完整的内容哈希缓存脚本。若没有成功发布的匹配脚本，发布错误 MUST 继续报告。

#### Scenario: Windows 上两个 Eval 同时填充空缓存
- **WHEN** 同一会话的两次 Eval 同时准备文件跟踪，且缓存中还没有所需脚本
- **THEN** 一次发布的完整脚本可以供两个调用使用，两次 Eval 各自报告其子进程修改的文件。

##### 缺陷记录

- 基线：`95ebe3e61d`（v19.4.3）。
- 症状：两个 Eval 首次同时执行时，其中一个可能在脚本准备阶段失败，另一个等待共同条件直至超时。
- 根因：两次调用都发现内容哈希目录中的 `sitecustomize.py` 缺失，分别写临时文件；Windows 上后一次原子重命名在目标先被发布后报 `EPERM`。
- 本地修复：上游 `d172cc18dc` 已复用重命名失败时已存在的目标文件；本地保留更严格检查：`packages/coding-agent/src/eval/touch-hook/stage.ts` 仅在 Windows 重命名报 `EPERM` 且目标文件内容与应发布脚本相同时复用目标；清理败方临时文件，不忽略目标不存在、内容不符或其他错误。
- 验证：Windows 私有 19.4.3 daemon 的冷缓存诊断修复前捕获 `rename …sitecustomize.py.<id>.tmp -> …sitecustomize.py: EPERM`。修复后同一诊断 4/4 通过，各自归因 `cell1.txt`、`cell2.txt`；私有 daemon 下原样运行 `bun test ./test/eval/file-changes.test.ts -t 'two overlapping cells' --parallel=1 --timeout=30000`，1 通过。CentOS 7 同一原用例 1 通过；`test/eval/touch-hook.test.ts` Windows 3 通过、14 跳过，CentOS 7 16 通过、1 跳过。共享的 19.4.1 daemon 未修改，其触碰端点缺失是单独的环境问题。合并 `a5437f9f44` 后源码核对：上游只检查目标是否存在，不比较错误类型或文件内容；本地严格用例仍在。
- 上游状态：已合并 `d172cc18dc`（已包含在 v19.8.14），只复用已存在的目标文件，不校验错误类型与内容；本地严格检查未提交。
- 移除条件：上游仅在目标为完整匹配脚本时复用已发布文件，非 Windows、其他错误或内容不符仍报告错误；换用上游后 `test/eval/touch-hook.test.ts` 的严格用例通过。

### Requirement: ACP 关闭只清理原始空会话

ACP 显式关闭时 MUST 只清理由该连接的 `session/new` 创建、仍对应原文件且没有持久内容的空会话。加载、恢复、分叉或切换到的既有会话不得因从未发给模型提示而被清理。

#### Scenario: ACP 关闭只有 Team 模式记录的会话

- **WHEN** ACP 客户端加载、恢复或切换到只有工作模式记录的已保存会话后关闭它
- **THEN** 仍可列出并重新打开该会话，原有工作模式记录不丢失。

##### 缺陷记录

- 基线：v19.4.7 `b9b6b55799`，引入于 `16ecbee2f7`。
- 症状：关闭 ACP 加载的无消息会话可能删除原日志和附件，无法恢复已保存的工作模式。
- 根因：`session/close` 无条件标记当前会话可删除，且通用空草稿判定将模式记录视为启动元数据。
- 本地修复：`acp-agent.ts` 与 `session-manager.ts` 只标记 `session/new` 的原始文件和会话标头；删除时仍在锁内复核文件状态。
- 回归验证：`acp-agent.test.ts`、`session-manager/close-drop-empty.test.ts`。
- 上游状态：本地修复未提交上游。
- v19.4.9 复核：上游为 ACP 增加延迟生命周期通知及计划模型选择，没有限制已加载会话的空文件删除条件。保留原文件与标头身份校验。
- 移除条件：上游在相同加载、恢复和切换路径上保留既有会话，且仍清理原始空占位会话。

### Requirement: 丢弃推测启动不得终止同名已有子代理

丢弃未派发或未完成的推测任务 MUST 只释放该次启动实际创建或接管的子代理实例，不得用名称或父代理 ID 代替实例身份。

#### Scenario: 未获后台名额的同名推测启动被丢弃

- **WHEN** 已有子代理在运行，另一会话准备同名推测任务但未获后台名额，该推测任务随后被丢弃
- **THEN** 已有子代理保持注册及活动；若被丢弃任务已启动自己的子代理，则只回收其自身实例。

##### 缺陷记录

- 基线：v19.4.7 `b9b6b55799`，推测任务收尾源自 `98ded4aee2`。
- 症状：改写推测任务参数可能使另一 SDK 会话的同名子代理被终止。
- 根因：收尾按子代理 ID 和父代理 ID 找对象，不能区分未执行的推测任务和已存在的实例。
- 本地修复：`task/{index,executor,structured-subagent}.ts` 从实际启动传递精确的注册引用，未注册则不清理，实例不匹配则不释放。
- 回归验证：`task/speculative-launch.test.ts`，覆盖前台推测启动回收和未获名额的同名任务不影响其他实例。
- 上游状态：本地修复未提交上游。
- v19.4.9 复核：上游新增子代理后台收尾策略与 MCP 范围，没有以精确注册引用约束推测任务的释放。保留本地释放条件。
- 移除条件：上游只回收被丢弃任务的确切注册实例，且未注册或同名的其他实例不受影响。

### Requirement: 根命令启动保留扩展的 skill 参数归属

若已加载的扩展注册了 `--skill`，根命令 MUST 按现有扩展参数规则解释该标志。没有扩展接管时，`--skill <路径>` 仍可重复指定技能。

#### Scenario: 扩展布尔标志之后选择配置档

- **WHEN** 扩展声明布尔 `--skill`，用户在根命令中紧接该标志指定 `work` 配置档
- **THEN** 扩展收到开启标志，OMP 使用 `work` 配置档，不将预解析的参数当成技能路径。

##### 缺陷记录

- 基线：v19.4.7 `b9b6b55799`，引入于 `8255f2bbac`。
- 症状：扩展已有的 `--skill` 可能吞掉配置档参数或普通提示，启动时也可能将预解析的值当显式技能路径加载。
- 根因：配置档预解析把新内置参数当作固定的字符串标志，普通启动也没有用扩展感知解析的最终路径替换预解析结果。
- 本地修复：`cli/{args,flag-tables}.ts` 与 `main.ts` 保留配置档参数边界，先解析归属再在根命令会话应用技能路径。
- 回归验证：`profile-bootstrap.test.ts`、`cli-non-tty-launch.test.ts`。
- 上游状态：本地修复未提交上游。
- v19.4.9 复核：上游没有改动 `cli/{args,flag-tables}.ts` 的归属解析，根命令变更不替代显式技能路径的最终应用。
- 移除条件：上游在根命令预解析、扩展参数接管和会话创建期间使用一致的归属与参数边界。

### Requirement: 显式同名技能只注册一个命令

多个显式技能路径包含同名技能时，最后指定的路径 MUST 覆盖先前路径和发现的同名技能。补全、执行及重新发现后 MUST 使用同一技能。

#### Scenario: 两个显式技能路径提供同名技能

- **WHEN** 宿主或 CLI 按顺序指定两个同名技能并运行对应技能命令
- **THEN** 只出一个补全项，执行最后指定的技能；重载后不变。

##### 缺陷记录

- 基线：v19.4.7 `b9b6b55799`，引入于 `8255f2bbac`。
- 症状：同名技能出现两条补全，在终端和 SDK／RPC／ACP 还可能运行不同文件。
- 根因：显式路径合并未按名称去重，不同调用方分别选择首项和末项。
- 本地修复：`extensibility/skills.ts` 的 `withExplicitSkills` 在共享入口统一按名称选择，保持显式路径优先。
- 回归验证：`sdk-skills.test.ts`，覆盖补全、执行和重载。
- 上游状态：本地修复未提交上游。
- v19.4.9 复核：上游没有改动 `withExplicitSkills` 所在模块，保留最后一个同名显式路径优先。
- 移除条件：上游统一显式技能同名优先级，并在各调用面及重载后得到相同结果。

### Requirement: 相对 resume 路径的 profile 归属按 `--cwd` 目标解析

从任意工作目录启动时，`--cwd <root> --resume <相对路径>` 的自动 profile 归属判定 MUST 使用与会话打开相同的目标目录解析。

#### Scenario: 从外部目录以相对路径恢复会话

- **WHEN** 在另一目录运行 `omp --cwd <root> --resume profiles/work/agent/sessions/s.jsonl`，且继承 `OMP_PROFILE=home`
- **THEN** 自动选择 `work`，显式指定同一配置档时也不会误报冲突。

##### 缺陷记录

- 基线：`ef465a626f142ab7c31f812dae4a510193e31a6c`（v19.4.10）。
- 症状：从外部目录以 `--cwd` 加相对 `--resume` 启动时，自动的 profile 归属可能指向错误的 profile，导致使用其设置与凭据或误报冲突。
- 根因：pinned `packages/coding-agent/src/cli.ts:528` 对原始（可能相对的）参数直接调用 `profileOwningPath(extracted.resume)`；`main.ts:1775` 先以 `applyStartupCwd` 应用 `--cwd`，`main.ts:1344` 才用 `SessionManager.open(sessionArg, ...)` 打开会话，因此相对路径只在 opener 中按目标 cwd 解析。基线 `67e3ac158b31c811b126d7e0e201ce62c60001b7` 与 fork HEAD `be9394ba54059f6f324cfc7f5de37b2cd2813a24` 中 `profileOwningPath` 出现次数为 0，缺陷由 pinned 新功能引入，不破坏 fork 既有契约。
- 本地修复：在 `a5437f9f4403f4ea4347352bea1a2b22e7a82cd5` 基线上，启动阶段按 `--cwd` 目标解析相对会话路径，再判定归属。
- 验证：`profile-cli.test.ts` 通过隔离子进程覆盖自定义 `OMP_CONFIG_ROOT` 下继承其他环境和显式指定正确环境两种启动。
- 上游状态：未提交；缺陷在 pinned release 中仍存在。
- v19.4.10 复核：仅记录上游缺陷，本合并未加入本地修复。
- 移除条件：上游在调用 `profileOwningPath` 前按 `--cwd` 目标解析相对 `--resume`，且 profile 归属与 `SessionManager.open` 的解析一致，并有覆盖从外部目录启动该组合的回归用例。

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

### Requirement: Windows 测试清理在删除临时 home 前关闭共享模型缓存

计划评审与空闲回顾测试在 Windows 删除临时 home 前 MUST 释放测试持有的共享 `models.db` 连接，不得通过增加重试或改 TEMP 路径掩盖清理失败。

#### Scenario: 临时 home 删除撞上共享模型缓存连接

- **WHEN** 计划评审或空闲回顾用例结束并删除临时 home
- **THEN** 不因 `.omp/agent/models.db` 仍被占用而报 `EBUSY`。

##### 缺陷记录

- 基线：`ef465a626f142ab7c31f812dae4a510193e31a6c`（v19.4.10）。
- 症状：Windows 上 `interactive-mode-plan-review.test.ts` 出现 3 次 `EBUSY` 和相邻 3 次 `RangeError`，后者未证实为级联故障；`recap-journal-storage.test.ts` 有 8 次 `EBUSY`。残留目录含 `.omp/agent/models.db`。
- 根因：测试使用临时目录中的共享模型缓存，清理目录时未按 `model-cache.ts` 要求先释放连接。独立实验中数据库打开时删除失败，关闭后成功；未做进程句柄快照。
- 本地修复：两组测试在删除临时目录前关闭共享模型缓存。仅调整测试资源的释放顺序，不改生产行为、断言或重试次数。
- 验证：2026-12-10 Windows 实测，计划评审 82 项、空闲回顾 12 项通过；同日 `bun run test:ts` 256 批无失败，`OMP_FORCE_RUST_TASKS=1 bun run check` 通过。
- 上游状态：未提交；上述基线中两组测试均未关闭共享缓存。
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

### Requirement: Linux seccomp tracking reports its actual capabilities

Linux shell filesystem change tracking MUST report seccomp tracking as unsupported when `process_vm_readv` cannot read syscall arguments, even if the kernel supports seccomp user notifications.

#### Scenario: Kernel exposes notifications without process memory reads

- **WHEN** seccomp user notifications are available but a process cannot read its own memory with `process_vm_readv`
- **THEN** seccomp filesystem tracking is reported as unavailable and does not silently claim to capture child process changes.

##### 缺陷记录

- 基线：`917c501a5006798502bd9dec1c36babe6cd7c076`。
- 症状：子进程写文件后，Linux 文件变更收集器报告为空，而能力探测仍返回支持。
- 根因：`seccomp::supported()` 检查了内核版本和 user-notify 动作，但没有检查读取 syscall 参数所需的 `process_vm_readv`。
- 本地修复：`crates/shell/src/sys/spawn/unix/seccomp.rs` 将 `/proc` 工作目录解析和自读 `process_vm_readv` 纳入能力探测。
- 验证：`bun run fmt` 与 `OMP_FORCE_RUST_TASKS=1 bun run check` 通过；相关 Rust 定向用例 7/7 通过。全量测试未完成，先前运行在执行环境断开时中止并记录了失败；本次按用户要求未重跑。
- 上游状态：未提交。
- 本轮复核：此环境的 `process_vm_readv` 自读返回 `ENOSYS`；安装的 seccomp user-notify listener 可以正常接收写入通知。
- v19.4.9 复核：上游的 Python 预启动池改动在 Unix 派生路径，不检查记录器的 `process_vm_readv` 能力；`seccomp.rs` 未变，保留探测。
- 移除条件：上游在能力探测中确认 `process_vm_readv` 可用，或提供不依赖该 syscall 的路径读取方案。

### Requirement: GitHub 提及查询不占用工作区子目录

OMP 在 Git 工作区的子目录中加载 GitHub `@` 提及时，MUST 以当前 Git 工作区根目录运行用于提及的 `gh` 查询，不得将该子目录用作后台查询的进程工作目录。

#### Scenario: 后台提及查询期间删除子目录
- **WHEN** Windows 上从 Git 工作区子目录打开 OMP，后台加载 GitHub PR 或 Issue 提及
- **THEN** 查询仍使用该 Git 工作区的仓库配置，后台 `gh` 查询不会因将子目录作为工作目录而阻止其删除。

##### 缺陷记录

- 基线：`95ebe3e61da61c2d6e1bfaee8e95f604db5312f0`（v19.4.3）。
- 症状：从 Git 工作区的子目录打开 OMP 后，GitHub 提及预加载期间，Windows 删除或移动该子目录可能因 `EBUSY` 失败。
- 根因：提及预加载确认当前目录属于 Git 工作区后，仍在子目录内启动后台 `gh repo view`，导致 Windows 在进程运行期间锁住该目录。
- 本地修复：GitHub 提及的仓库解析、索引刷新和实时查询使用当前 Git 工作区的根目录；显式调用的 GitHub 工具不变。
- 本地补正（`a5437f9f4403f4ea4347352bea1a2b22e7a82cd5`）：首次切换子目录时重新识别远端并定期更新，插入带仓库限定的链接。`unified-mentions.test.ts` 和 `issue-pr-protocol.test.ts` 覆盖更换远端后同号 PR 的补全和读取；未重测 Windows 目录占用。
- 验证：Windows 清理诊断捕获到工作目录为目标子目录的 `gh` 进程，以及删除空目录时的 `EBUSY`。修复后，`unified-mentions.test.ts` 53 通过，覆盖子目录预加载和索引结果；`extension-session-modes.test.ts` 18 通过，包含原先清理失败的两例。
- 上游状态：本地修复未提交上游。
- 本轮复核：v19.4.4（`a9fcb2a51bc7`）的 `GithubMentionPart` 仍以当前子目录运行提及查询；保留 `f93c82eedf` 随合并引入的工作区根目录解析。仅源码对照，未重新运行验证。
- 移除条件：上游改用当前 Git 工作区根目录运行提及的后台查询，或以等效方式避免这些进程锁住工作区子目录。

### Requirement: Windows 跨项目会话列表包含长路径项目

在 Windows 上，跨项目会话列表 MUST 包含可读的长路径项目会话目录中的已保存会话，并继续返回普通绝对文件路径。

#### Scenario: 两个项目的会话目录分别为 259 和 260 个字符

- **WHEN** 两个项目各保存两条会话，普通绝对会话目录路径分别为 259 和 260 个字符，宿主在同一进程调用一次 `SessionManager.listAll()`
- **THEN** 列表返回两项目的全部四条会话，且四条会话的文件路径均为普通绝对路径，不带 Windows 扩展路径前缀。

##### 缺陷记录

- 基线：OMP SDK 19.4.4（现场基线 `63ae988b0b45`）；本地 `upstream` 基线 `52b733a8e7` 仍使用相同的扫描调用。
- 症状：Windows 上，长路径项目已保存的会话不出现在跨项目最近列表，但日志仍在磁盘上；同进程中的短路径项目会话正常列出。
- 根因：Bun 1.4.4 用 260 个字符的普通 Win32 路径作为 `Bun.Glob.scan()` 的工作目录时报告 `ENOENT`；会话扫描将其视为该项目目录不可用并跳过。259 个字符时不触发。
- 本地修复：`session-listing.ts` 的 `scanBucketFiles()` 仅将扫描工作目录转换为 Windows 扩展路径，对外仍用原目录拼接文件路径；不改变分组、排序、权限处理或恢复流程。
- 验证：Windows x64 上定向运行 `session-bucket-isolation.test.ts`、`session-symlinked-transcripts.test.ts` 和 `picker-title-index.test.ts`，19 通过、2 跳过、0 失败。边界回归用 `SessionManager` 写入四个真实会话，再验证一次 `listAll()` 返回四条记录及其普通绝对路径。
- 上游状态：本地修复未提交上游。
- 移除条件：上游或其受支持的 Bun 版本能完整扫描长路径项目且仍返回普通绝对路径，移除本地补丁后 Windows 边界回归仍通过。

### Requirement: 创建指定 ID 的会话时不得重复使用正在保存的草稿 ID

会话通过显式 ID 启动或新建时，若该 ID 的活跃草稿在查找期间落盘并关闭，OMP MUST NOT 将该 ID 判为可用于创建新会话。已找到且作用域允许恢复的会话仍可恢复。

#### Scenario: 原持有者在扫描后保存并关闭
- **WHEN** 请求新建指定 UUID 的会话，且原活跃草稿在被扫描的目录返回结果后写入记录并释放所有权锁
- **THEN** 拒绝将该 UUID 用于新会话，并提示该 ID 正在使用。

##### 缺陷记录

- 基线：`fc690c544c205744005b58e890d0592726500290`（v19.4.2），由 `5870d0d4de` 引入。
- 症状：草稿在目录扫描之后、所有权检查之前落盘并关闭时，新会话可能重复使用其 UUID，后续按 ID 恢复存在歧义。
- 根因：共享的显式 ID 解析器只在扫描完成后检查会话所有权锁，错过了扫描开始时仍持锁的草稿。
- 本地修复：`resolveExplicitSessionId` 在扫描前后都检查所有权；任一检查发现正在使用时，不创建同 ID 会话，已找到的允许恢复的会话不受影响。
- 验证：Windows 上 `session-explicit-id.test.ts` 的回归用例通过，在目录扫描取到结果后写入草稿并释放真实所有权锁，确认拒绝重复 ID。
- 上游状态：本地修复未提交上游。
- 本轮复核：v19.4.4（`a9fcb2a51bc7`）的 `resolveExplicitSessionId` 仍只在扫描后检查所有权锁；保留 `ceda1ede83` 随合并引入的扫描前检查，不改变允许恢复的范围。仅源码对照，未重新运行验证。
- 移除条件：上游能防止草稿在查找过程中落盘并关闭时重复分配其 ID，同时保留允许范围内的恢复行为。

### Requirement: rsync 返回与已确定结果一致的退出码

内置 `rsync` MUST 按已经确定的结果退出；传输期间处理的取消 MUST 返回退出码 20 并报告取消，之后到达的取消 MUST NOT 覆盖已确定的结果。

#### Scenario: 本地传输完成后才收到取消
- **WHEN** 本地复制已决定成功，宿主在停止工作子进程时才请求取消
- **THEN** 命令仍报告成功，不返回没有对应诊断的取消退出码。

##### 缺陷记录

- 基线：`18935d2b860988bcee2e621dbd660e30753031b1`。
- 症状：已完成的复制可能返回 20，却没有输出取消诊断。
- 根因：会话确定结果后，入口再次读取宿主取消标记并覆写退出码。
- 本地修复：`crates/builtins/src/rsync/session.rs` 在判定取消的阶段统一返回退出码及诊断，入口不再重新判定已完成的传输。
- 验证：回归用例 `late_host_cancellation_keeps_completed_copy_success` 覆盖收尾阶段取消；`cancelled_run_exits_20` 覆盖启动时已取消的场景。
- 上游状态：未提交。
- 本轮复核：v19.4.4（`a9fcb2a51bc7`）的 `run` 仍可在会话返回后根据取消标记覆写退出码；保留 `0a0bc2122f`，由确定结果的阶段同时决定退出码和取消诊断。仅源码对照，未重新运行验证。
- 移除条件：上游使用同一结果决定取消诊断与退出码，且晚到的取消不覆写已确定的结果。

### Requirement: 会话释放后 MCP 发现不得重新启动服务
关闭或重载 MCP 管理器后，旧的在途发现 MUST NOT 再连接或启动 MCP 服务。

#### Scenario: 配置读取期间会话被释放
- **WHEN** MCP 发现正在读取配置文件，所属会话调用 `disconnectAll()` 释放管理器
- **THEN** 该次发现不再连接服务；之后的显式刷新可重新发现并连接。

##### 缺陷记录

- 基线：`0ddb7599e4`（`upstream/main`；v19.7.0 `3f8bb10314` 同样受影响）。
- 症状：SDK 会话在 MCP 配置读取期间关闭后，背景发现仍会启动或连接 MCP 服务，注销的会话清理可能被延后，Windows 上还可能锁住临时工作目录。
- 根因：`MCPManager.#discoverAndConnect()` 在等待配置读取后直接调用 `connectServers()`，没有检查等待期间 `disconnectAll()` 已递增的 epoch；即使连接随后被中止，仍会先发起连接。
- 本地修复：`packages/coding-agent/src/mcp/manager.ts` 在 `#discoverAndConnect()` 进入时记录 `#epoch`，配置读取完成后若已变化就返回空结果，不启动发现到的服务；保留显式刷新和现有连接中止逻辑。
- 验证：`bun test packages/coding-agent/test/sdk-postmortem-process.test.ts --timeout=30000` 在本机安装插件提供 MCP 服务且后台发现跨越关闭时 3 通过、0 失败；同时确认没有新增会话级 postmortem 注册。
- 上游状态：未提交。
- 移除条件：上游的 MCP 发现与连接阶段能识别 `disconnectAll()`/重载并使旧发现失效，释放后的会话不再启动服务。

### Requirement: Windows 原生模块不得重复创建异步调度线程池
Windows 加载 OMP 原生模块时 MUST 只使用一组最多 4 个调度线程的通用 Tokio 运行时，不得在安装前额外按逻辑处理器数量启动默认池。文件搜索的独立调度线程和按需阻塞线程不计入此限制。

#### Scenario: 多核 Windows 主机启动多个交互实例
- **WHEN** 在 32 个逻辑处理器的 Windows 主机上打开多个 OMP 实例并调用原生异步功能
- **THEN** 每个进程的原生异步调用使用受限运行时，不再为每个进程多建 32 个默认调度线程

##### 缺陷记录

- 基线：`72c608d70e`（本地 `upstream`），Windows x64，32 个逻辑处理器。
- 症状：重大资源开销。空闲启动可观察到 36 个 `tokio-rt-worker`，而不是预期的 4 个。多开时每进程多建 32 个线程，增加系统内存提交压力；提交额度不足时有启动失败风险。不能把线程栈提交量当作实际常驻物理内存。
- 根因：napi-rs 在注册原生模块时调用 `start_async_runtime()`，提前初始化了默认运行时。加载器在动态库加载返回后才安装受限运行时，后者无法替换已经生效的默认池，两个池同时保留。
- 本地修复：Windows 注册阶段不强制首次构造 Tokio 运行时，保留已释放运行时的恢复路径；原生加载器并发安装时等待首次安装结束。保留动态库加载锁释放后的线程探测，不修改其他平台的通用调度策略。文件系统线程上限另见 `fork-runtime`。
- 验证：Windows x64（32 个逻辑处理器），`cargo build -p omp-natives` 后在独立 Bun 进程直接加载新模块。注册、重复调用安装入口、并发完成文件名与全文搜索后，`tokio-rt-worker` 实测依次为 0、4、4；`pi-fs-worker` 默认 16，指定 `TOKIO_WORKER_THREADS=1/4/32` 时分别为 1/4/16。四组均校验匹配结果并正常退出。`bun run test:rs` 定向 19 项通过，包含 `windows_async_exports_use_the_bounded_runtime_after_registration`、文件调度隔离和取消测试；`bun run check` 通过。
- 上游状态：本地修复，未向上游提交。
- 移除条件：上游在 Windows 首次注册时不再抢先创建默认池，加载后异步调用实际使用受限运行时，并通过多核 Windows 原生加载、搜索和退出验证。

### Requirement: 新建子代理在共享注册表中安全避让重名

同一进程共享注册表的新建子代理 MUST 把指定名称当作期望值，在首次对外发布标识或产生任务副作用前避开历史、已注册及正在启动的占用，使用原有可读数字后缀。只要存在安全候选，MUST NOT 仅因重名拒绝启动、串行执行全部任务、额外调用模型取名或重放任务。

#### Scenario: 同一或不同父会话重复指定名称
- **WHEN** 无历史占用时，同一父会话重复新建 `Installer`，或 A、B、C、A 依次新建且之前的代理仍保留
- **THEN** 从 `Installer` 开始按 `-2`、`-3`、`-4` 顺序分配，均成功执行。

#### Scenario: 十个真实 SDK 会话并发启动
- **WHEN** 同进程十个独立 SDK 父会话同时新建同名代理，至少有一次分配发生在其他启动已预留但尚未注册时
- **THEN** 十个子任务均能进入本地模型并完成，标识互异，任务可以重叠执行；各任务的请求次数与相同脚本无冲突时一致。

#### Scenario: 不同启动方式共享名称
- **WHEN** 批量、后台、普通 Task 或 Vibe 新建同名代理，包括尚未注册的推测启动
- **THEN** 各项正常执行并使用不同标识，首次进度和最终结果一致；采纳推测项不重复启动，丢弃时不影响其他实例。

#### Scenario: 嵌套代理与大小写安全
- **WHEN** `Parent` 下新建 `Worker` 和 `worker`，另一个父代理也新建 `Worker`
- **THEN** 前两者为 `Parent.Worker` 和 `Parent.worker-2`，另一父代理保留自己的前缀，父子路由正确；清洗、保留名、数字名和文件系统保护规则仍有效。

#### Scenario: 恢复历史后再新建
- **WHEN** 恢复的会话含旧子代理日志或产物，再次新建同名代理
- **THEN** 新代理避开旧标识，旧文件内容和历史读取不变，包含自定义会话存储中的记录。

#### Scenario: 完成后追问与消息路由
- **WHEN** A 的代理已完成但仍空闲或停放可恢复，B 新建同名代理后分别追问和投递消息
- **THEN** A 沿用原历史，B 使用新历史；工具结果、事件、日志、产物、代理通信与 `agent://`、`history://`、`proc://` 各自按既有语义关联正确实例，不串话。

#### Scenario: 恢复身份不匹配
- **WHEN** 恢复、续聊或接管要求精确身份，但所属会话或代理实例已不匹配
- **THEN** 继续拒绝，不改名、不投递、不替换或关闭其他会话的代理。

#### Scenario: 预留后失败或取消
- **WHEN** 预留后发生启动异常、取消、排队丢弃或工作线程退出
- **THEN** 只清理本次资源，仍可能写入时保护原标识，清理结束或既有清理时限届满后不留永久预留；无其他占用及历史限制的新会话可以再次使用原名，迟到的清理不影响新持有者。

##### 缺陷记录

- 基线：`upstream` `72c608d70e`。
- 症状：独立 SDK 会话同名新建时，后发任务可能在首次模型请求前报 `already owned by another session generation`。
- 根因：会话分配与进程预留分离；查询已注册列表看不到在途启动。批量 Task 还会在分配前直接拒绝重名。
- 本地修复：`task/output-manager.ts` 在新建时按候选名称调用现有原子预留，避开已登记及在途标识。Task、Vibe、结构化任务、扩展代理和克隆在发布名称前预留，按凭证交接与释放；同批重名也走分配器。精确身份操作不改名。
- 验证：Windows 真实 SDK 与本地模型下，修复前 A、B 首轮请求数为 1、0，B 报所有权错误；修复后为 1、1，分别使用 `ChatWorker`、`ChatWorker-2`。十个已打开的父会话并发派发，十个请求同时在途，十个独立标识、十个归属；混合批量、Vibe 与 Task 竞争、启动异常释放均通过。`sdk-session-context.test.ts`、`task/speculative-launch.test.ts`、`task/task-batch.test.ts` 覆盖回归。格式化与静态检查通过；24 个定向文件 448 项通过，另 1 项配置重载断言失败，绕过代理启动单独读取 `retry.modelFallback` 亦返回 `true`。
- 上游状态：本变更未提交上游。
- 移除条件：上游覆盖共享注册表下的新建冲突、释放和身份隔离，移除本地差异后上述验收仍通过。

### Requirement: Team 满额时保留顺序续派

OMP MUST 在工作名额用尽时保留已接收的续派，并在有名额时按序送达。

#### Scenario: 工作者结束前已收到下一项

- **WHEN** 并发上限为一，工作者在首轮结束前收到续派
- **THEN** 待首轮释放名额后自动继续，不因满额丢弃消息或允许后来的消息插队。

##### 缺陷记录

- 基线：`a5437f9f4403f4ea4347352bea1a2b22e7a82cd5`。
- 症状：同时运行的工作者达到上限后，已排队的消息无法继续。
- 根因：前一轮未释放名额即尝试续派，把满额当成启动失败。
- 本地修复：`vibe/runtime.ts` 在释放后调度续派，名额被占时保留等待并告知用户。
- 验证：`vibe/team-mode-flows.test.ts` 覆盖单名额、竞争名额及后续消息顺序。
- 上游状态：基线仍存在；未向上游提交。
- 移除条件：上游能在相同限额下按序续派，移除本地改动后回归仍通过。

### Requirement: Cursor 改动预览反映最终保存内容

OMP MUST 以写后格式化完成的文件为准展示 Cursor 改动。

#### Scenario: 写入后格式化恢复原文

- **WHEN** 格式化后文件与原文相同
- **THEN** 不显示不存在的差异，不替换上一批有效改动。

##### 缺陷记录

- 基线：`a5437f9f4403f4ea4347352bea1a2b22e7a82cd5`。
- 症状：普通转录或紧凑预览可能显示磁盘上不存在的改动。
- 根因：Cursor 按提交文本计算差异，写入工具还会格式化文件。
- 本地修复：`cursor.ts` 依据写入工具的最终文本展示。
- 验证：`modes/compact-file-diff.test.ts` 使用真实写入工具和格式化器检查文件与预览。
- 上游状态：基线仍存在；未向上游提交。
- 移除条件：上游同时保证写后内容和无改动时的预览准确，去掉本地改动后上述场景通过。

### Requirement: 参数分隔符后的帮助字样作为正文

OMP MUST 将 `--` 后的 `--help` 和 `-h` 作为用户提供的内容。

#### Scenario: 正文含帮助选项且启动参数冲突

- **WHEN** 执行 `omp --pi --no-tools -- --help`
- **THEN** 报告启动参数冲突并退出，不展示帮助来掩盖冲突。

##### 缺陷记录

- 基线：`a5437f9f4403f4ea4347352bea1a2b22e7a82cd5`。
- 症状：本应原样传入的文字使启动提前显示帮助。
- 根因：共用帮助检测遍历到了分隔符之后。
- 本地修复：`packages/utils/src/cli.ts` 的帮助检测在分隔符处停止。
- 验证：`cli-help.test.ts`、`cli-argv-routing.test.ts` 覆盖原样传入及冲突退出码。
- 上游状态：基线仍存在；未向上游提交。
- 移除条件：上游区分帮助参数和正文，去掉本地改动后相同测试通过。

### Requirement: 会话中启用语言服务时同步更新可用状态

OMP MUST 在运行中启用语言服务后刷新状态，并尊重延迟启动设置。

#### Scenario: 启动时关闭，稍后开启

- **WHEN** 在同一会话开启语言服务，随后关闭延迟启动
- **THEN** 状态列表出现可用服务，并开始预热。

##### 缺陷记录

- 基线：`a5437f9f4403f4ea4347352bea1a2b22e7a82cd5`。
- 症状：开启后状态仍为空，也不会按设置预热。
- 根因：服务列表和预热仅在初始启用时初始化。
- 本地修复：`sdk.ts` 在启用时填充状态所持列表，关闭延迟启动时触发预热。
- 验证：`sdk-tool-activation.test.ts` 覆盖从关闭到可用再到就绪；未连接真实语言服务器。
- 上游状态：基线仍存在；未向上游提交。
- 移除条件：上游支持同一会话内启用与预热，移除本地差异后场景仍通过。

### Requirement: 提交预演不得推送已有提交

`omp commit --dry-run` MUST 保持远端不变，即使同时指定 `--push` 且本地无待提交文件。

#### Scenario: 工作目录干净但本地分支领先

- **WHEN** 用户用 `--dry-run --push` 预演提交
- **THEN** 不推送本地分支；不带 `--dry-run` 的显式推送仍可执行。

##### 缺陷记录

- 基线：`a5437f9f4403f4ea4347352bea1a2b22e7a82cd5`。
- 症状：用户预演时，已有本地提交可能被意外发布。
- 根因：两条提交路径在没有文件时直接按推送选项执行，绕过预演判断。
- 本地修复：`commit/agentic/index.ts` 和 `commit/pipeline.ts` 的无文件路径也遵守预演模式。
- 验证：`commit-extension-providers.test.ts`、`commit-execute.test.ts` 用临时本地仓库验证两种预演均不更新远端，普通推送可更新。
- 上游状态：基线仍存在；未向上游提交。
- 移除条件：上游所有无变更分支都不在预演时推送，移除本地改动后测试仍通过。

### Requirement: 拒绝计划模式时保留任务

OMP MUST 在无法进入计划模式时保留用户草稿，不得直接执行附带任务。

#### Scenario: 在受限模式提交计划命令

- **WHEN** 以 `--no-tools` 或 `--pi` 启动后提交 `/plan <任务>`
- **THEN** 明确说明不能进入计划模式，任务不发送，完整草稿保留。

##### 缺陷记录

- 基线：`a5437f9f4403f4ea4347352bea1a2b22e7a82cd5`。
- 症状：计划模式被拒后，附带任务仍可能在普通模式发出。
- 根因：命令在申请切换后继续派发，没有判断是否成功进入计划模式。
- 本地修复：`interactive-mode.ts`、`builtin-modes.ts` 在进入失败时停止派发并保留输入。
- 验证：`interactive-mode-default-plan-mode.test.ts` 与 `goal-mode-integration.test.ts` 覆盖 PI 拒绝和正常计划路径。
- 上游状态：基线的 `--no-tools` 已有此问题；未向上游提交。
- 移除条件：上游拒绝进入时不再发送任务，去除本地差异后两种受限模式均能保留草稿。

### Requirement: 前台求值不占用后台任务名额

OMP MUST 在求值实际转入后台时才占用后台额度。

#### Scenario: 求值开始后后台名额已满

- **WHEN** 前台 Eval 运行期间其余后台作业占满名额
- **THEN** 本次求值留在前台运行，不中断，也不超额转入后台。

##### 缺陷记录

- 基线：`a5437f9f4403f4ea4347352bea1a2b22e7a82cd5`。
- 症状：仍在前台执行的求值会使其他后台作业提前被拒。
- 根因：后台任务统计包含尚未转入后台的 Eval。
- 本地修复：`async/job-manager.ts` 和 `tools/eval.ts` 区分前台求值，在转入后台时核对剩余名额。
- 验证：已运行作业和并发相关定向测试；未在真实终端实测多个入口同时竞争最后一个名额。
- 上游状态：基线仍存在；未向上游提交。
- 移除条件：上游前台求值不占后台名额且转入时遵守限额，去掉本地差异后回归仍通过。
