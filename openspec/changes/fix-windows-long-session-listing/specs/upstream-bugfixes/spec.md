## ADDED Requirements

### Requirement: Windows 跨项目会话列表包含长路径项目

在 Windows 上，跨项目会话列表 MUST 包含可读的长路径项目会话目录中的已保存会话，并继续返回普通绝对文件路径。

#### Scenario: 两个项目的会话目录分别为 259 和 260 个字符

- **WHEN** 两个项目各保存两条会话，普通绝对会话目录路径分别为 259 和 260 个字符，宿主在同一进程调用一次 `SessionManager.listAll()`
- **THEN** 列表返回两项目的全部四条会话，且四条会话的文件路径均为普通绝对路径，不带 Windows 扩展路径前缀。

##### 缺陷记录

- 基线：OMP SDK 19.4.4（现场基线 `63ae988b0b45`）；本地 `upstream` 基线 `52b733a8e7` 仍使用相同的扫描调用。
- 症状：Windows 上，长路径项目已保存的会话不出现在跨项目最近列表，但日志仍在磁盘上；同进程中的短路径项目会话正常列出。
- 根因：Bun 1.4.4 用 260 个字符的普通 Win32 路径作为 `Bun.Glob.scan()` 的工作目录时报告 `ENOENT`；会话扫描将其视为该项目目录不可用并跳过。259 个字符时不触发。
- 本地修复：`session-listing.ts` 的 `scanBucketFiles()` 仅将扫描工作目录转换为 Windows 扩展路径，对外仍用原目录拼接文件路径；不改变分组、排序、权限处理或恢复流程。
- 验证：Windows x64 上定向运行 `session-bucket-isolation.test.ts`、`session-symlinked-transcripts.test.ts` 和 `picker-title-index.test.ts`，19 通过、2 跳过、0 失败。边界回归用 `SessionManager` 写入四个真实会话，再验证一次 `listAll()` 返回四条记录及其普通绝对路径。
- 上游状态：本地修复未提交上游。
- 移除条件：上游或其受支持的 Bun 版本能完整扫描长路径项目且仍返回普通绝对路径，移除本地补丁后 Windows 边界回归仍通过。
