## Why

黄区用户希望在 Windows 11 x64 上用 OMP 管理原 Python 转发脚本的日常工作。手机或电脑发到 redomp 群的消息同步至电脑后，用户可以关闭终端，随时查看转发情况，停止后再继续处理待发消息。公司网络单向传输，发送端能观察到的最后一步是 GreeneTrans 上传结果。

## What Changes

- 新增中文命令组 `omp yellow-welink`，只提供 `start`、`stop`、`status`。无子命令显示帮助和简要状态。
- 使用 TypeScript 和 Bun FFI，通过 WeLink 自带的 x64 wxsqlite.dll 只读访问已获授权的本地记录。密钥仅由用户通过 WELINK_DB_KEY 提供。
- 沿用固定群、增量轮询、静默合批、Markdown 和附件 ZIP 格式以及 GreeneTrans 上传方式。每台 Windows 电脑最多运行一个黄区转发实例，支持后台运行、待发恢复、失败重试与状态查询。
- 仅以本地上传结果结束批次，不引入反向通信。每批上传 `omp_welink_{timestampMs}_{firstRecordId}_{lastRecordId}.zip`，重试沿用原名和原包，避免不同批次互相覆盖。切换前处理完旧批次，黄区和红区配套升级。

## Capabilities

### New Capabilities

- `yellow-welink`：Windows 黄区的 WeLink 消息转发和后台进程管理。

### Modified Capabilities

无。

## Impact

后续实现涉及 coding-agent 的命令注册、后台进程、用户私有状态目录和 Windows 运行时依赖。本提案仅新增规格。实现只支持 Windows 11 x64，复用现有构建、发布和测试流程。无需 Python、Frida、新 Rust 模块或单独安装 Bun，不分发 WeLink DLL。普通 OMP 不受影响。红区目录发现规则见 add-welink。

沿用原脚本按群转发的信任边界。群内所有成员都可能向内网主会话提交任务，部署前须确认群成员、账号和传输权限均受控。
