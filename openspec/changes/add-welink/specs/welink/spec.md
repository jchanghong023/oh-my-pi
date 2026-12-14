## ADDED Requirements

### Requirement: 内网显式启用
OMP MUST 仅在 OMP_OFFLINE=1 且显式传入 --welink 的交互会话启用收件，在底部显示 WeLink，退出停止收件。

#### Scenario: 非内网
- **WHEN** 仅使用 --offline 和 --welink
- **THEN** 启动报错提示需要 OMP_OFFLINE=1，不连接服务器

### Requirement: 独立下载与持久化
客户端 MUST 每五秒轮询 GreenTrans 的 omp_welink.zip，只有本地保存或确认重复后才删除该远端文件。无文件时静默，网络异常下次再试。

#### Scenario: 队首失败
- **WHEN** A 尚未成功投递时先后收到 B、C
- **THEN** 继续下载并持久保存 B、C，重启后按 A、B、C 顺序恢复，收件时提示一次

#### Scenario: 重复上传
- **WHEN** ZIP 的 MD5 与队列中、投递中或上一次成功投递的文件相同
- **THEN** 不重复投递，重启仍记住上一次成功摘要

### Requirement: 主会话自动执行
客户端 MUST 将 ZIP 中递归收集的 Markdown、TXT、图片和 PDF 合并为一条用户消息自动执行，忽略其他文件，清理临时目录。

#### Scenario: 执行中插入
- **WHEN** main 正在执行任务并收到新消息
- **THEN** 使用原生 Steer 插入当前任务，进入 Steer 队列即确认投递，无需等待当前任务完成

#### Scenario: 空闲时启动
- **WHEN** main 空闲并收到 A，A 开始执行后又收到 B
- **THEN** A 启动新一轮对话，B 可在 A 结束前通过 Steer 插入

#### Scenario: 查看其他房间
- **WHEN** 用户在其他房间且收到仅含附件的包
- **THEN** 附件发给 main，不添加额外任务指令，不切换当前页面

#### Scenario: 文件损坏或无有效内容
- **WHEN** ZIP 损坏或没有支持的内容
- **THEN** 立即丢弃该包，继续下一条

#### Scenario: 提交失败
- **WHEN** main 未接受消息
- **THEN** 保留 ZIP 自动重试，接受后才记录摘要并清理 ZIP

### Requirement: 功能隔离
未启用 --welink 时，OMP MUST 保持普通启动和会话行为不变。

#### Scenario: 常规内网启动
- **WHEN** OMP_OFFLINE=1 但未传入 --welink
- **THEN** 不加载收件模块，不读取中转账号，不创建队列、状态提示或轮询定时器
