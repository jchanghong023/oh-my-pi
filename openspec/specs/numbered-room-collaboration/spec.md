# numbered-room-collaboration Specification

## Purpose

让可信隔离内网中的 Windows 和 CentOS 7 终端用户通过房号进行实时会话协作，来宾无需登录，且房间随主持会话结束而失效。

## Requirements

### Requirement: 编号房实时协作

在可信隔离内网中，Windows 和 CentOS 7 终端 MUST 提供 `/collab2 <房间号>` 和 `/collab2 join <房间号>`，允许多位来宾免登录加入主持会话。

#### Scenario: 多位来宾加入同一房间
- **WHEN** 主持人开房成功，至少两位来宾分别通过同一房号加入
- **THEN** 来宾可查看主持会话的实时对话并向主持人的 AI 发消息，不在各自的原会话执行该请求。

#### Scenario: 无效的开房或加入请求
- **WHEN** 房号已占用、房间不可用或参数有误
- **THEN** 说明占用、不可用或参数错误，不覆盖其他房间或进入错误会话。

### Requirement: 离开与房间失效

来宾 MUST 可用 `/leave` 返回原会话；主持人 MUST 可用 `/collab2 stop` 关房。主持人切换会话、退出或断线后，旧房号不得再进入旧房。

#### Scenario: 来宾离开
- **WHEN** 一位来宾使用 `/leave`
- **THEN** 该来宾回到原会话，其他来宾不因该来宾离开而掉线。

#### Scenario: 主持方导致房号失效
- **WHEN** 主持人使用 `/collab2 stop`、切换会话、退出或断线
- **THEN** 旧房号不可再用于加入旧房。

### Requirement: 可重复的隔离验收

编号房功能验收 MUST 在 Windows 和 CentOS 7 使用本地隔离的协议兼容 HTTP／WebSocket 服务，驱动真实编号房客户端、会话及协作传输完成上述全部场景；MUST NOT 依赖外部生产服务可用性。该服务仅为验收适配器，不作为随产品部署的生产服务。生产环境连通性 MAY 单独记录，MUST NOT 冒充已完成的本地验收或成为功能验收的前提。

#### Scenario: 两个平台独立重复验收
- **WHEN** 在 Windows 和 CentOS 7 的隔离配置中运行编号房验收
- **THEN** 均实际执行多来宾同步、主持消息路由、来宾离开、占用及参数拒绝，以及关房、切换会话、主持进程退出和断线后的旧房号失效。

#### Scenario: 不以缺环境或模拟结果通过
- **WHEN** 验收服务无法启动，或任一必需场景失败
- **THEN** 验收返回非零并报告具体原因；不得跳过场景、仅检查预设 HTTP 返回值、替换客户端状态或把缺少生产服务标为通过。
