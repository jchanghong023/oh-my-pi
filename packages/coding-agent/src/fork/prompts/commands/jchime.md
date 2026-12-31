排查并恢复我当前内网 Linux 终端的中文输入法。先只读取实际环境并让我确认目标与操作权限；确认前 NEVER 修改配置、重启或停止任何输入法进程。确认后只做当前用户、当前 DISPLAY 会话内的正常恢复，最后请我在原窗口验证实际中文输入。{% if symptoms %}

我描述的症状（仅作线索，仍以实测为准）：
{{ symptoms | verbatim }}{% endif %}

## 第一步：只读采集实际环境

使用 Bash 工具，工作目录保持当前项目，显式执行下面的只读代码块，避免 csh/tcsh 语法差异。命令或文件缺失时如实记录，不安装软件、不联网、不修改任何配置。

```bash
bash <<'JCH_IME_ENV'
set -u
echo "JCH_IME_PLATFORM: $(uname -srm 2>/dev/null || echo unknown)"
printf 'JCH_IME_HOST: %s\n' "$(uname -n 2>/dev/null)"
echo "JCH_IME_DISTRO:"
sed -n 's/^PRETTY_NAME=//p; s/^NAME=//p; s/^VERSION_ID=//p' /etc/os-release 2>/dev/null | head -3
printf 'JCH_IME_SESSION: DISPLAY=%s WAYLAND_DISPLAY=%s XDG_SESSION_TYPE=%s XDG_CURRENT_DESKTOP=%s TERM=%s SHELL=%s\n' "${DISPLAY-}" "${WAYLAND_DISPLAY-}" "${XDG_SESSION_TYPE-}" "${XDG_CURRENT_DESKTOP-}" "${TERM-}" "${SHELL-}"
printf 'JCH_IME_USER: uid=%s user=%s tty=%s\n' "$(id -u 2>/dev/null || echo unknown)" "$(id -un 2>/dev/null || echo unknown)" "$(tty 2>/dev/null || echo unknown)"
printf 'JCH_IME_BUS_ENV: DBUS_SESSION_BUS_ADDRESS=%s IBUS_ADDRESS=%s\n' "${DBUS_SESSION_BUS_ADDRESS-}" "${IBUS_ADDRESS-}"
printf 'JCH_IME_PARENT: %s\n' "$(ps -o comm= -p "${PPID:-0}" 2>/dev/null || echo unknown)"
if command -v ibus >/dev/null 2>&1; then
  echo "JCH_IME_IBUS: $(command -v ibus)"
  ibus version 2>&1 | head -1
else
  echo "JCH_IME_IBUS: missing"
fi
if [ -d /usr/share/ibus/component ]; then
  echo "JCH_IME_COMPONENTS:"
  grep -l 'libpinyin' /usr/share/ibus/component/*.xml 2>/dev/null | head -10
fi
if command -v ps >/dev/null 2>&1; then
  echo "JCH_IME_DAEMONS:"
  ps -u "$(id -u 2>/dev/null || echo 0)" -o pid=,comm=,args= 2>/dev/null | grep '[i]bus-daemon' | head -20
fi
if command -v xprop >/dev/null 2>&1; then
  echo "JCH_IME_XIM: $(xprop -root XIM_SERVERS 2>/dev/null | head -1)"
fi
JCH_IME_ENV
```

## 第二步：报告并取得明确确认

在未做任何修改的前提下，向我报告实际结果：主机名（`JCH_IME_HOST`）、系统与发行版、用户与 UID、当前 DISPLAY 及会话类型、父进程（`JCH_IME_PARENT`，不一定是终端模拟器）、IBus 路径与版本、检测到的 IBus 中文组件，以及是否存在当前用户的 IBus daemon。MUST 把 CentOS 7、GNOME Terminal、IBus 1.5.17 和 `libpinyin` 当作待核实参考，而不是本次检测结论。

随后逐项请求我的明确确认：

1. 目标是我原窗口所在的终端会话，且主机名、UID 和 `DISPLAY` 与上面报告的具体值一致；
2. 允许在该会话执行一次普通 `ibus restart`，并切回中文引擎。同一 daemon 的其他窗口会短暂中断输入，未提交的预编辑文字可能丢失。

