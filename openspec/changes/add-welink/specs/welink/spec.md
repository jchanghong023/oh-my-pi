## ADDED Requirements

### Requirement: 内网显式启用
OMP MUST 仅在 OMP_OFFLINE=1 且显式传入 --welink 的交互会话启用收件，在底部显示 WeLink，退出停止收件。

#### Scenario: 非内网
- **WHEN** 仅使用 --offline 和 --welink
- **THEN** 启动报错提示需要 OMP_OFFLINE=1，不连接服务器

#### Scenario: 禁止带值误启用
- **WHEN** 启动参数为 `--welink=false`、`--welink=0` 或其他 `--welink=值` 形式
- **THEN** 提示该开关不接受附值，不启动收件器；裸参数后的正常消息仍可使用

### Requirement: 独立下载与持久化
客户端 MUST 每三秒通过 MLSD 发现 GreenTrans 根目录中的待收批次，只有本地保存或确认重复后才删除该远端文件。无文件时静默，网络异常下次再试。

#### Scenario: 多批积压
- **WHEN** 同一来源的目录列表以任意顺序返回多份 `omp_welink_{timestampMs}_{firstRecordId}_{lastRecordId}.zip`
- **THEN** 只按 firstRecordId 数值升序领取单层目录中当前可用的批次，记录号允许跳号，不等待缺号或下一轮轮询。Size 缺失或无效的条目本轮跳过，不下载、不删除，不阻塞其他批次
- **AND** 仅处理 Type=file 且完整匹配约定名称的条目。时间戳为 13 位十进制 Unix 毫秒，记录号为无前导零的十进制正整数，首号不大于末号。忽略 `omp_welink.zip`，不下载、不删除。跳过含路径、控制字符、临时后缀及其他无关条目

#### Scenario: 列表失败或下载不完整
- **WHEN** MLSD 未成功结束、传输失败、下载长度与 MLSD 返回的 Size 不符或发现文件仍在写入
- **THEN** 不将未确认的内容入队或删除，停止本轮领取，下轮重新列目录，不阻塞已入队消息投递

#### Scenario: 按名确认
- **WHEN** 下载 A 期间出现新批次 B
- **THEN** 仅在 A 已持久化或确认重复后对 A 的完整原名执行 DELE，不能删除 B。删除失败时下轮重新发现并去重，不直接重放删除命令

#### Scenario: 队首失败
- **WHEN** A 尚未成功投递时先后收到 B、C
- **THEN** 继续下载并持久保存 B、C，重启后按 A、B、C 顺序恢复，收件时提示一次

#### Scenario: 重复上传
- **WHEN** ZIP 的 MD5 与队列中、投递中或上一次成功投递的文件相同
- **THEN** 不重复投递，重启仍记住上一次成功摘要

#### Scenario: 空文件不阻塞后续收件
- **WHEN** 首次完整下载得到已发布的零字节文件
- **THEN** 保留远端文件，下一轮重新下载，同一文件名连续两轮传输成功且均为空时按损坏包落库、删除远端文件并丢弃空包，继续收件
- **AND** 传输失败或文件不存在时重置空包计数，非空文件按正常流程处理

### Requirement: FTPS 长连接与自动重试
收件器 MUST 复用健康的 FTPS 控制连接，每三秒轮询一次，不并发领取。每次传输使用独立的加密数据连接。

#### Scenario: 连续收件
- **WHEN** 多轮轮询中 RETR 返回 550 或成功领取文件
- **THEN** 保持同一登录会话，每轮重新 PASV，不重复认证或协商传输模式

#### Scenario: 异常恢复
- **WHEN** 服务器断开、登录失败、请求超时或传输失败
- **THEN** 丢弃失效连接，下一轮自动重新连接并登录，不删除未持久化的文件，不阻塞本地消息投递

#### Scenario: 停止收件
- **WHEN** OMP 退出时正在传输或等待下次轮询
- **THEN** 关闭控制连接及数据连接，不再发起重试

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

#### Scenario: 已接收后确认写入失败
- **WHEN** main 已接受消息，但 SQLite 确认事务失败
- **THEN** 同一进程内只重试记录摘要及删除队首，不再投递该消息；继续下载新文件，确认成功后按序投递后续消息

#### Scenario: Linux 内网临时文件
- **WHEN** 处理已持久化的 ZIP
- **THEN** 在 OMP 选定的个人缓存中创建独立解压目录，用后清理，持久数据库位置不变
- **AND** 优先使用通过校验的 `/dev/shm/omp-<UID>/`，共享内存未通过校验时使用个人持久缓存，不直接回退到系统临时目录

#### Scenario: 个人缓存不可写
- **WHEN** 无法在选定的个人缓存中创建解压目录
- **THEN** 告警并保留 ZIP，目录恢复可用后重试投递

### Requirement: 功能隔离
未启用 --welink 时，OMP MUST 保持普通启动和会话行为不变。

#### Scenario: 常规内网启动
- **WHEN** OMP_OFFLINE=1 但未传入 --welink
- **THEN** 不加载收件模块，不读取中转账号，不创建队列、状态提示或轮询定时器
