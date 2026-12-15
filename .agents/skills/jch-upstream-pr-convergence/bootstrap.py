#!/usr/bin/env python3
"""JCH unified Python bootstrap.

The shared Python 3.6-compatible startup layer: check the interpreter and, if
necessary, discover the lowest qualifying existing Python >=3.11 and switch
to it. Business scripts (installer, skills/*/scripts, etc.) require only >=3.11
and carry no responsibility for compatibility with older versions.

Usage:
    python bootstrap.py [--verbose] <target-script> [arguments...]
    python bootstrap.py [--verbose] -m <module> [arguments...]

Stay within the Python 3.6 subset: no `from __future__ import annotations` or
`capture_output` (3.7+), no `removeprefix` (3.9+). Signature annotations use
unevaluated string literals; local annotations are unevaluated.

This is the shared JCH launcher imported with the upstream PR workflow
skills. Keep the extractor and convergence copies in sync.
"""

# ruff: noqa: S606
import contextlib
import itertools
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

MIN_PYTHON = (3, 11)
EXIT_FAILURE = 2
INTERRUPT_EXIT_CODE = 130
# Windows Ctrl+C termination status is 0xC000013A; POSIX reports -2.
STATUS_CONTROL_C_EXIT = 3221225786
# Signed 32-bit limits: Windows Python <=3.11 truncates oversized sys.exit codes
# to 0xFFFFFFFF; convert to signed form first to preserve the original DWORD.
_SIGNED32_MAX = 2147483647
_UNSIGNED32_BASE = 4294967296
POSIX_SIGINT_RETURN_CODE = -2
PROBE_TIMEOUT_SECONDS = 15
_WINDOWS_WAIT_INTERVAL_SECONDS = 0.1
# Windows Python Install Manager (new py with 3.14+) auto-downloads missing
# runtimes by default, also for all launches when none exist. Probing may only
# discover existing interpreters; explicitly disable installation (others unaffected).
PYMANAGER_AUTOMATIC_INSTALL_DISABLED = "false"
# Shared launcher filename in each skill root.
BOOTSTRAP_NAME = "bootstrap.py"
VERBOSE_FLAG = "--verbose"
MODULE_FLAG = "-m"
# Version comparison includes patch releases; -m also requires a module name.
MINIMUM_TOKEN_COUNT = 2
VERSION_PROBE_FIELD_COUNT = 3
VERSION_PROBE_CODE = "import sys; print(*sys.version_info[:3])"
# Bound anchor search to the interpreter's surroundings; unrelated directories
# or network paths can stall startup.
ANCHOR_MAX_PARENT_DEPTH = 3
ANCHOR_MAX_DIRECTORY_ENTRIES = 256
ANCHOR_MAX_CANDIDATES = 128
# PATH/common-directory discovery inspects only immediate directory entries.
DISCOVERY_MAX_DIRECTORY_ENTRIES = 256
_VERSIONED_EXECUTABLE_RE = re.compile(r"^python3\.(\d+)(?:\.exe)?$", re.I)
# Anchor search recognizes Python installations/environments named 3, 3.6, 3.11, etc.
_ANCHOR_VERSION_DIR_RE = re.compile(r"^3(\.\d+){0,2}$")
# Direct POSIX anchor executable names: python, python3, python3.11, etc.
_ANCHOR_POSIX_EXECUTABLE_RE = re.compile(r"^python3(\.\d+)?$")
# The regex absorbs the default-version `*` (-V:3.13 * path) outside the path group.
_PY_ENUM_LINE_RE = re.compile(r"^-V:(\S+)(?:[ \t]+\*)?[ \t]+(.+?)[ \t]*$")
_TAG_VERSION_RE = re.compile(r"(\d+)\.(\d+)")
_HELP = (
    "用法：python bootstrap.py [--verbose] <目标脚本> [参数...]\n"
    "      python bootstrap.py [--verbose] -m <模块> [参数...]"
)


