## ADDED Requirements

### Requirement: Linux seccomp tracking reports its actual capabilities

Linux shell filesystem change tracking MUST report seccomp tracking as unsupported when `process_vm_readv` cannot read syscall arguments, even if the kernel supports seccomp user notifications.

#### Scenario: Kernel exposes notifications without process memory reads

- **WHEN** seccomp user notifications are available but a process cannot read its own memory with `process_vm_readv`
- **THEN** seccomp filesystem tracking is reported as unavailable and does not silently claim to capture child process changes.

##### 缺陷记录

- 基线：`917c501a5006798502bd9dec1c36babe6cd7c076`。
- 症状：子进程写文件后，Linux 文件变更收集器报告为空，而能力探测仍返回支持。
- 根因：`seccomp::supported()` 检查了内核版本和 user-notify 动作，但没有检查读取 syscall 参数所需的 `process_vm_readv`。
- 本地修复：`crates/shell/src/sys/spawn/unix/seccomp.rs` 将 `/proc` 工作目录解析和自读 `process_vm_readv` 纳入能力探测。
- 验证：`bun run fmt` 与 `OMP_FORCE_RUST_TASKS=1 bun run check` 通过；相关 Rust 定向用例 7/7 通过。全量测试未完成，先前运行在执行环境断开时中止并记录了失败；本次按用户要求未重跑。
- 上游状态：未提交。
- 本轮复核：此环境的 `process_vm_readv` 自读返回 `ENOSYS`；安装的 seccomp user-notify listener 可以正常接收写入通知。
- v19.4.9 复核：上游的 Python 预启动池改动在 Unix 派生路径，不检查记录器的 `process_vm_readv` 能力；`seccomp.rs` 未变，保留探测。
- 移除条件：上游在能力探测中确认 `process_vm_readv` 可用，或提供不依赖该 syscall 的路径读取方案。
