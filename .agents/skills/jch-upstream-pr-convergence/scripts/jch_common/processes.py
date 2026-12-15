"""Owned argv execution shared by skill workflow helpers."""

import contextlib
import os
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

from jch_common.filesystem import lexical_absolute
from jch_common.windows_job import assigned_job


def executable(name: str, *, cwd: Path | None = None) -> str:
    directory = lexical_absolute(cwd if cwd is not None else Path())
    names = [name]
    if sys.platform == "win32":
        # Expand extensions ourselves: Python 3.11's which() checks paths with
        # directory components directly, without applying PATHEXT.
        extensions = [
            extension
            for extension in (
                os.environ.get("PATHEXT") or ".COM;.EXE;.BAT;.CMD;.VBS;.JS;.WS;.MSC"
            ).split(";")
            if extension
        ]
        if not any(
            name.lower().endswith(extension.lower()) for extension in extensions
        ):
            names.extend(name + extension for extension in extensions)
    if (
        Path(name).anchor
        or os.sep in name
        or (os.altsep is not None and os.altsep in name)
    ):
        entries = [""]
    else:
        entries = os.get_exec_path()
        if sys.platform == "win32":
            entries.insert(0, os.curdir)
    result = None
    for entry in entries:
        for command in names:
            result = shutil.which(str(directory / entry / command))
            if result is not None:
                break
        if result is not None:
            break
    if result is None:
        msg = f"Executable unavailable: {name}"
        raise FileNotFoundError(msg)
    # Do not dereference interpreter symlinks: venv startup uses the invocation path.
    return str(lexical_absolute(directory / result))


def stop_tree(process: subprocess.Popen[bytes]) -> None:
    if os.name == "nt":
        # Used only before job assignment or after that job has been terminated.
        if process.poll() is None:
            process.kill()
    else:
        with contextlib.suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGKILL)
    _ = process.wait(timeout=10)


def _missing_command_result(error: OSError, started: float) -> dict[str, object]:
    return {
        "status": "COMPLETED",
        "exit_code": 127,
        "stdout": "",
        "stderr": f"{error}\n",
        "seconds": time.monotonic() - started,
    }


def run(
    argv: list[str],
    cwd: Path,
    timeout: float | None,
    *,
    missing_command_result: bool = False,
) -> dict[str, object]:
    """Retain command output and timing; None preserves an unbounded caller."""
    if not argv:
        msg = "Command argv must not be empty."
        raise ValueError(msg)
    started = time.monotonic()
    deadline = None if timeout is None else started + timeout
    environment = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
    try:
        program = executable(argv[0], cwd=cwd)
    except FileNotFoundError as error:
        if not missing_command_result or not cwd.is_dir():
            raise
        # A missing executable is an ordinary command failure, not malformed
        # session input: report the conventional 127 result and let the
        # supervisor keep serving requests.
        return _missing_command_result(error, started)
    command = [program, *argv[1:]]
    windows = os.name == "nt"
    if windows:
        command = [
            sys.executable,
            "-B",
            str(Path(__file__).with_name("process_child.py")),
            *command,
        ]
    try:
        process = subprocess.Popen(  # noqa: S603 - explicit argv, no implicit shell
            command,
            cwd=cwd,
            env=environment,
            stdin=subprocess.PIPE if windows else subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=os.name != "nt",
        )
    except FileNotFoundError as error:
        if not missing_command_result or not cwd.is_dir():
            raise
        return _missing_command_result(error, started)
    job = None
    status = "COMPLETED"
    try:
        with assigned_job(process.pid, deadline) if windows else contextlib.nullcontext() as job:
            try:
                remaining_timeout = (
                    None
                    if deadline is None
                    else max(0.001, deadline - time.monotonic())
                )
                stdout, stderr = process.communicate(
                    input=b"1" if windows else None,
                    timeout=remaining_timeout,
                )
            except subprocess.TimeoutExpired:
                if job is not None:
                    job.stop(deadline)
                else:
                    stop_tree(process)
                stdout, stderr = process.communicate(timeout=10)
                status = "TIMEOUT"
    except BaseException:
        stop_tree(process)
        _ = process.communicate(timeout=10)
        raise
    finally:
        if not windows:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
    if status == "COMPLETED" and job is not None and not job.joined:
        # Terminated children outlived the caller's budget: not a clean completion.
        raise subprocess.TimeoutExpired(
            argv,
            timeout,
            output=stdout.decode("utf-8", "replace"),
            stderr=stderr.decode("utf-8", "replace"),
        )
    return {
        "status": status,
        "exit_code": process.returncode,
        "stdout": stdout.decode("utf-8", "replace"),
        "stderr": stderr.decode("utf-8", "replace"),
        "seconds": time.monotonic() - started,
    }


def git(root: Path, *arguments: str, timeout: float = 30) -> str:
    """Return Git stdout; retain timeout evidence separately from query failures."""
    result = run(["git", *arguments], root, timeout)
    if result["status"] == "TIMEOUT":
        raise subprocess.TimeoutExpired(
            ["git", *arguments],
            timeout,
            output=str(result["stdout"]),
            stderr=str(result["stderr"]),
        )
    if result["status"] != "COMPLETED" or result["exit_code"] != 0:
        msg = f"Git query failed: {result['stderr']}"
        raise ValueError(msg)
    return str(result["stdout"]).strip()