def _log(message, verbose):
    # type: (str, bool) -> None
    if verbose:
        sys.stderr.write(f"[bootstrap] {message}\n")


def _interrupted():
    # type: () -> None
    sys.stderr.write("[bootstrap] 已中断\n")
    sys.exit(INTERRUPT_EXIT_CODE)


def _probe_environment():
    # type: () -> dict
    """Probe environment: explicitly disable Python Install Manager auto-install."""
    environment = dict(os.environ)
    environment["PYTHON_MANAGER_AUTOMATIC_INSTALL"] = (
        PYMANAGER_AUTOMATIC_INSTALL_DISABLED
    )
    return environment


def _probe(executable, prefix):
    # type: (str, list) -> tuple | None
    """Read a candidate's version without writing bytecode; return None on failure."""
    try:
        # [quality-baseline approved 2026-10-03]
        completed = subprocess.run(  # noqa: S603, UP022 - fixed argv, deliberately no shell; PIPE keeps 3.6 compatibility
            [executable, *prefix, "-B", "-c", VERSION_PROBE_CODE],
            check=False,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=PROBE_TIMEOUT_SECONDS,
            env=_probe_environment(),
        )
    except KeyboardInterrupt:
        _interrupted()
    except (OSError, subprocess.TimeoutExpired):
        return None
    if completed.returncode != 0:
        return None
    parts = completed.stdout.decode("utf-8", "replace").strip().split()
    if len(parts) < VERSION_PROBE_FIELD_COUNT:
        return None
    try:
        return tuple(int(part) for part in parts[:VERSION_PROBE_FIELD_COUNT])
    except ValueError:
        return None


def _is_suitable(version):
    # type: (tuple | None) -> bool
    return version is not None and version >= MIN_PYTHON


def _python_executable(prefix):
    # type: (str) -> str
    if os.name == "nt":
        return str(Path(prefix) / "python.exe")
    return str(Path(prefix) / "bin" / "python")


def _runtime_python_candidates(root):
    # type: (str) -> list
    """Project runtime and current Conda/venv candidates (priorities 3-4)."""
    runtime_root = Path(root) / ".runtime" / "python"
    if os.name == "nt":
        candidates = [str(runtime_root / "python.exe")]
    else:
        candidates = [
            str(runtime_root / "bin" / "python3"),
            str(runtime_root / "bin" / "python"),
        ]
    for variable in ("CONDA_PREFIX", "VIRTUAL_ENV"):
        prefix = os.environ.get(variable)
        if prefix:
            if variable == "VIRTUAL_ENV" and os.name == "nt":
                # A Windows VIRTUAL_ENV may follow the standard venv layout
                # (Scripts/python.exe) or a Conda-style root layout
                # (python.exe). Probe Scripts first: standard venvs are the
                # common case, and version probing rejects missing layouts.
                candidates.append(str(Path(prefix) / "Scripts" / "python.exe"))
                candidates.append(str(Path(prefix) / "python.exe"))
            else:
                candidates.append(_python_executable(prefix))
    return candidates


def _versioned_python_candidates(directories):
    # type: (list) -> list
    """Find version-only names without guessing installed Python minor versions."""
    candidates = []
    for directory in directories:
        for child in _sorted_children(directory, DISCOVERY_MAX_DIRECTORY_ENTRIES):
            match = _VERSIONED_EXECUTABLE_RE.match(child.name)
            if match is not None and int(match.group(1)) >= MIN_PYTHON[1]:
                candidates.append(str(child))
    return candidates


def _conda_root_paths():
    # type: () -> list
    home = Path.home()
    roots = [home / "anaconda3", home / "miniconda3"]
    program_data = os.environ.get("PROGRAMDATA", "")
    if program_data:
        roots.extend(
            (Path(program_data) / "Anaconda3", Path(program_data) / "Miniconda3")
        )
    return roots


