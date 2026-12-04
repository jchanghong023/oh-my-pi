## ADDED Requirements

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
- 移除条件：上游使用同一结果决定取消诊断与退出码，且晚到的取消不覆写已确定的结果。
