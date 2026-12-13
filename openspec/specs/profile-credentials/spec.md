# profile-credentials Specification

## Purpose

同一台机器上的多个 OMP profile 可以共用模型提供商登录，无需重复维护账号。各工作环境仍能独立选用模型和轮换账号。

## Requirements

### Requirement: 默认共享模型登录
同一配置根下的所有 profile 在使用本地认证时 MUST 直接共用 default 数据库中由 OMP 保存的所有模型提供商的 API Key 和 OAuth 凭据，包括同一提供商的多个账号。非默认 profile 的旧模型登录 MUST 原地保留，不自动合并，也不再作为认证来源。

#### Scenario: 从非默认环境首次登录
- **WHEN** default 未运行，未配置 Auth Broker 或模型密钥环境变量，用户在 work 用 `/login` 保存 OpenCode Go 的 A、B 两个账号和另一提供商的 OAuth 登录
- **THEN** home 和 default 打开后都能直接使用这些登录，无需逐个配置

#### Scenario: 升级后不启用旧登录
- **WHEN** 升级前 work 独有 A，default 只有 B
- **THEN** work 仅能从已保存登录中使用 B，移除 B 后也不回退到 A
- **AND** 只有重新登录 A 后，各 profile 才能使用这份新登录

### Requirement: 独立轮换和工作状态
各 profile MUST 按现有策略独立轮换共享账号，保持配置、主模型、备用链、会话、用量缓存、本地限额记录及会话选中账号相互独立。共享范围 MUST NOT 扩展到其他私人密钥或 MCP 独立授权。

#### Scenario: 一个环境切换账号
- **WHEN** work 和 home 各有不同的主模型、备用链和会话，work 使用 A 遇到可轮换的额度限制，B 可用
- **THEN** work 能尝试 B，home 不继承 work 的用量缓存、限额记录或选中账号，两个环境的模型设置和会话不变
- **AND** home 再用 A 时仍受提供商对 A 的实际额度限制

### Requirement: 在任意环境管理同一份登录
任一 profile 提交的登录新增、更新或移除 MUST 在其他已运行 profile 下次查询登录或为新请求选择凭据时生效，无需重启。

#### Scenario: 已打开的环境使用更新后的凭据
- **WHEN** home 已打开，work 新增账号或更新已有账号的 OAuth 凭据
- **THEN** home 下次选择凭据时能使用新账号或更新后的凭据，不再使用旧值

#### Scenario: 跨环境登出
- **WHEN** 用户在 home 用 `/logout` 移除 A
- **THEN** work、default 和 home 后续均不能再选用这份 A 登录，B 不受影响
