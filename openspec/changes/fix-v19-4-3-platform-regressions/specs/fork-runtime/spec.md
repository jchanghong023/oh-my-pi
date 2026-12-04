## MODIFIED Requirements

### Requirement: Linux 公司内网 Agent Bash 默认 locale

仅当在 Linux 上启用公司内网模式且 Agent Bash 命令未显式指定 locale 时，OMP MUST 将该命令的 `LANG` 和 `LC_ALL` 默认设为 `en_US.UTF-8`。显式指定 locale 时 MUST 沿用既有优先级。手输 `!` 命令及非 Linux 平台 MUST 保持既有 locale 行为。

#### Scenario: 内网 Agent Bash 调用 csh
- **WHEN** Linux 上以 `OMP_OFFLINE=1` 启动的 Agent Bash 调用 csh 脚本，且该命令未显式指定 locale
- **THEN** 脚本进程继承 `LANG=en_US.UTF-8` 和 `LC_ALL=en_US.UTF-8`，即使启动环境原有不同的 locale。

#### Scenario: 命令显式指定 locale
- **WHEN** Linux 公司内网模式下的 Agent Bash 命令显式指定 `LANG` 或任一 `LC_*` 变量
- **THEN** 命令指定的值照常生效，OMP 不注入 locale 默认值。

#### Scenario: 手输命令继承终端 locale
- **WHEN** Linux 公司内网模式下用户手输未显式指定 locale 的 `!` 命令
- **THEN** 命令照常继承终端的 locale，OMP 不注入 `en_US.UTF-8` 默认值。

#### Scenario: Linux 普通模式与单次模型离线
- **WHEN** Linux 上未启用公司内网模式，包括仅指定 `--offline`，且 Agent Bash 命令未显式指定 locale
- **THEN** 优先使用 `C.UTF-8`。探测到不可用时，优先使用已安装的 UTF-8 字符类别，其余类别保持 `C`；没有可用的 UTF-8 locale 时使用 `C`。无法列举主机 locale 时保留 `C.UTF-8` 默认值。

#### Scenario: 非 Linux 平台
- **WHEN** 在 macOS 或 Windows 上启用公司内网模式，且 Agent Bash 命令未显式指定 locale
- **THEN** 仍使用各平台原有的 locale 默认值。
