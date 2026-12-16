## Why

用户离开电脑后，希望通过手机 WeLink 继续操作 Windows 上的 OMP，沿用当前项目和主会话上下文。

## What Changes

- `omp --yellow-welink` 连接个人专用群 yellowomp。默认执行群消息但不回群，忙时用 Steer 补充指令。
- 电脑 TUI 用 `/welink` 查询、`/welink on` 接管、`/welink off` 恢复本地输入。接管期间只接受群聊的新模型输入。
- 接管期间支持七个群内命令，可查询帮助、目录和状态，按编号切换项目，中断任务或新建会话。命令由 OMP 直接处理。
- 接管时，主模型每完成一条普通回复就回群，包括主动汇报、对追问的回答和最终回答，不等全部任务结束。电脑此前发起的任务也适用。不转发思考、工具调用、工具结果或子代理原始输出。

## Capabilities

### New Capabilities

- `yellow-welink-chat`：Windows 11 x64 交互主会话与 yellowomp 群双向聊天。

### Modified Capabilities

无。redomp 后台转发和内网 `--welink` 行为不变。

## Impact

限 coding-agent。复用 WeLink 客户端和 WELINK_DB_KEY，开启接管才需要公司 welink-cli。群成员能向主会话发任务，回复可能包含本地工作内容，仅适用于受控个人群。
