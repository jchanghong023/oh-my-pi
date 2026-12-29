# `--max-context` 真实模型手动验收

适用范围：开发机能访问 OpenCode Go，但没有目标内网网关。用源码版 OMP 和真实 `opencode-go/free` 验证业务恢复流程。主代理、子代理和各角色都经过本地 `openai/free` 入口，只有 OMP 到本地代理这一段受限。代理启动时刷新目录，转发时由 `opencode-go/free` 选择实际型号并在可安全重试时切换免费候选，禁用其他备用模型。这不是内网真机验收，也不属于自动化测试。

## 启动与取证

在仓库根目录安装锁定依赖，确认 Bun、当前源码所需的原生插件和 OpenCode Go 登录可用。没有可用免费候选或凭据时，停止验收并记录环境阻断，不指定其他型号。只使用合成数据，不发送公司资料。Windows PowerShell 示例：

```powershell
$proxy = (Resolve-Path .\packages\coding-agent\test\max-context-proxy.ts).Path
$dir = New-Item -ItemType Directory -Path (Join-Path $env:TEMP "omp-free-$([guid]::NewGuid())")
Set-Location $dir
bun $proxy --no-context-files --no-extensions --no-tools
```

每个场景重新创建工作目录并启动代理。多轮场景必须使用同一进程，等上一轮回答结束再发下一轮。默认 `--max-context 98k` 是 98,000 token；显式参数覆盖默认值。无论上下文多大，HTTP 正文和 WebSocket 单条消息的传输上限都是 100,000 字节，恰好等于上限放行，多一字节返回 403。

- 在另一个终端进入同一工作目录，运行 `Get-Content .\test-proxy.log -Wait`。`WS/full` 是全量，`WS/delta` 是增量，`HTTP/zstd` 是压缩上传。`original` 是原始字节数，`wire` 是实际传输字节数。`forward` 只代表代理放行，不表示模型成功。以模型最终回答和会话事件为准。
- 长消息推荐追加 `--mode rpc`，由本机调用方通过标准输入输出逐行收发 JSON。不要把长文本放到命令行，或让终端粘贴将其转为附件。收到 `ready` 后发送 `{"type":"prompt","message":"实际消息"}`，用 JSON 序列化整段文本，每条命令占一行。等 `agent_end` 后再发下一轮。`message_end` 中查看助手的文本、`stopReason` 和用量。
- 发送 `{"type":"get_state"}`，读取对应响应的 `data.contextUsage.contextWindow`、`data.contextUsage.tokens` 和 `data.sessionFile`。退出前保存必要的脱敏事件和用量记录；脚本退出后清理临时会话目录。工作目录里的代理日志和合成资料另行清理。
- 需要 `@compress` 时，启动前在该空目录的 `.omp/config.yml` 写入 `{"modelRoles":{"compress":"openai/free"}}`。不要直接填远端名称，否则会绕过本地网关。不要更改日常配置。其余场景不设置此角色。
- 本地入口沿用启动时免费入口公布的窗口。下文的 98k、30k、16k 和 400k 都是上限，实际窗口取模型窗口与上限的较小值。若窗口不足导致提前压缩、无法触发目标分支，记录该场景未覆盖。

## 容量、传输和自动压缩

1. **默认与覆盖。** 默认启动后问一道算术题，确认真实回答和 98,000 token 窗口。另起进程追加 `--max-context 30k`，确认变为 30,000。小请求应能看到 WebSocket 传输；压缩生效时 `wire` 小于 `original`。
2. **全量超限。** 默认启动，首条消息要求计算 39+16，附加 120,000 个英文句点并要求忽略它们。下一轮问 8+9。首条应为 `HTTP/zstd`，`original` 大于 100,000、`wire` 不超过 100,000。未发生正式压缩时第二轮仍走 HTTP。两次分别答出 55、17。
3. **自动压缩后续办。** 加 `--max-context 16k`。先让模型记住目的地 Tallinn 和编号 NUTMEG-314。下一轮附上 ` blue green orange violet` 重复 2,000 次，再下一轮附上 ` alpha hello tomorrow` 重复 840 次，每轮只要求回复 OK。最后只问“原来的目的地和编号是什么？”。核对 `auto_compaction_start.reason` 为 `threshold`，`auto_compaction_end` 有结果、未取消、未跳过，上下文占用下降，仍答出 Tallinn 和 NUTMEG-314。若未触发，继续分轮追加无关文字，不用手动压缩替代。

## 403、独立摘要和本地裁剪

以下各用新会话，追加 `--max-context 400k`，避免先碰到总窗口限制。第一轮只交代城市和编号，让模型确认，建立 WebSocket 连接。第二轮在随机数据前后说明数据无关、不要复述，要求只回答原城市和编号，不再给出答案。

构造随机数据：每行将 700 个独立随机字节编码为 Base64，行首加 `DISCARD: irrelevant telemetry `，共 135 行。不要重复同一行。若 `wire` 没有超过上限，略增行数；若摘要也超限，稍减行数。需要看到真实 `403`，不能把本地预裁剪、普通鉴权错误或上游限流算成触发成功。

| 场景 | 输入与配置 | 通过条件 |
|---|---|---|
| 未配置摘要角色 | Madrid、CLOVER-628；使用上述随机数据 | 403 后自动发送更小的请求，模型答对，无需重发 |
| 摘要成功 | 配置 `@compress`；Lisbon、MOSS-246；随机数据后追加“最后加 YES” | 403 后有独立 HTTP 摘要请求，随后主会话以更小的 `WS/delta` 继续，答出 Lisbon、MOSS-246 和 YES |
| 摘要失败后裁剪 | 配置 `@compress`；Vienna、STAR-9017；换成 106,000 个随机字节整体编码的 Base64 字符串 | 摘要最终未完成，主会话仍能自动缩小请求、答对。再追问原城市，仍答 Vienna，未重发原大包 |

在 `sessionFile` 的 JSONL 记录中找 `purpose: compaction:compress`。`stopReason: stop` 且有实际用量说明模型完成回答，结合后续传输和答案判断摘要是否被采用。`length` 表示达到输出上限。单次 `error` 后可能分块成功，不能只看第一条错误。若摘要最终成功，不能判定失败兜底已覆盖。真实模型输出有波动，未触发的分支应标为未覆盖。

## 子代理继承和独立恢复

在新工作目录准备 `city.txt`，内容为 `Porto`。另建 `packet0.txt` 到 `packet5.txt`，首行依次为 `VIOLET-10` 至 `VIOLET-15`，末行依次为 `MINT-20` 至 `MINT-25`。中间各放 105 行独立随机数据，每行用 210 个随机字节编码成 Base64，前加 `irrelevant telemetry `。此次启用任务、等待和读取工具：

```powershell
bun $proxy --max-context 400k --no-context-files --no-extensions --tools task,wait,read
```

要求主助手一次并行派两个只读子任务，不自行代读。一个读 `city.txt`；另一个在同一轮并行完整读取六个文件（如 `packet0.txt:1-107:raw`），只报告各文件首尾标记。主助手等待两者并汇总。

核对等待信息中的子任务窗口与主会话一致，且不超过 400k。对照代理时间戳、子会话记录和最终汇总：大任务确实遭遇 403 并自行恢复，小任务不受阻、独立完成，主助手最终返回 Porto 和全部 12 个正确标记。若只读首尾、分批读取或未出现 403，只能确认并行执行，不能判定独立恢复通过。
