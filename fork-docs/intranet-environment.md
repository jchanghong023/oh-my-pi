# 内网开发环境要点

> 由内网机器实测快照精简、脱敏而来，仅保留 OMP Fork 开发与验收需要的信息。已移除主机名、用户名、编号，产品内置内网服务地址除外；容量与性能为采集时快照。

## 机器与系统

| 项目 | 值 |
| --- | --- |
| 机型 | 华为 2288H V5 物理机，Purley 平台 |
| CPU | 2 × Xeon Gold 6278C，52 核 52 线程（未开超线程），AVX-512 可用 |
| 内存 / Swap | 503 GB / 249 GB |
| GPU | 无独立计算 GPU（仅管理 VGA），无 `nvidia-smi`、无 ROCm |
| OS | CentOS Linux 7.9，内核 3.10，glibc 2.17 |
| 默认 Shell | `/bin/csh` 链接到 `/bin/tcsh`，用户环境由 `~/.cshrc` 初始化 |
| 权限 | LDAP 集中认证，无可用 sudo |
| 网络 | 内网 DNS 和 HTTP(S)，无公网访问 |
| 显示 | 无本地桌面，X11 转发到 Windows 侧 X Server，固定 1706×865，软件渲染 |

- glibc 2.17：Linux 产物须保持该基线（与 `fork-docs/OMP新手使用指南.md` 的安装包约定一致）。
- 无 GPU：浏览器/WebKit 相关路径只能走软件渲染，不能假设 GL/Vulkan 可用。
- 中文字体仅有文泉驿系列（无 Noto CJK / 思源 / 宋体），TUI 与 GUI 的中文宽度和字体回退按此验证。
- 输入法为 IBus + libpinyin，`DBUS_SESSION_BUS_ADDRESS` 为空属正常，IBus 通过 `~/.config/ibus/bus/` 自发现地址；不要把该变量缺失当作输入法故障。
- 服务器极少重启，但 `/dev/shm` 仍按易失存储对待。

### 网络与分发

- 内网 DNS 只解析内部地址。软件依赖从现有模块、NFS 软件目录或离线包获取。
- 二进制由人工从外网传入内网，在目标机上直接运行；内网不执行在线安装或自更新。
- 内网有内部局域网和浏览器，浏览器只能访问内网 HTTP(S) 服务。
- Fork 不提供主程序自动更新；普通模式可手动执行 `omp update`，内网模式停用主程序更新与更新检查。插件安装、更新及更新检查沿用上游行为。`OMP_OFFLINE=1` 停用 OMP 的 Web Search，Browser 工具与普通模式一样按配置用于内网服务，不影响机器浏览器访问内网系统。

## 存储约束（硬性）

**项目只允许使用 NFS 和 `/dev/shm`；`/local` 禁止使用，`/tmp` 不作为项目存储或回退路径。**

| 路径 | 类型 | 容量 | 用途 |
| --- | --- | --- | --- |
| NFS `/home` | 网络 | 个人配额很小 | 仅放少量配置 |
| NFS `/tmpdata/...` | 网络 | 26 TB | 项目持久数据、工作副本、备份 |
| NFS `/software/*` | 网络 | 各 24 TB | 公共工具链（只读） |
| `/dev/shm` | tmpfs（内存） | 252 GB | 临时文件、可重建缓存、运行期 DB |
| `/local` | 本地 xfs | 5.7 TB | **禁用**，即使系统可写 |
| `/tmp` | 本地 xfs | 500 GB | 系统临时目录，非项目存储 |

- 持久数据、原始副本、一致性备份一律放有写权限的 NFS 目录。
- `/home` 和 `/tmpdata` 由 LDAP/autofs 按需挂载。节点由多人共用，私人文件和凭据放在访问权限受限的目录。
- NFS 挂载使用 `local_lock=none`。跨节点互斥要验证实际 NFS 挂载和锁服务的行为。
- EDA 和仿真的大体积可重建中间文件优先放 `/dev/shm`。它是易失存储，页面可能换出到 Swap。需要保留或跨节点访问的产物写入 `/tmpdata`。
- 运行中的 SQLite 迁往 shm 前须停止写入并用 Online Backup API 生成一致快照；不能直接 `rsync` 热文件。

### 性能参考

| 指标 | `/dev/shm` | NFS |
| --- | --- | --- |
| 写 / 读 | 3194 / 5865 MB/s | 375 / 923 MB/s |
| fsync 平均延迟 | 0.002 ms | 1.459 ms |
| SQLite 插 10k 行 | 0.0137 s | 0.0415 s |
| SQLite count | 0.0003 s | 0.0108 s |

