## ADDED Requirements

### Requirement: GitHub 提及查询不占用工作区子目录

OMP 在 Git 工作区的子目录中加载 GitHub `@` 提及时，MUST 以当前 Git 工作区根目录运行用于提及的 `gh` 查询，不得将该子目录用作后台查询的进程工作目录。

#### Scenario: 后台提及查询期间删除子目录
- **WHEN** Windows 上从 Git 工作区子目录打开 OMP，后台加载 GitHub PR 或 Issue 提及
- **THEN** 查询仍使用该 Git 工作区的仓库配置，后台 `gh` 查询不会因将子目录作为工作目录而阻止其删除。

##### 缺陷记录

- 基线：`95ebe3e61da61c2d6e1bfaee8e95f604db5312f0`（v19.4.3）。
- 症状：从 Git 工作区的子目录打开 OMP 后，GitHub 提及预加载期间，Windows 删除或移动该子目录可能因 `EBUSY` 失败。
- 根因：提及预加载确认当前目录属于 Git 工作区后，仍在子目录内启动后台 `gh repo view`，导致 Windows 在进程运行期间锁住该目录。
- 本地修复：GitHub 提及的仓库解析、索引刷新和实时查询使用当前 Git 工作区的根目录；显式调用的 GitHub 工具不变。
- 验证：Windows 清理诊断捕获到工作目录为目标子目录的 `gh` 进程，以及删除空目录时的 `EBUSY`。修复后，`unified-mentions.test.ts` 53 通过，覆盖子目录预加载和索引结果；`extension-session-modes.test.ts` 18 通过，包含原先清理失败的两例。
- 上游状态：本地修复未提交上游。
- 本轮复核：v19.4.4（`a9fcb2a51bc7`）的 `GithubMentionPart` 仍以当前子目录运行提及查询；保留 `f93c82eedf` 随合并引入的工作区根目录解析。仅源码对照，未重新运行验证。
- 移除条件：上游改用当前 Git 工作区根目录运行提及的后台查询，或以等效方式避免这些进程锁住工作区子目录。