def _sorted_children(base, limit=None):
    # type: (Path, int | None) -> list
    """List sorted children; return an empty list for unreadable directories.

    ACL denial/concurrent removal of one directory only loses its candidates;
    it must not interrupt the entire discovery chain.
    """
    try:
        if limit is not None:
            # Path.iterdir uses eager os.listdir on Python 3.6: limit a lazy
            # scandir iterator before sorting so huge directories stay bounded.
            with os.scandir(str(base)) as entries:
                return sorted(
                    Path(entry.path) for entry in itertools.islice(entries, limit)
                )
        return sorted(base.iterdir())
    except OSError:
        return []


def _conda_env_dir_candidates():
    # type: () -> list
    """Scan Conda installation roots for envs/*/python."""
    candidates: list[str] = []
    for root in _conda_root_paths():
        candidates.extend(
            _python_executable(str(child))
            for child in _sorted_children(root / "envs")
        )
    return candidates


def _windows_python_dir_candidates():
    # type: () -> list
    """Root interpreters in common Windows installation paths (layer 8 helper)."""
    candidates: list[str] = []
    localappdata = os.environ.get("LOCALAPPDATA", "")
    if localappdata:
        base = Path(localappdata) / "Programs" / "Python"
        candidates.extend(
            str(child / "python.exe")
            for child in _sorted_children(base)
            if child.name.lower().startswith("python3")
        )
    candidates.extend(str(root / "python.exe") for root in _conda_root_paths())
    return candidates


def _posix_python_candidates():
    # type: () -> list
    """Root interpreters in common POSIX installation paths (layer 8 helper)."""
    home = Path.home()
    candidates = _versioned_python_candidates(
        [
            Path(base)
            for base in ("/usr/bin", "/usr/local/bin", str(home / ".local" / "bin"))
        ]
    )
    candidates.extend(
        str(root / "bin" / "python")
        for root in (home / "anaconda3", home / "miniconda3")
    )
    candidates.extend(
        (
            "/software/public/python/3.11.4/bin/python3.11",
            "/software/public/anaconda/2024.06_1/bin/python3.12",
        )
    )
    return candidates


def _py_launcher_candidates(verbose):
    # type: (bool) -> list
    """Read modern/legacy inventories; never guess a range of installed minors."""
    py = shutil.which("py")
    if py is None or os.name != "nt":
        return []
    # which can return relative paths when PATH has relative entries; -m changes
    # cwd before execv, invalidating them. Normalize all candidates to absolute paths.
    try:
        py = str(Path(py).resolve())
    except OSError:
        return []
    candidates: list = []
    completed = None
    try:
        # [quality-baseline approved 2026-10-03]
        completed = subprocess.run(  # noqa: S603, UP022 - fixed argv, deliberately no shell; PIPE keeps 3.6 compatibility
            [py, "-0p"],
            check=False,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=PROBE_TIMEOUT_SECONDS,
            env=_probe_environment(),
        )
    except KeyboardInterrupt:
        _interrupted()
    except (OSError, subprocess.TimeoutExpired):
        completed = None
    if completed is not None and completed.returncode == 0:
        text = completed.stdout.decode("utf-8", "replace")
        for line in text.splitlines():
            match = _PY_ENUM_LINE_RE.match(line.strip())
            if (
                match is not None
                and _TAG_VERSION_RE.search(match.group(1)) is not None
            ):
                candidates.append((match.group(2), []))
                continue
            # Legacy launchers report "-3.15-64 * C:\\...\\python.exe".
            legacy = re.match(
                r"^(-3\.\d+(?:-\d+)?)[ \t]+(?:\*[ \t]+)?(.+)$", line.strip()
            )
            if legacy is not None:
                candidates.append((legacy.group(2), []))
    if not candidates:
        _log("py -0p 枚举不可用，尝试旧版 py -0 已安装版本列表", verbose)
        try:
            listed = subprocess.run(  # noqa: S603, UP022 - fixed argv; Python 3.6 compatible
                [py, "-0"],
                check=False,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=PROBE_TIMEOUT_SECONDS,
                env=_probe_environment(),
            )
        except KeyboardInterrupt:
            _interrupted()
        except (OSError, subprocess.TimeoutExpired):
            listed = None
        if listed is not None and listed.returncode == 0:
            for line in listed.stdout.decode("utf-8", "replace").splitlines():
                match = re.match(
                    r"^(-3\.\d+(?:-\d+)?|-V:\S+)(?:[ \t]|$)", line.strip()
                )
                if match is not None:
                    candidates.append((py, [match.group(1)]))
        if not candidates:
            # -3 selects an existing default, including future versions, without
            # inventing minor-version registrations. The probe remains authoritative.
            candidates.append((py, ["-3"]))
    return candidates


