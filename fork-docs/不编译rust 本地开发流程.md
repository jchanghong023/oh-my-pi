# 不编译rust 本地开发流程

## 0. 执行约束

- 执行者为 AI 编程代理。环境为公司 Windows、PowerShell、Bun、当前仓库源码、可信的同版本同架构 OMP 安装版。目标是修改和验证 TypeScript，复用安装版的 Windows 原生插件。
- 每次调用 shell 都指定仓库根目录为工作目录。每个代码块在同一次 PowerShell 调用中完整执行。上一步失败时按第 4 节处理，不要继续运行依赖失败步骤的命令。
- 不安装 Rust、MSVC、Bazel。不执行 `cargo`、`bun run build:native`、`bun run check:rs`、`bun run test:rs`、完整二进制构建或发布。跳过可能触发 Rust 的 `bun run check` 和 `bun run test`。不要设置 `OMP_FORCE_RUST_TASKS`。
- 不修改加载器、依赖清单、锁文件或全局环境变量来绕过检查。不从外网下载插件。不要把 Linux 的二进制文件复制到 Windows。
- 安装版 `omp` 只用于取得插件。开发和测试必须运行当前仓库源码。无需启动 WSL。

## 1. 检查工作目录和依赖

```powershell
$ErrorActionPreference = 'Stop'
if (!(Test-Path -LiteralPath './packages/natives/native/loader-state.js')) { throw '工作目录必须是 oh-my-pi 仓库根目录' }
git status --short --branch
if ($LASTEXITCODE -ne 0) { throw '无法读取仓库状态' }
bun --version
if ($LASTEXITCODE -ne 0) { throw 'Bun 不可用' }
(Get-Content -Raw -Encoding UTF8 ./package.json | ConvertFrom-Json).packageManager
```

确认 Bun 满足上面输出的版本要求。保留已有工作区改动。已安装依赖且锁文件未变化时跳过安装。首次安装、缺依赖或锁文件变化时执行：

```powershell
bun install --frozen-lockfile
if ($LASTEXITCODE -ne 0) { throw '依赖安装失败，保留原始错误' }
```

## 2. 准备并验证本地插件

每次开始开发先执行 **2.1**。通过则直接到第 3 节。仅在目标文件缺失时执行 **2.2**。

### 2.1 验证源码实际加载的文件

```powershell
bun -e "const m=require('./packages/natives/native/loader-state.js'); const c=m.initLoaderContext(); const dest=require('node:path').join(c.nativeDir,c.addonFilename); console.log(dest); if (!require('node:fs').existsSync(dest)) process.exit(2); m.loadNative(); const s=m.nativeAddonStatus(); console.log(s); if (!s || s.path!==dest || s.stale!==false || s.version!==c.packageVersion) process.exit(1)"
if ($LASTEXITCODE -eq 2) { throw '目标文件缺失，执行 2.2' }
if ($LASTEXITCODE -ne 0) { throw '插件加载或校验失败，执行第 4 节' }
```

通过条件全部满足才可继续：

- 退出码为 0。输出的 `path` 指向当前仓库 `packages/natives/native/` 下的目标文件。Windows x64 对应 `pi_natives.win32-x64.node`，ARM64 对应 `pi_natives.win32-arm64.node`。
- `version` 等于 `packageVersion`，且 `stale` 为 `false`。源码模式允许加载旧插件，单凭能启动不能判定版本匹配。

### 2.2 从安装版复制一次

先确认 `Get-Command omp` 指向可信安装版。下面的命令读取仓库加载器给出的版本、架构、缓存目录和文件名。默认缓存通常在 `$HOME\.omp\natives\<版本>\`，也可能由配置指定。不要写死版本号。

```powershell
$ErrorActionPreference = 'Stop'
$raw = bun -p "JSON.stringify(require('./packages/natives/native/loader-state.js').initLoaderContext())"
if ($LASTEXITCODE -ne 0) { throw '无法读取加载器配置' }
$c = $raw | ConvertFrom-Json
if (!$c.isWorkspaceLoad -or $c.platformTag -notin @('win32-x64','win32-arm64')) { throw '需要 Windows 源码工作区' }
$dest = Join-Path $c.nativeDir $c.addonFilename
if (Test-Path -LiteralPath $dest) { throw '目标已存在，不覆盖，返回 2.1' }
Get-Command omp | Select-Object CommandType, Source
$installed = omp --version
if ($LASTEXITCODE -ne 0) { throw '无法读取安装版版本' }
$installed
$c.packageVersion
if (($installed -join ' ') -notmatch ('(?<![0-9.])' + [regex]::Escape($c.packageVersion) + '(?![0-9.\-])')) { throw '安装版与源码版本不匹配' }

