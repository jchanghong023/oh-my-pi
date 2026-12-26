# personal-commands Specification

## Purpose

让终端用户在不丢失本地改动的前提下切换工作树，在内网环境中确认权限后排查中文输入问题，或临时调整当前会话的子代理并发上限。

## Requirements

### Requirement: 会话工作树切换

`/wt <分支>` MUST 切换当前会话的工作树，不移动或丢弃任一工作树的本地变更。

#### Scenario: 复用或新建普通 Git 工作树
- **WHEN** 用户指定已有工作树的分支，或使用 Git 后端新建工作树
- **THEN** 优先复用目标分支的现有树；需要新建时尊重 `worktree.base` 或 `OMP_WORKTREE_DIR` 的显式放置配置，未配置时在源工作树旁创建。分支不存在时从当前提交创建。
- **AND** 两端的暂存、未暂存和未跟踪内容留在各自工作树。

#### Scenario: 用 ovnfs 新建独立副本
- **WHEN** 源仓库中没有指定分支，且当前设置选用 ovnfs（包括自动模式检测到 ovnfs）
- **THEN** 从当前提交创建独立副本，由 ovnfs 分配目录。同名副本已存在时报错。原工作树的本地变更留在原处。

### Requirement: 中文输入法排查

`/jchime` MUST 让当前会话的 AI 排查公司内网 Linux 终端的中文输入法，不经环境和权限确认不得尝试恢复操作。

#### Scenario: 排查并确认恢复
- **WHEN** 用户调用 `/jchime` 且目标环境和操作权限得到确认
- **THEN** AI 可以尝试恢复，是否恢复中文输入由用户在原窗口确认。

#### Scenario: 环境或权限未确认
- **WHEN** 用户调用 `/jchime`，但目标环境或操作权限尚未确认
- **THEN** AI 不尝试恢复操作。

### Requirement: 临时调整当前会话的子代理并发上限

终端内置命令 `/maxconcurrency` MUST 支持查询、临时设置和恢复当前会话的子代理并发上限。命令 MUST NOT 写入持久配置、改变默认值 32、影响其他会话或中断运行中的任务。

#### Scenario: 查询和调整
- **WHEN** 用户执行 `/maxconcurrency`
- **THEN** 显示当前实际生效的上限，不改变它；原配置为 0 时显示不限并发。
- **WHEN** 用户执行 `/maxconcurrency 100`，再执行 `/maxconcurrency 16`
- **THEN** 当前会话的子代理上限依次变为 100 和 16，后续调度按新上限放行任务。

#### Scenario: 参数范围
- **WHEN** 用户提供单个 1～100 的十进制整数
- **THEN** 该值生效；除 `reset` 外的其他非空输入（如 `0`、`101`、`1.5`、`16 32`）提示用法并保持原值。

#### Scenario: 恢复原配置
- **WHEN** 原配置为 8，临时设为 64 后执行 `/maxconcurrency reset`
- **THEN** 上限恢复为 8；再次恢复仍为 8。

#### Scenario: 会话隔离
- **WHEN** 用户在一个会话临时设置上限后新建或切换会话
- **THEN** 临时设置失效，新会话或目标会话按自身配置运行。