def _conda_env_list_candidates(verbose):
    # type: (bool) -> list
    """Find existing Python environments via conda/mamba/micromamba env list --json."""
    _log("扫描 conda/mamba/micromamba 环境列表", verbose)
    candidates: list[str] = []
    for name in ("conda", "mamba", "micromamba"):
        executable = shutil.which(name)
        if executable is None:
            continue
        try:
            # [quality-baseline approved 2026-10-03]
            completed = subprocess.run(  # noqa: S603, UP022 - fixed argv, deliberately no shell; PIPE keeps 3.6 compatibility
                [executable, "env", "list", "--json"],
                check=False,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=PROBE_TIMEOUT_SECONDS,
            )
        except KeyboardInterrupt:
            _interrupted()
        except (OSError, subprocess.TimeoutExpired):
            continue
        if completed.returncode != 0:
            continue
        try:
            data = json.loads(completed.stdout.decode("utf-8", "replace"))
        except ValueError:
            continue
        envs = data.get("envs") if isinstance(data, dict) else None
        if not isinstance(envs, list):
            continue
        # Frontends may manage different roots (e.g. independently installed
        # micromamba):
        # query all, then deduplicate/probe; the first frontend must not exclude others.
        candidates.extend(
            _python_executable(env) for env in envs if isinstance(env, str)
        )
    return candidates


def _anchor_prefix_candidates(directory):
    # type: (Path) -> list
    """Treat a directory as a Python prefix and yield standard-layout candidates."""
    if os.name == "nt":
        return [
            str(directory / "python.exe"),
            str(directory / "Scripts" / "python.exe"),
        ]
    return [
        str(directory / "bin" / "python3"),
        str(directory / "bin" / "python"),
    ]


def _is_anchor_executable_name(name):
    # type: (str) -> bool
    """Recognize direct python executable names in a layer (e.g. /usr/local/bin)."""
    lowered = name.lower()
    if os.name == "nt":
        return (
            lowered.startswith("python")
            and lowered.endswith(".exe")
            and not lowered.startswith("pythonw")
        )
    return name == "python" or _ANCHOR_POSIX_EXECUTABLE_RE.match(name) is not None


def _is_anchor_directory_name(name):
    # type: (str) -> bool
    """Recognize anchor installation/environment names (python*/cpython*/3.x)."""
    lowered = name.lower()
    return (
        lowered.startswith(("python", "cpython"))
        or _ANCHOR_VERSION_DIR_RE.match(lowered) is not None
    )


def _anchor_env_candidates(envs_directory, candidate_limit):
    # type: (Path, int) -> list
    """Descend one level into Conda envs within the remaining candidate budget."""
    candidates: list[str] = []
    for env in _sorted_children(envs_directory, ANCHOR_MAX_DIRECTORY_ENTRIES):
        remaining = candidate_limit - len(candidates)
        if remaining <= 0:
            break
        candidates.extend(_anchor_prefix_candidates(env)[:remaining])
    return candidates


