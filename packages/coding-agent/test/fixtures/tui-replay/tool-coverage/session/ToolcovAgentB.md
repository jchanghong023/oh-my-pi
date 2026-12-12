# OMP 工具覆盖实跑报告 — Agent B（子代理）

## 1) 工作目录
`F:/Temp/User/omp-toolcov-20261212-1/agent-b`（唯一使用目录；未在项目目录试跑/写入）

## 2) 工具盘点（运行时直接暴露）
已暴露可直接调用：`read, write, edit, bash, eval, glob, grep, find, web_search, openspec, wait`（共 11 个）
未暴露为直接工具：`todo, ask, task, browser（专用）, ast_edit, debug, tui`
- `task`：按要求跳过（子代理不得递归派发）
- 其余未暴露项逐项在下表记“不可用：工具未暴露”，未以 eval/bash 冒充调用

## 3) 覆盖表

| 工具 | 用例 | 状态 | 实际观察摘要 |
|---|---|---|---|
| bash（Prep） | 写 a.txt–d.txt 各两行 | 成功 | a=`alpha initial/second line A`、b=`bravo initial/second line B`、c=`charlie initial/second line C`、d=`delta initial/second line D`，e.txt 未在此创建 |
| edit | S01–S04（测 edit initial→edited1） | 成功 | a/b/c/d 首行分别变为 `alpha/bravo/charlie/delta edited1`，工具回显逐行确认 |
| write | S05（测 write 新建 e.txt） | 成功 | 写入 22 字节，内容 `echo sample E\nline E2\n` |
| read | S06–S10（测 read 核对 edited1/e 内容） | 成功 | a–d 均为 edited1 版本；e.txt=`echo sample E / line E2` |
| edit | S11–S15（测二次 edit edited1→edited2、sample→final） | 成功 | a–d 变为 edited2；e.txt 变为 `echo final E / line E2` |
| todo | C01（测 todo init→view→done） | 不可用 | 工具未暴露，未能发起调用，未伪造列表 |
| bash | C02（测多行输出+非零退出码） | 成功 | 三行含中文/English 输出，`exit:0`；`bash -c 'exit 3'` 观察到 `nonzero_exit:3` |
| bash | C03（测回环 HTTP） | 成功 | `python -m http.server 18742 --bind 127.0.0.1` 本目录启动；curl `127.0.0.1:18742/a.txt` 返回 HTTP 200 且内容 `alpha edited2/second line A`；首次 `kill $(cat http.pid)` 未停掉（复查 curl 仍 exit 0），改用 `pkill -f "http.server 18742"` 后 curl exit 7（连接被拒），后台任务 python-http-2 已完成退出 |
| glob | C04（测列 *.txt） | 成功 | 见 e.txt、d.txt、c.txt、b.txt、a.txt 五文件 |
| grep | C05（测命中+不存在词） | 成功 / 观察到预期失败 | `edited2` 命中 a–d 首行各一；`ZZZNOTFOUNDXYZ` 返回 `No matches found` |
| find | C06（测以行为描述搜“读取文本文件或列目录文件”） | 调用失败 | 20s 超时于 filename ranking，verified 0 passages；仅弱字面命中 http.log 中 GET /a.txt 一行，不作语义命中结论 |
| read | C07（测读目录+读不存在文件） | 成功 / 观察到预期失败 | 目录列表显示 a–e.txt、http.log、http.pid；读 `definitely-not-exist-xyz.txt` 返回 `Path ... not found` |
| eval | C08（测 JS 计算+读 a.txt 实际值） | 成功 | JS 输出 `6*7=42`；读 a.txt 得内容 `alpha edited2\nsecond line A\n`，长度 28，行数 2 |
| web_search | C09（测公开查询） | 成功 | 查询 `Bun JavaScript runtime official` 返回 10 条结果，首条 bun.com 官网及 Docs 等 |
| openspec | C10（测 openspec） | 不可用 | 工具已暴露但无指定目录参数，固定为最近项目目录，在本目录无法合规试跑，故未调用、未在项目目录试跑 |
| ask | C10（测 ask） | 不可用 | 工具未暴露，子代理无操作者交互通道，未代答调用 |
| wait | C10（测 wait） | 按要求跳过 | C10 时点无阻塞等待对象，跳过；注：Prep 的 bash 后台任务曾用 wait 等待并取回结果（completed，1.9s 前完成） |
| write+read | C11（测富文本样例写入与回读） | 成功 | sample.txt 含中文行、英文行、制表符行、长行；回读四行一致；`awk` 测长行 len=236（>200），文件 376 字节 |
| browser/图片/文档 | C12（测浏览器/图片/文档工具） | 不可用 | 无专用 browser/图片/文档工具暴露（read 对文本文件已在 S06–S10/C07/C11 实测）；eval 说明中提及 browser 命名空间，但涉及真实用户标签页、无法保证仅回环且不导航用户页，未实际执行，不冒充覆盖 |

每组前述说明即各行括号内“一句话测什么”。

## 4) S01–S15 结论
**15/15 通过**，无失败步骤。S01–S04 edit、S05 write、S06–S10 read、S11–S15 edit 均独立串行单调用按序执行，期间未插入其他工具调用。

## 5) 未覆盖原因分类
- **未暴露**：`todo`(C01)、`ask`(C10)、专用 `browser`/图片/文档工具(C12)、`ast_edit/debug/tui`（非直接工具，未冒充调用）、`task`（按要求跳过）。
- **已暴露但不能执行**：`openspec`(C10) 无目录参数、只能作用于项目目录，按约束不得在项目目录试跑；eval 内 `browser` 命名空间因真实标签页与仅回环约束未执行。

## 6) 后台进程确认
自启的本地 HTTP 服务（端口 18742）已停止：pkill 后 curl 复查 exit 7，后台任务 python-http-2 通知 completed（exit 1）。无其他自启后台进程。临时样例文件（含 http.log/http.pid/sample.txt）按要求保留未删。