function Find-OmpCachedAddon {
    if (Test-Path -LiteralPath $c.versionedDir) {
        Get-ChildItem -LiteralPath $c.versionedDir -Recurse -File -Filter $c.addonFilename
    }
}
$c.versionedDir
$files = @(Find-OmpCachedAddon)
if ($files.Count -eq 0) {
    omp --smoke-test
    $smokeExit = $LASTEXITCODE
    Write-Output "安装版 smoke-test 退出码 $smokeExit"
    $files = @(Find-OmpCachedAddon)
}
$files | Select-Object FullName, LastWriteTime
if ($files.Count -ne 1) { throw '没有唯一匹配的插件，执行第 4 节' }
[System.IO.File]::Copy($files[0].FullName, $dest, $false)
Get-FileHash -LiteralPath $dest -Algorithm SHA256
```

复制后必须重新执行 **2.1**。安装版的 `--version` 不加载插件。`--smoke-test` 可触发解压，也会检查其他组件。若冒烟测试失败但已释放唯一匹配文件，保留失败记录并用 2.1 独立判断插件。仅设置 `PI_NATIVES_DIR` 不能让源码模式自动搜索 `embedded-*` 子目录。复制后的 `.node` 已被 Git 忽略，禁止强制提交。

## 3. 按任务选择命令

只运行任务需要的命令。每条命令单独检查退出码。不要把交互式进程放在测试命令之前等待它自动退出。

| 任务 | 仓库根目录命令 |
| --- | --- |
| 启动当前源码，交互调试 | `bun run dev` |
| 用户要求调试绿色 WeLink | `$env:OMP_OFFLINE='1'; bun run dev --welink` |
| 用户要求调试黄色 WeLink 聊天 | `bun run dev --yellow-welink` |
| TS 类型检查、lint 等 | `bun run check:ts` |
| 全量本地 TS 测试，仅在明确要求时 | `bun run test:ts` |

绿色 WeLink 必须设置 `OMP_OFFLINE=1`，只对当前 PowerShell 生效；未设置时启动会报错。

默认优先运行改动对应的测试。以下为 WeLink 示例，按涉及功能选取。运行测试无需另开 `omp` 或 `bun run dev`。不要为验证代码主动向真实联系人发送消息。

```powershell
bun test packages/coding-agent/test/welink.test.ts packages/coding-agent/test/interactive-welink.test.ts
```

```powershell
bun test packages/coding-agent/test/yellow-welink.test.ts
```

```powershell
bun test packages/coding-agent/test/yellow-welink-chat.test.ts
```

修改 TS 后重新启动开发进程或重跑测试即可。拉取更新后重新执行 2.1。若 Rust 实现、原生接口或 Fork 构建来源有变化，即使版本号相同也需核对插件是否来自对应构建。预编译插件无法验证本地 Rust 源码改动。

## 4. 失败处理与结束条件

| 现象 | 下一步 |
| --- | --- |
| 缓存匹配 0 个 | 核对安装版路径、版本、Bun 架构、当前用户、配置目录和冒烟测试错误。若仍缺失，报告所需文件名、版本和目标路径。 |
| 缓存匹配多个 | 列出完整路径和 SHA256。只有内容完全相同或能确认安装版对应文件时才复制其中一个。不要按时间猜测。 |
| 已有插件过旧、缺少导出或加载失败 | 记录路径、版本和完整错误。确认匹配的 Fork 插件来源后，关闭自己启动的占用进程，保留原文件备份再替换，重跑 2.1。不要覆盖来源未知的本地构建。 |
| 命令尝试调用 Rust 工具链 | 停止该命令，记录触发入口，改用第 3 节对应的 TS 命令。不要切换到原生构建。 |
| 测试失败 | 区分插件加载、依赖、平台环境和业务断言。保留失败信息，继续可独立完成的检查。不要修改测试来掩盖失败。 |

结束前执行 `git status --short`。报告实际加载路径、插件版本、执行过的命令及结果、未验证项。明确说明本次未编译 Rust、未运行 Rust 测试。未执行的检查不得标记为通过。