def _anchor_candidates(verbose):
    # type: (bool) -> list
    """Search bounded surroundings of the current absolute interpreter (4, item 5).

    Find interpreters near current Python that have no PATH entry, registration,
    or Conda installation. Starting at its directory, ascend at most three
    levels; inspect standard layouts, direct python executables, and immediate
    children with installation-like names (descend one level inside envs).
    Cap entries per level and total candidates; never recurse or scan whole disks.
    """
    anchor = sys.executable
    if not anchor:
        return []
    try:
        resolved_anchor = Path(anchor).resolve()
    except OSError:
        return []
    current = os.path.normcase(str(resolved_anchor))
    _log(f"锚点搜索：{anchor}", verbose)
    candidates: list[str] = []
    directory = resolved_anchor.parent
    for _ in range(ANCHOR_MAX_PARENT_DEPTH + 1):
        if len(candidates) >= ANCHOR_MAX_CANDIDATES:
            break
        entries = _sorted_children(directory, ANCHOR_MAX_DIRECTORY_ENTRIES)
        remaining = ANCHOR_MAX_CANDIDATES - len(candidates)
        candidates.extend(_anchor_prefix_candidates(directory)[:remaining])
        if len(candidates) >= ANCHOR_MAX_CANDIDATES:
            break
        for entry in entries:
            try:
                if entry.is_file() and _is_anchor_executable_name(entry.name):
                    candidates.append(str(entry))
                elif entry.is_dir():
                    lowered = entry.name.lower()
                    if lowered == "envs":
                        remaining = ANCHOR_MAX_CANDIDATES - len(candidates)
                        candidates.extend(_anchor_env_candidates(entry, remaining))
                    elif _is_anchor_directory_name(entry.name):
                        remaining = ANCHOR_MAX_CANDIDATES - len(candidates)
                        candidates.extend(_anchor_prefix_candidates(entry)[:remaining])
            except OSError:
                continue
            if len(candidates) >= ANCHOR_MAX_CANDIDATES:
                break
        if len(candidates) >= ANCHOR_MAX_CANDIDATES:
            break
        parent = directory.parent
        if parent == directory:
            break
        directory = parent
    # The entry layer already rejected the current interpreter, so skip duplicate
    # anchor hits.
    result = []
    for candidate in candidates:
        try:
            if os.path.normcase(str(Path(candidate).resolve())) != current:
                result.append(candidate)
        except OSError:
            continue
    return result


def _deduped(candidates):
    # type: (list) -> list
    seen = set()
    result = []
    for item in candidates:
        try:
            if isinstance(item, tuple):
                # Include prefixes: py -3.11 and py -3.12 are distinct.
                key = (os.path.normcase(str(Path(item[0]).resolve())), tuple(item[1]))
            else:
                key = os.path.normcase(str(Path(item).resolve()))
        except OSError:
            continue
        if key in seen:
            continue
        seen.add(key)
        result.append(item)
    return result


def _best_in_pool(pool, verbose, seen):
    # type: (list, bool, set) -> tuple | None
    """Probe a pool and return the lowest qualifying version.

    Share seen interpreter keys across layers to avoid repeated probes in pools.
    """
    best = None
    for candidate in pool:
        if isinstance(candidate, tuple):
            executable, prefix = candidate
        else:
            executable, prefix = candidate, []
        try:
            if not Path(executable).is_file():
                continue
        except OSError:
            continue
        key = (os.path.normcase(executable), tuple(prefix))
        if key in seen:
            continue
        seen.add(key)
        version = _probe(executable, prefix)
        _log(f"候选 {executable} {prefix} -> {version}", verbose)
        if not _is_suitable(version):
            continue
        if best is None or version < best[0]:
            best = (version, executable, prefix)
    if best is None:
        return None
    return best[1], best[2]