基准未记录数据量与 SQLite 同步设置，只能用于同环境相对比较，不能外推为端到端应用提速。

## OMP 运行配置

多用户机器，home 配额小，必须把持久数据移出 home：

- `OMP_OFFLINE=1`：红区离线模式，关闭 Web Search 与全部更新入口（Fork 不提供自动更新；普通模式可手动 `omp update`）；浏览器工具与普通模式一样按配置使用。
- `OMP_CONFIG_ROOT`：指向个人 NFS 目录，存放配置、凭据、会话。
- 性能数据使用 `/dev/shm/omp-<UID>`（模型目录缓存、统计、日志）。

用户的 `~/.cshrc` 由 tcsh 读取。OMP 的内嵌 Bash 按下文初始化 Modules。从已初始化的 tcsh 启动 OMP 时，工具通常能继承模块导出的 `PATH` 等变量。

## 工具链

EDA 和编译工具通过 Environment Modules 加载，软件安装在共享 NFS，如 `/software/public` 和 `/software/cadence`。先用 `mav`（`module avail`）查可用版本，再用 `ma <模块>`（`module load <模块>`）加载。脚本使用已初始化的 `module` 命令，非交互环境先确认初始化入口。

每个 OMP Bash 工具会话在 `OMP_OFFLINE` 下且初始化脚本可读时，会自动加载一次 Modules：

```bash
source /software/hicad/modules/1.0/lnx/3.2.6/init/bash
```

用户无需手动 `source`。同一会话会跨调用保留 `module` 函数和已加载模块的环境，后续直接用 `module avail`、`module load` 和 `module list`。初始化失败时按现有 shell 环境继续；新建会话或重启 OMP 后会重新尝试。显式启动 `bash -c` 时，子 shell 可继承已导出的变量。子 shell 若要调用 `module`，默认需要在其中单独初始化。

用户的 `~/.cshrc` 可预载 VCS、Verdi、GCC 和 `python/3.13.1`。Sailor/DDF 需加载对应模块后才能定位 `ddf`。旧项目使用 Anaconda Python 3.6，选解释器时以项目要求为准。

| 工具 | 版本 | 路径 / 说明 |
| --- | --- | --- |
| Python（Anaconda 快照） | 3.12.4 | `/software/public/anaconda/2024.06_1/bin/python3.12` |
| Python 3.11.4 | 3.11.4，185 个包 | `/software/public/python/3.11.4/bin/python3.11`，科学计算/EDA 包最全 |
| Python 3.6 系列 | 3.6.1–3.6.10 | Anaconda 4.4.0_3 / 5.0.1 / 5.2.0_3 与源码编译版；3.6.4 缺 shared lib 不可用 |
| pytest | 7.4.4（py3.12）/ 8.4.1（py3.11）/ 3.x（py3.6） | 按解释器选版本；pytest ≥7.1 不支持 3.6 |
| Ruff | 0.15.12 | `/software/hisilicon/chipfactory/1.0.0/bin/ruff`，独立 Rust 二进制 |
| Pyright | 1.1.411 | `/software/hisilicon/chipfactory/1.0.0/bin/pyright`，依赖同目录 python3.12 |
| 系统 Python | 2.7.5 | `/usr/bin/python`，不在 PATH 优先级 |

Python 3.6 项目的质量门禁边界：

- Ruff 最低目标版本为 `py37`，不能保证 3.6 兼容；`UP010` 等按目标版本的自动修复须人工审查，兼容性以真实 3.6 解释器验证为准。
- 3.6 环境无 mypy / flake8 / black；Ruff 不能替代 mypy 的类型检查，也不等同全部 flake8 插件。
- 建虚拟环境用 `conda create -n <name> python=3.6` 或 `python3.6 -m venv <dir>`。

## 对本项目开发的影响

1. 给红区用户的终端命令使用 csh/tcsh 语法。提交给 OMP Bash 工具的命令使用 Bash 语法。
2. 验收以 CentOS 7 真机/同版本 WSL2 为准；任何依赖新 glibc、GPU、Wayland 的方案不可行。
3. 构建与测试的临时目录优先指向 NFS 或 `/dev/shm`，不要写入 home、`/local`、`/tmp`。
4. 离线环境无公网依赖：安装、模型拉取、遥测、更新都必须能在 `OMP_OFFLINE=1` 下失败可控。
5. 无 sudo：不得设计需要安装系统包、改系统配置或写 `/etc` 的步骤。
6. 远程 X11 + 软件渲染：GUI 验收要考虑延迟、无 GPU 加速与固定分辨率。