只有这些权限都得到我的明确确认后，才能进入第三步。目标不明、主机名、UID 或 DISPLAY 缺失或不匹配、权限未确认时，MUST 停留在只读诊断并说明原因，NEVER 尝试恢复或提权。诊断结果和拟执行范围必须先告诉我，不能把“先跑一下看看”当作已授权。正常重启无效时，结束进程、重建 daemon 或任何提权都需要针对具体动作重新确认，不能沿用本次授权。

## 第三步：授权后尝试正常恢复

仅在第二步明确确认后，MUST 用我确认的主机名、UID 和 DISPLAY 替换下方三个占位符，作为正确 shell 引用的字面参数传入。NEVER 在恢复调用中重新读取环境来填参数或覆盖 DISPLAY 来绕过核对。脚本先核对已确认的目标，再检查唯一 daemon、地址文件和中文引擎，最多请求一次 `ibus restart`。目标变化时，MUST 重新只读诊断并取得确认。

```bash
JCH_IME_CONFIRMED=1 bash -s -- '<已确认主机名>' '<已确认UID>' '<已确认DISPLAY>' <<'JCH_IME_BASH'
PYTHONIOENCODING=utf-8 python3 - "$@" <<'JCH_IME_PY'
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path


def fail(message):
    print("JCH_IME_STOP: " + message)
    sys.exit(1)


if os.environ.get("JCH_IME_CONFIRMED") != "1":
    fail("未取得用户对目标和操作权限的明确确认；未操作输入法。请先完成第二步确认。")


def display_key(value):
    match = re.fullmatch(r"([^:\s]*:\d+)(?:\.\d+)?", value or "")
    return match.group(1) if match else None


if sys.platform != "linux":
    fail("当前不是 Linux；未操作输入法。Windows 本机输入法或客户端故障不在此恢复范围内。")
display = os.environ.get("DISPLAY", "")
if not display_key(display):
    fail("缺少有效 X11 DISPLAY；请从发生故障的图形终端启动 OMP，不猜测其他会话。")
host = os.uname().nodename
uid = os.getuid()
if not host or sys.argv[1:] != [host, str(uid), display]:
    fail("当前主机名、UID 或 DISPLAY 与已确认目标不符；未操作输入法。请重新执行只读诊断并确认。")
ibus = shutil.which("ibus")
if not ibus:
    fail("未找到 ibus 命令；未安装或切换输入法框架。")


def daemon_environment(pid):
    proc = Path("/proc") / str(pid)
    if proc.stat().st_uid != uid or proc.joinpath("comm").read_text().strip() != "ibus-daemon":
        raise ValueError("目标不是当前用户的 ibus-daemon")
    values = dict(item.split("=", 1) for item in proc.joinpath("environ").read_bytes().decode("utf-8", "surrogateescape").split("\0") if "=" in item)
    if display_key(values.get("DISPLAY")) != display_key(display):
        raise ValueError("目标属于不同 DISPLAY")
    return values


candidates = []
for proc in Path("/proc").iterdir():
    if proc.name.isdigit():
        try:
            candidates.append((int(proc.name), daemon_environment(int(proc.name))))
        except (OSError, ValueError):
            pass
if len(candidates) != 1:
    fail("当前用户、当前 DISPLAY 的 IBus 进程数为 %d；未重启。无进程或存在歧义时保留其他会话。" % len(candidates))
pid, daemon_env = candidates[0]
env = os.environ.copy()
for key in ("HOME", "XDG_CONFIG_HOME", "DBUS_SESSION_BUS_ADDRESS", "XAUTHORITY", "IBUS_ADDRESS_FILE"):
    env.pop(key, None)
    if daemon_env.get(key):
        env[key] = daemon_env[key]
env["DISPLAY"] = daemon_env["DISPLAY"]
env.pop("IBUS_ADDRESS", None)
if env.get("IBUS_ADDRESS_FILE"):
    bus_file = Path(env["IBUS_ADDRESS_FILE"])
else:
    machine_id = None
    for name in ("/var/lib/dbus/machine-id", "/etc/machine-id"):
        try:
            machine_id = Path(name).read_text().strip()
            break
        except OSError:
            pass
    if not machine_id or not env.get("HOME"):
        fail("无法确定实时 IBus 地址文件；未操作。")
    display_host, number = display_key(display).rsplit(":", 1)
    config = env.get("XDG_CONFIG_HOME") or str(Path(env["HOME"]) / ".config")
    bus_file = Path(config) / "ibus" / "bus" / (machine_id + "-" + (display_host or "unix") + "-" + number)


def current_bus(expected_pid=None):
    if bus_file.stat().st_uid != uid:
        raise ValueError("地址文件不属于当前用户")
    values = dict(line.split("=", 1) for line in bus_file.read_text().splitlines() if line.startswith(("IBUS_ADDRESS=", "IBUS_DAEMON_PID=")))
    current_pid = int(values.get("IBUS_DAEMON_PID", "0"))
    if expected_pid is not None and current_pid != expected_pid:
        raise ValueError("地址文件与当前显示会话进程不匹配")
    daemon_environment(current_pid)
    address = values.get("IBUS_ADDRESS", "")
    if not address.startswith("unix:"):
        raise ValueError("不是本机 Unix IBus 地址")
    result = env.copy()
    result["IBUS_ADDRESS"] = address
    return result


def run(args, child_env, timeout=8):
    return subprocess.run([ibus] + args, env=child_env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=timeout)


try:
    child_env = current_bus(pid)
    engines = run(["list-engine", "--name-only"], child_env)
    if engines.returncode or "libpinyin" not in engines.stdout.splitlines():
        fail("当前 IBus 无法连接或没有 libpinyin；未重启，不安装软件。")
    print("JCH_IME_TARGET: host=%s uid=%d pid=%d DISPLAY=%s engine=libpinyin" % (host, uid, pid, display), flush=True)
    restarted = run(["restart"], child_env)
    if restarted.returncode:
        fail("ibus restart 失败；保留现场，不强制结束进程。")
    deadline = time.monotonic() + 15
    while True:
        try:
            child_env = current_bus()
            ready = run(["list-engine", "--name-only"], child_env, timeout=2)
            if ready.returncode == 0 and "libpinyin" in ready.stdout.splitlines():
                break
        except (OSError, ValueError, subprocess.TimeoutExpired):
            pass
        if time.monotonic() >= deadline:
            fail("已请求重启，但等待 IBus/libpinyin 就绪超时；恢复未确认。")
        time.sleep(0.3)
    selected = run(["engine", "libpinyin"], child_env)
    actual = run(["engine"], child_env)
    if selected.returncode or actual.returncode or actual.stdout.strip() != "libpinyin":
        fail("已请求重启，但切回 libpinyin 或引擎核验失败；恢复未确认。")
    print("JCH_IME_SERVICE_OK: IBus 已重新连接，当前引擎 libpinyin；实际中文输入待用户确认。")
except (OSError, ValueError, subprocess.TimeoutExpired) as error:
    fail("恢复未完成，错误类型 %s；未强制结束进程、未修改配置。" % type(error).__name__)
JCH_IME_PY
JCH_IME_BASH
```