def _discover(root, verbose):
    # type: (str, bool) -> tuple | None
    """Honor a valid PYTHON_RUNTIME override, else find the lowest qualifying version."""
    seen = set()
    explicit = os.environ.get("PYTHON_RUNTIME", "")
    if explicit:
        # Normalize absolute paths: os.execv does not search PATH, so bare names fail;
        # relative paths also fail after -m changes cwd.
        try:
            resolved = shutil.which(explicit)
            if resolved is None and Path(explicit).is_file():
                resolved = explicit
            if resolved is not None:
                resolved = str(Path(resolved).resolve())
        except OSError:
            resolved = None
        if resolved is not None and _is_suitable(_probe(resolved, [])):
            _log(f"使用 PYTHON_RUNTIME 指定的解释器：{resolved}", verbose)
            return resolved, []
        sys.stderr.write(
            "[bootstrap] PYTHON_RUNTIME 指定的解释器无效或版本不足："
            f"{explicit}，继续自动发现。\n"
        )
    def _path_pool():
        # type: () -> list
        directories = [
            Path(directory or os.curdir)
            for directory in os.environ.get("PATH", "").split(os.pathsep)
        ] if os.environ.get("PATH") else []
        pool = [
            (os.path.abspath(candidate), [])
            for candidate in _versioned_python_candidates(directories)
        ]
        for name in ("python3", "python"):
            resolved = shutil.which(name)
            if resolved:
                # Normalize relative PATH entries before -m changes cwd.
                pool.append((os.path.abspath(resolved), []))
        return pool

    def _conda_pool():
        # type: () -> list
        return _conda_env_list_candidates(verbose) + _conda_env_dir_candidates()

    # Compare every discovered local source instead of stopping at the first
    # source with a qualifying interpreter. Keep bounded anchor enumeration.
    pools = (
        ("项目 Runtime/当前环境", lambda: _runtime_python_candidates(root)),
        ("当前解释器周边（锚点搜索）", lambda: _anchor_candidates(verbose)),
        ("py Launcher", lambda: _py_launcher_candidates(verbose)),
        ("PATH", _path_pool),
        ("Conda 环境列表/安装根 envs", _conda_pool),
        (
            "常见安装路径",
            _windows_python_dir_candidates
            if os.name == "nt"
            else _posix_python_candidates,
        ),
    )
    candidates = []
    for label, build_pool in pools:
        pool = build_pool()
        deduped_pool = _deduped(pool)
        _log(f"检查 {label}（{len(deduped_pool)} 个候选）", verbose)
        candidates.extend(deduped_pool)
    selected = _best_in_pool(_deduped(candidates), verbose, seen)
    if selected is not None:
        _log(f"选用最低合格版本：{selected[0]} {selected[1]}", verbose)
    return selected


def _resolve_target(script):
    # type: (str) -> str | None
    candidate = Path(script)
    if candidate.is_file():
        return str(candidate.resolve())
    beside = Path(__file__).resolve().parent / script
    if beside.is_file():
        return str(beside.resolve())
    return None


def _report_failure():
    # type: () -> None
    current = ".".join(str(part) for part in sys.version_info[:3])
    # The checked-source list must match the discovery chain: _py_launcher_candidates
    # never probes the Windows py Launcher outside Windows, so POSIX reports must not
    # claim it was checked.
    checked = [
        f"- 当前 Python（{current}）\n",
        "- PYTHON_RUNTIME 环境变量\n",
        "- 项目 Runtime（.runtime/python）与当前 Conda/venv\n",
        "- 当前解释器周边（锚点搜索）\n",
    ]
    if os.name == "nt":
        checked.append("- Windows py Launcher\n")
    checked.extend(
        (
            "- PATH 中的 Python\n",
            "- Conda / Anaconda / Miniconda 已有环境\n",
            "- 常见安装路径\n",
        )
    )
    sys.stderr.write(
        f"未找到 Python {MIN_PYTHON[0]}.{MIN_PYTHON[1]} 或更高版本。\n\n"
        "已检查：\n" + "".join(checked) + "\n"
        f"要求：Python >= {MIN_PYTHON[0]}.{MIN_PYTHON[1]}\n"
    )


