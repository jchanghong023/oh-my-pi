# OMP 工具覆盖实跑报告（子代理 A）

## 1) 绝对工作目录
`F:/Temp/User/omp-toolcov-20261212-1/agent-a` — 唯一使用目录；未使用项目目录、项目文件、凭据或真实数据，无外发（C09 的 web_search 查询除外，见下）。

## 2) 工具盘点清单（运行时实际暴露）
已暴露并实际调用：`read`、`bash`、`edit`、`eval`、`glob`、`grep`、`find`、`wait`（用于 prep 后台结果）、`web_search`、`write`。
已暴露但未执行：`openspec`（无目录参数，见 C10）。
不可用：工具未暴露——`todo`、`ask`、`task`（且按要求禁止递归派发，记“按要求跳过”）、`browser`（直接工具）。
说明：`eval` 文档提及 session 工具名（ast_edit/debug/tui 等），本次未作为直接工具调用。

Prep（不计入必跑序列）：bash 在工作目录写 a.txt–d.txt，各两行 `X initial / second line X`，成功。e.txt 未提前创建。

## 3) S01–S15 必跑序列（逐组说明测什么）
结论：**15/15 成功**，独立串行、按序、无插入其他工具调用、未用 bash 代替 edit/write/read。

| 步骤 | 测什么 | 结果 |
|---|---|---|
| S01 | edit a.txt `initial→edited1` | 成功 |
| S02 | edit b.txt `initial→edited1` | 成功 |
| S03 | edit c.txt `initial→edited1` | 成功 |
| S04 | edit d.txt `initial→edited1` | 成功 |
| S05 | write e.txt `echo sample E\nline E2\n`（在此步才创建） | 成功，22 字节 |
| S06 | read a.txt 核对 edited1 | 成功 |
| S07 | read b.txt 核对 edited1 | 成功 |
| S08 | read c.txt 核对 edited1 | 成功 |
| S09 | read d.txt 核对 edited1 | 成功 |
| S10 | read e.txt 核对 sample 内容 | 成功 |
| S11 | edit a.txt `edited1→edited2` | 成功 |
| S12 | edit b.txt `edited1→edited2` | 成功 |
| S13 | edit c.txt `edited1→edited2` | 成功 |
| S14 | edit d.txt `edited1→edited2` | 成功 |
| S15 | edit e.txt `sample→final`（`echo final E`） | 成功 |

失败步骤：无。

## 4) 覆盖表（其余用例）

| 工具 | 用例 | 状态 | 实际观察摘要 |
|---|---|---|---|
| todo | C01 init/view/done | 不可用：工具未暴露 | 无 todo 直接工具，未冒充调用 |
| bash | C02 正常多行输出 | 成功 | 三行（含中文＋English）输出，exit 0 |
| bash | C02 非零退出 | 成功（观察到非零码） | `bash -c 'exit 3'` 后同命令观察到 `observed_exit:3` |
| bash | C03 回环 HTTP | 成功 | 工作目录起 `python -m http.server 18741 --bind 127.0.0.1`（服务名 toolcov-http-a），curl `http://127.0.0.1:18741/a.txt` 返回正文 `alpha edited2\nsecond line A` + HTTP_STATUS:200，curl_exit:0；未连外网 |
| glob | C04 列 `*.txt` | 成功 | 见 a.txt、b.txt、c.txt、d.txt、e.txt 共 5 个 |
| grep | C05 搜 `edited2` | 成功 | 命中 a–d.txt 各第 1 行 |
| grep | C05 搜 `ZZZNOTFOUNDXYZ` | 观察到预期失败 | `No matches found` |
| find | C06 “读取文本文件或列目录文件”，path 限定工作目录 | 调用失败 | 20s 超时：`filename ranking 0/5`，listed 5、scored 0、verified 0 passages；工具明示“不构成不存在证据”，不推断无命中 |
| read | C07 读工作目录 | 成功 | 列出 a–e.txt 及字节数 |
| read | C07 读 `definitely-not-exist-xyz.txt` | 观察到预期失败 | `Path '...definitely-not-exist-xyz.txt' not found` |
| eval | C08 JS (6*7) 并读 a.txt | 成功 | `product=42`；a.txt=`alpha edited2\nsecond line A\n`，28 字符，2 行 |
| web_search | C09 搜 “Bun JavaScript runtime official” | 成功 | 返回 3 条，含 bun.com 官方站与 bun.dev，结果真实返回 |
| openspec | C10 | 不可用（已暴露不能在范围内执行） | 工具无指定工作目录参数，操作对象为最近 OpenSpec 项目（项目目录），按范围禁止试跑，未调用 |
| ask | C10 | 不可用：工具未暴露、无操作者通道 | 未代答、未强行调用 |
| wait | C10 | 按要求跳过 | 无等待对象时跳过（注：wait 已实际用于回收 prep 的 bash 后台结果） |
| write+read | C11 富文本 sample.txt | 成功 | 中文行、英文行、含真实制表符行、>200 字符长行（awk 实测第 4 行长度 307）写入 516 字节，read 逐行原样核对（含制表符保持） |
| browser/图片/文档 | C12 | 不可用：直接工具未暴露 | 无 browser/图片/文档专用直接工具 |

## 5) 未覆盖原因分类
- **未暴露**：todo、ask（直接工具）、task（直接工具，且按要求跳过）、browser（直接工具）、图片/文档专用工具。
- **已暴露但不能在范围内执行/未执行**：openspec（无目录参数，会触及项目目录，故未试跑）；eval 的 `browser` 命名空间（文档称其驱动真实浏览器标签，未在回环隔离会话内执行，未访问外网账号）；find 已执行但超时失败，非未覆盖。
- **按要求跳过**：task 递归派发、C10 的无对象 wait。

## 6) 后台进程确认
- C03 服务 `toolcov-http-a` 已用 `o2ctl services stop` 停止（stop_exit:0）；停止后 curl 同地址 exit 7（连接拒绝），确认已停。
- `o2ctl services list` 中本服务状态为 `exited`（列表中其余服务亦为 exited，非本任务自启）。
- 临时样例保留在工作目录：a.txt、b.txt、c.txt、d.txt、e.txt、sample.txt，未删除。