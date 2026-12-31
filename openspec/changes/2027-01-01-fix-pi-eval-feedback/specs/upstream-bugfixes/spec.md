# Spec Delta

## 记录

##### 编译版 omp 中 `%bun add` 因 `BUN_BE_BUN` 重入失败

- 基线：`597ea52a1240b831319b25a8e87f71d6d26d4467`（本地 `upstream/main`）。
- 症状：在编译版 `omp.exe`（Windows 独立版）的 eval JS 单元执行 `%bun add is-number`，稳定报 `error: BUN_BE_BUN is set, but this executable doesn't include the Bun command line. Run bun instead.`（exit 70），不安装任何包；同一台机器 PATH 上的真实 `bun.exe` 在 `BUN_BE_BUN=1` 下工作正常。
- 根因：`packages/coding-agent/src/eval/js/package-installer.ts` 安装依赖时始终用 `resolveExecutablePath()`（编译版为 `omp.exe`）加 `BUN_BE_BUN=1` 重入 Bun 包管理 CLI；当前编译版可执行文件不含 Bun 命令行，重入必然失败。该调用为上游代码，Fork 仅改动同函数周边的锁与缓存逻辑。
- 本地修复：`packages/coding-agent/src/eval/js/package-installer.ts` 的 `resolveBunAddInvocation` MUST 优先使用 PATH 上找到的真实 `bun` 执行 `add`，不设置 `BUN_BE_BUN`；仅当 PATH 上没有 `bun` 时保留 `resolveExecutablePath()` 加 `BUN_BE_BUN=1` 回退。安装因可执行文件不含 Bun 命令行失败时，错误信息 MUST 提示在 PATH 安装 bun 后重试。
- 验证：单元测试覆盖 PATH 有真实 bun、PATH 无 bun 回退和缺少 Bun 命令行的失败提示；真实编译版复测需重新构建安装版后执行 `%bun add`。
- 上游状态：未提交。
- 本轮复核：首次记录。
- 移除条件：上游改为不依赖 `BUN_BE_BUN` 重入编译版可执行文件（例如优先使用 PATH 上的 bun）后移除。