def _exit_code(code):
    # type: (int) -> int
    """Normalize child exit codes: Ctrl+C to 130, signal deaths to 128+signal,
    high DWORDs to signed values."""
    if code in (POSIX_SIGINT_RETURN_CODE, STATUS_CONTROL_C_EXIT):
        return INTERRUPT_EXIT_CODE
    # POSIX waitstatus signal deaths (execv-failure fallback path) arrive as
    # negative codes; forward them as the conventional 128+signal form so
    # sys.exit(-9) is not masked to 247.
    if code < 0:
        return 128 - code
    # Windows Python <=3.11 truncates values above signed 32-bit maximum to
    # 0xFFFFFFFF; pass signed equivalents to preserve DWORDs on old/new Python,
    # including crash codes such as 0xC0000005.
    if code > _SIGNED32_MAX:
        return code - _UNSIGNED32_BASE
    return code


def _run_fallback(command, cwd):
    # type: (list, str | None) -> int
    process = subprocess.Popen(  # noqa: S603 - selected interpreter, fixed argv, deliberately no shell
        command,
        cwd=cwd,
    )
    try:
        if os.name == "nt":
            # Native infinite waits prevent Python from dispatching console signals.
            while True:
                try:
                    return _exit_code(
                        process.wait(timeout=_WINDOWS_WAIT_INTERVAL_SECONDS)
                    )
                except subprocess.TimeoutExpired:
                    continue
        return _exit_code(process.wait())
    except KeyboardInterrupt:
        if os.name == "nt":
            # A target may ignore Ctrl+C; do not wait indefinitely for it.
            if process.poll() is None:
                process.kill()
            process.wait()
            return INTERRUPT_EXIT_CODE
        # Children in the same group get the same Ctrl+C; let them finish and forward
        # their exit code first. Force termination only on a second interruption.
        try:
            return _exit_code(process.wait())
        except KeyboardInterrupt:
            process.kill()
            # Reap the killed child so no zombie entry lingers on POSIX fallback
            # paths; a failed reap must not mask the interrupt exit code.
            with contextlib.suppress(OSError):
                process.wait()
            return INTERRUPT_EXIT_CODE


def main(argv):
    # type: (list) -> None
    verbose = bool(argv) and argv[0] == VERBOSE_FLAG
    if verbose:
        argv = argv[1:]
    if not argv or argv[0] in ("-h", "--help"):
        sys.stderr.write(_HELP + "\n")
        sys.exit(EXIT_FAILURE)
    module_mode = argv[0] == MODULE_FLAG
    if module_mode:
        if len(argv) < MINIMUM_TOKEN_COUNT:
            sys.stderr.write("-m 需要跟一个模块名。\n")
            sys.exit(EXIT_FAILURE)
        module_name = argv[1]
        rest = argv[MINIMUM_TOKEN_COUNT:]
    else:
        target = _resolve_target(argv[0])
        if target is None:
            sys.stderr.write(f"目标脚本不存在：{argv[0]}\n")
            sys.exit(EXIT_FAILURE)
        rest = argv[1:]
    # The .runtime candidate resolves under the skill's own installation, never
    # the caller's repository; -m resolves from the caller's working directory.
    root = Path(__file__).resolve().parent
    if _is_suitable(sys.version_info[:2]):
        executable, prefix = sys.executable, []
        major, minor = sys.version_info[0], sys.version_info[1]
        _log(f"当前解释器 {major}.{minor} 满足要求，直接使用", verbose)
    else:
        selected = _discover(str(root), verbose)
        if selected is None:
            _report_failure()
            sys.exit(EXIT_FAILURE)
        executable, prefix = selected
    head = [executable, *prefix, "-B"]
    if module_mode:
        # Resolve -m from the caller's working directory, not the skill directory.
        command = [*head, MODULE_FLAG, module_name, *rest]
        if os.name == "posix":
            with contextlib.suppress(OSError):
                os.execv(executable, [executable, *command[1:]])
        sys.exit(_run_fallback(command, str(Path.cwd())))
    command = [*head, target, *rest]
    if os.name == "posix":
        with contextlib.suppress(OSError):
            os.execv(executable, [executable, *command[1:]])
    sys.exit(_run_fallback(command, None))


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except KeyboardInterrupt:
        _interrupted()
