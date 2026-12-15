"""Exercise the deployed launcher's Windows console-interrupt boundary."""

import os
import shutil
import signal
import subprocess
import sys

import pytest

from tests.skill_runtime import get_deployed_skill, skill_environment


@pytest.mark.skipif(os.name != "nt", reason="Windows console process-group interruption")
@pytest.mark.parametrize("delegated", [False, True])
def test_windows_interrupt_terminates_target_ignoring_console_signal(tmp_path, delegated):
    skill = get_deployed_skill("jch-upstream-pr-convergence")
    launcher = skill / "scripts/workflow.py"
    child_pid = tmp_path / "child.pid"
    helper = tmp_path / "ignores-interrupt.py"
    helper.write_text(
        "import os, signal, sys, time\n"
        "from pathlib import Path\n"
        "signal.signal(signal.SIGBREAK, signal.SIG_IGN)\n"
        "Path(sys.argv[1]).write_text(str(os.getpid()), encoding='utf-8')\n"
        "print('READY', flush=True)\n"
        "time.sleep(30)\n",
        encoding="utf-8",
    )
    # Substitute only the external child-program boundary, not skill modules.
    harness = (
        "import runpy, signal, subprocess, sys\n"
        "launcher, helper, pid_file, delegated = sys.argv[1:]\n"
        "original_init = subprocess.Popen.__init__\n"
        "original_wait = subprocess.Popen.wait\n"
        "reported = False\n"
        "def launch(process, command, *args, **kwargs):\n"
        "    original_init(process, [sys.executable, '-B', helper, pid_file], *args, **kwargs)\n"
        "def waiting(process, *args, **kwargs):\n"
        "    global reported\n"
        "    if not reported:\n"
        "        reported = True\n"
        "        print('WAITING', flush=True)\n"
        "    return original_wait(process, *args, **kwargs)\n"
        "subprocess.Popen.__init__ = launch\n"
        "subprocess.Popen.wait = waiting\n"
        "def interrupt(*args):\n"
        "    raise KeyboardInterrupt\n"
        "signal.signal(signal.SIGBREAK, interrupt)\n"
        "if delegated == 'True':\n"
        "    sys.version_info = (3, 6, 0)\n"
        "sys.argv = [launcher]\n"
        "runpy.run_path(launcher, run_name='__main__')\n"
    )
    process = subprocess.Popen(
        [sys.executable, "-B", "-c", harness, str(launcher), str(helper),
         str(child_pid), str(delegated)],
        cwd=tmp_path,
        env=skill_environment(),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        creationflags=subprocess.CREATE_NEW_PROCESS_GROUP,
    )
    try:
        assert {process.stdout.readline().strip(), process.stdout.readline().strip()} == {
            "READY", "WAITING"
        }
        process.send_signal(signal.CTRL_BREAK_EVENT)
        stdout, stderr = process.communicate(timeout=5)
        assert process.returncode == 130, (stdout, stderr)
        assert any("\u4e00" <= character <= "\u9fff" for character in stderr)
        assert "Traceback" not in stderr
    finally:
        cleanup_pid = None
        if process.poll() is None:
            cleanup_pid = str(process.pid)
        elif child_pid.is_file():
            cleanup_pid = child_pid.read_text(encoding="utf-8")
        if cleanup_pid is not None:
            subprocess.run(
                [shutil.which("taskkill"), "/PID", cleanup_pid, "/T", "/F"],
                capture_output=True, timeout=10, check=False,
            )
        process.communicate(timeout=10)


def test_bootstrap_interrupt_during_discovery_exits_130_in_chinese(tmp_path):
    skill = get_deployed_skill("jch-upstream-pr-convergence")
    bootstrap = skill / "bootstrap.py"
    target = tmp_path / "target.py"
    target.write_text("", encoding="utf-8")
    harness = (
        "import os, runpy, sys\n"
        "sys.version_info = (3, 6, 0)\n"
        "def interrupt(*args, **kwargs):\n"
        "    raise KeyboardInterrupt\n"
        "os.scandir = interrupt\n"
        "sys.argv = [sys.argv[1], sys.argv[2]]\n"
        "runpy.run_path(sys.argv[0], run_name='__main__')\n"
    )
    env = skill_environment()
    env.pop("PYTHON_RUNTIME", None)
    env["PATH"] = ""
    result = subprocess.run(
        [sys.executable, "-B", "-c", harness, str(bootstrap), str(target)],
        cwd=tmp_path, env=env, capture_output=True, text=True,
        encoding="utf-8", timeout=10,
    )
    assert result.returncode == 130, result.stdout + result.stderr
    assert result.stdout == ""
    assert any("\u4e00" <= character <= "\u9fff" for character in result.stderr)
    assert "Traceback" not in result.stderr


def test_missing_interpreter_reports_chinese_startup_error(tmp_path):
    skill = get_deployed_skill("jch-upstream-pr-convergence")
    launcher = tmp_path / "scripts/workflow.py"
    launcher.parent.mkdir()
    shutil.copyfile(skill / "scripts/workflow.py", launcher)
    harness = (
        "import runpy, shutil, sys\n"
        "sys.version_info = (3, 6, 0)\n"
        "shutil.which = lambda name: None\n"
        "sys.argv = [sys.argv[1]]\n"
        "runpy.run_path(sys.argv[0], run_name='__main__')\n"
    )
    result = subprocess.run(
        [sys.executable, "-B", "-c", harness, str(launcher)],
        cwd=tmp_path, env=skill_environment(), capture_output=True,
        text=True, encoding="utf-8", timeout=10,
    )
    assert result.returncode == 2, result.stdout + result.stderr
    assert result.stdout == ""
    assert any("\u4e00" <= character <= "\u9fff" for character in result.stderr)
