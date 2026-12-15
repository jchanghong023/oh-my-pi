## ADDED Requirements

### Requirement: 黄区命令隔离
OMP MUST 仅为 Windows 11 x64 提供黄区转发，命令只支持 start、stop、status，不启动模型或内网收件器。

#### Scenario: 查看用法
- **WHEN** 执行 omp yellow-welink
- **THEN** 显示中文帮助和简要状态，不启动监听；未知子命令提示用法并非零退出

#### Scenario: 普通启动
- **WHEN** 运行普通 omp 或内网 omp --welink
- **THEN** 不加载黄区 DLL、不读取黄区密钥、不启动转发

### Requirement: 整机单实例启停与状态
每台 Windows 电脑 MUST 同时最多运行一个黄区转发服务，跨用户、登录会话和安装路径生效，不限制普通 OMP 进程。服务独立于终端运行。启动用户重复启停成功返回，查询和停止无需当前终端提供密钥。

#### Scenario: 启动及重复启动
- **WHEN** start 检查 WeLink、只读数据库访问、redomp 群和 GreeneTrans 成功
- **THEN** 后台就绪后返回 PID，关闭终端仍运行；再次启动返回原实例，不重置游标

#### Scenario: 跨账号或会话并发启动
- **WHEN** 同一台电脑上的不同账号或终端同时执行 omp yellow-welink start
- **THEN** 最多一个实例开始监听和上传，其他调用提示本机服务正在启动或已运行，不影响现有实例
- **AND** 其他账号不能查看私有状态或停止该实例；实例正常或异常退出后可重新启动

#### Scenario: 初始化失败
- **WHEN** WELINK_DB_KEY 缺失或无效，或任一依赖不可用
- **THEN** 提示失败原因及处理办法，非零退出，不遗留转发进程；不提取、保存或输出密钥及片段

#### Scenario: 查看状态和停止
- **WHEN** 执行 status 或 stop
- **THEN** status 显示运行状态、可用的 PID、实际匹配的群名、待发数、最近消息与上传时间、上传结果和脱敏错误
- **AND** stop 只停止本实例，等待在途上传结束或超时，保留未确认项；已停止时返回成功，无响应时报告失败

### Requirement: 增量合批与恢复
服务 MUST 每秒检查 redomp 群，按本地记录号顺序采集所有成员的新增消息。匹配群名时忽略大小写、空白、连字符和下划线。

#### Scenario: 连续发送
- **WHEN** 手机和电脑的消息在第 0、3、6 秒被发现
- **THEN** 最后一条静默满 5 秒后合为一批，不包含其他群或启动前的历史消息

#### Scenario: 服务重启
- **WHEN** 记录 101、102 已待发，停机期间新增 103，重启后新增 104
- **THEN** 恢复同账号同群的 101、102，跳过 103，再处理 104，不跨账号或群发送

### Requirement: 批次文件名与重试
黄区 MUST 使用 `omp_welink_{timestampMs}_{firstRecordId}_{lastRecordId}.zip`。timestampMs 取首次封包时的 13 位 Unix 毫秒，首尾字段取按升序排列的第一条和最后一条 RECORD_ID，均为无前导零的十进制正整数。首次上传前将文件名写入现有待发记录并保存原包。内部归档格式保持不变。

#### Scenario: 同一毫秒封包
- **WHEN** 两批记录分别为 101 至 103 和单条 104，封包时间均为 1797213600123
- **THEN** 分别上传 `omp_welink_1797213600123_101_103.zip` 和 `omp_welink_1797213600123_104_104.zip`

#### Scenario: 上传确认超时后重启
- **WHEN** 已封包批次没有确认
- **THEN** 复用已保存的文件名和原始字节，其他文件的 STOR 成功不能确认本批

### Requirement: 单向上传
服务 MUST 按上述命名规则生成 ZIP 并串行上传，以本地 GreeneTrans 结果为终点，无内网状态或回执。

#### Scenario: 文本和附件混发
- **WHEN** 一批含文本、可用图片和缺失文件
- **THEN** messages/ 下仅一份带时间戳的 Markdown，引用 files/ 下按记录号和安全文件名保存的图片，缺失项标注“未取到本地文件”

#### Scenario: 判定上传结果
- **WHEN** 工具正常退出且本次新增日志中目标 STOR 对应 226 Transfer complete.
- **THEN** 显示上传成功并清理本批；失败、超时或只有旧日志时保留原包重试

#### Scenario: 附件超限
- **WHEN** 单个附件超过 128 MiB，或加入附件会超出 256 MiB 包预算或一万条归档条目上限
- **THEN** 在消息记录中标注跳过该附件，继续打包后续文字和可容纳的附件，不反复重试同一批

#### Scenario: 不按同名文件猜测附件
- **WHEN** 消息未提供可用的本地缓存路径
- **THEN** 仅使用内容摘要匹配的缓存文件，无法核实时标注未取到文件