## 第四步：由我在原窗口确认

- 看到 `JCH_IME_SERVICE_OK` 时，MUST 请我在原 OMP 输入框按 `Ctrl+Space` 后输入 `中文测试`；必要时切出再切回终端焦点。服务端引擎正常不等于中文候选框或文字上屏已验证。未取得我在原窗口的反馈前，只能说明“服务已恢复，中文输入待确认”。
- 看到 `JCH_IME_STOP` 或非零退出时，保留实际失败步骤，不要原样反复重跑。先只读补充证据（例如 `ibus engine`、`ibus list-engine --name-only`，有 `xprop` 时查看 `XIM_SERVERS`），再报告下一步需要的具体权限。
- 普通重启无效时，未经我针对具体动作的再次确认，NEVER 结束进程、重建 daemon、提权、批量终止进程或修改配置。Windows 客户端或终端输入上下文的问题不一定能由 Linux 服务端修复，需要区分后如实说明。

## 边界

MUST 只操作当前用户、当前 DISPLAY 的 IBus，并保留其他用户、其他 DISPLAY 和其他窗口。NEVER 使用 `sudo`、批量结束进程、安装软件、联网、修改 shell 启动文件或输入法配置，也不要把环境快照的地址或 PID 写入当前会话。NEVER 把重启成功、模拟验证或服务端就绪当作实际中文输入已恢复。
