#!/usr/bin/env python3
"""Launch the workflow helpers from Python 3.6 or newer.

Keep startup syntax compatible with 3.6; business logic requires Python 3.11.
The deployed bootstrap takes precedence over the compact discovery fallback.
"""

import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from typing import NoReturn

MIN_PYTHON = (3, 11)
EXIT_NO_INTERPRETER = 2
PROBE_TIMEOUT_SECONDS = 10
IMPL_NAME = "workflow_impl.py"
VERSION_PROBE_CODE = "import sys; print(sys.version_info[0], sys.version_info[1])"
MINIMUM_TOKEN_COUNT = 2
INTERRUPT_EXIT_CODE = 130
STATUS_CONTROL_C_EXIT = 3221225786
POSIX_SIGINT_RETURN_CODE = -2
WINDOWS_WAIT_INTERVAL_SECONDS = 0.1
_PYMANAGER_ENV_NAME = "PYTHON_MANAGER_AUTOMATIC_INSTALL"
_PYMANAGER_DISABLED = "false"
_SIGNED32_MAX = 2147483647
_UNSIGNED32_BASE = 4294967296


def _transparent_exit_code(code: "int") -> "int":
    if code in (POSIX_SIGINT_RETURN_CODE, STATUS_CONTROL_C_EXIT):
        return INTERRUPT_EXIT_CODE
    # POSIX waitstatus signal deaths arrive as negative codes; forward the
    # conventional 128+signal form like the unified launcher so a SIGTERM or
    # SIGKILL death is not masked to 241/247.
    if code < 0:
        return 128 - code
    if code > _SIGNED32_MAX:
        return code - _UNSIGNED32_BASE
    return code


def _interrupted() -> "NoReturn":
    print("[workflow] 已中断", file=sys.stderr)
    raise SystemExit(INTERRUPT_EXIT_CODE)


def _probe_environment() -> "dict[str, str]":
    environment = dict(os.environ)
    environment[_PYMANAGER_ENV_NAME] = _PYMANAGER_DISABLED
    return environment


def _interpreter_candidates() -> "list[tuple[str, list[str]]]":
    candidates: list[tuple[str, list[str]]] = []
    if sys.platform == "win32":
        candidates.extend(("py", [f"-3.{minor}"]) for minor in (11, 12, 13, 14, 15))
    candidates.extend((f"python3.{minor}", []) for minor in (11, 12, 13, 14, 15))
    candidates.append(("python3", []))
    candidates.append(("python", []))
    return candidates


def _version_text(executable: "str", prefix: "list[str]") -> "str":
    try:
        completed = subprocess.run(  # noqa: S603 - resolved executable, no shell
            [executable, *prefix, "-B", "-c", VERSION_PROBE_CODE],
            check=False,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=PROBE_TIMEOUT_SECONDS,
            env=_probe_environment(),
        )
    except KeyboardInterrupt:
        _interrupted()
    except (OSError, subprocess.TimeoutExpired):
        return ""
    if completed.returncode != 0:
        return ""
    return completed.stdout.decode("utf-8", "replace")


def _parse_version(text: "str") -> "tuple[int, int] | None":
    parts = text.strip().split()
    if len(parts) < MINIMUM_TOKEN_COUNT:
        return None
    try:
        return int(parts[0]), int(parts[1])
    except ValueError:
        return None


def _select_interpreter() -> "tuple[str, list[str]] | None":
    if sys.version_info >= MIN_PYTHON:
        return sys.executable, []
    for name, prefix in _interpreter_candidates():
        executable = shutil.which(name)
        if executable is None:
            continue
        version = _parse_version(_version_text(executable, prefix))
        if version is not None and version >= MIN_PYTHON:
            return executable, prefix
    return None


def _run_target(command: "list[str]") -> "int":
    if os.name != "nt":
        try:
            completed = subprocess.run(  # noqa: S603 - selected interpreter, fixed argv
                command, check=False
            )
        except KeyboardInterrupt:
            _interrupted()
        return _transparent_exit_code(completed.returncode)
    process = subprocess.Popen(  # noqa: S603 - selected interpreter, fixed argv
        command,
    )
    try:
        # Polling waits allow Python to dispatch Windows console signals.
        while True:
            try:
                return _transparent_exit_code(
                    process.wait(timeout=WINDOWS_WAIT_INTERVAL_SECONDS)
                )
            except subprocess.TimeoutExpired:
                continue
    except KeyboardInterrupt:
        if process.poll() is None:
            process.kill()
        _ = process.wait()
        _interrupted()


def main(argv: "list[str]") -> "int":
    scripts_dir = Path(__file__).resolve().parent
    impl_path = scripts_dir / IMPL_NAME
    if sys.version_info < MIN_PYTHON:
        delegated = scripts_dir.parent / "bootstrap.py"
        if delegated.is_file():
            try:
                return _run_target(
                    [sys.executable, "-B", str(delegated), str(impl_path), *argv]
                )
            except OSError:
                pass
    selected = _select_interpreter()
    if selected is None:
        print(
            "未找到 Python >= 3.11；无法运行工作流辅助程序。",
            file=sys.stderr,
        )
        return EXIT_NO_INTERPRETER
    executable, prefix = selected
    return _run_target([executable, *prefix, "-B", str(impl_path), *argv])


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
