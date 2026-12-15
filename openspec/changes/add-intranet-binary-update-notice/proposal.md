# 内网 OMP 更新提醒

## Why
共享程序被替换后，旧会话仍可能继续运行。用户需要知道何时重启、何时暂勿退出。

## What Changes
Linux 内网编译版交互界面每 5 分钟异步检查一次，按当轮结果提醒，不打断任务。

## Capabilities
### Modified Capabilities
- `fork-runtime` 增加本地程序替换提醒。

## Impact
仅改交互端 TypeScript，沿用现有部署方式，不改 Rust 或后台服务。
