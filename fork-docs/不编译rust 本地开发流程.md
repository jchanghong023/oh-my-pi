# Windows 本地开发：免编译 Rust

在 Windows 上，用 `bun run devNoRust` 复用已安装的 OMP 原生插件，直接启动当前仓库的源码。无需安装 Rust 工具链，也不用手动复制插件。

## 日常使用

在项目根目录打开 PowerShell。首次使用前，请准备好项目要求的 Bun 和同版本、同架构的 Windows 安装版 OMP。首次安装、缺少依赖，或拉取更新后发现依赖清单、锁文件有变化时，在启动前运行 `bun install --frozen-lockfile`。公司内网需要可用的内部包源或本地缓存。

使用 `main` 分支且没有未提交改动时，先更新再启动：

```powershell
git pull --ff-only
bun run devNoRust
```

如果只改了本地源码，退出开发进程后重新执行 `bun run devNoRust` 即可，无需再次拉取代码。

命令优先使用 `PI_INSTALL_DIR` 指定的安装目录，否则按 `PATH` 顺序查找，跳过 `node_modules` 中的启动器，最后检查 `%LOCALAPPDATA%\omp`。启动时，命令会调用找到的 `omp.exe`，让它把自带的原生插件释放到独立临时目录。即使同一版本发布过多次，也无需清理旧缓存。终端会显示安装版路径和内置插件的构建标识。内容相同就跳过复制，内容不同会替换项目中的插件，**不保留备份**。看到“使用原生插件”及版本、路径后，命令会自动执行 `bun run dev`，无需再启动一次。

## 哪些改动可以这样验证

| 改动 | 操作 |
|---|---|
| TypeScript 业务逻辑、终端界面、登录认证、模型接入、提示词、工具调用 | 直接运行 `bun run devNoRust`，在启动的 OMP 中实测 |
| 本地修改 KDL 模型规则 | 先运行 `bun run gen:compat` 更新 `rules.json`。如果拉取的代码已包含更新后的文件，直接启动即可 |
| 新增或升级 JavaScript 依赖 | 先同步项目依赖，再启动。`devNoRust` 只同步原生插件 |
| 修改本地 Rust 实现或原生接口 | 需要用对应源码重新编译插件。安装版插件不包含本地 Rust 改动 |

即使自己只改了 TypeScript，拉取的更新也可能改变原生接口。如果启动或调用工具时提示缺少原生函数，即使版本号相同，也要确认安装版插件来自与当前源码兼容的构建。

## 启动失败时

- **找不到插件或版本不匹配**：检查终端显示的安装版路径、版本和架构是否正确。
- **安装了多个 OMP 或找不到安装版**：在当前 PowerShell 中执行 `$env:PI_INSTALL_DIR = 'D:\OMP'`，将示例路径换成目标 `omp.exe` 所在目录，再运行 `bun run devNoRust`。
- **无法更新插件**：关闭正在使用项目插件的开发进程，再运行 `bun run devNoRust`。
