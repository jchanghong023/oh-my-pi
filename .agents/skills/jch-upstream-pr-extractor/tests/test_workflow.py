"""Verify local ledger budgets and corruption guards, not live GitHub operations."""

import csv
import json
import locale
import os
import queue
import shutil
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

LAUNCHER = Path(__file__).resolve().parents[1] / "scripts" / "workflow.py"


def launcher_environment():
    env = os.environ.copy()
    env.pop("PYTHONPATH", None)
    env.pop("PYTHONHOME", None)
    env["PYTHONUTF8"] = "1"
    return env


def invoke(tmp_path, request):
    result = subprocess.run(
        [sys.executable, "-B", str(LAUNCHER)],
        cwd=tmp_path, env=launcher_environment(), input=json.dumps(request),
        capture_output=True, encoding="utf-8", timeout=20,
    )
    return result.returncode, json.loads(result.stdout)


@pytest.fixture
def ledger_path(tmp_path):
    admin_dir = tmp_path / ".git"
    admin_dir.mkdir()
    return admin_dir / "infra-retrigger.json"


def test_launcher_reports_missing_interpreter_in_chinese(tmp_path):
    harness = (
        "import runpy, shutil, sys\n"
        "from pathlib import Path\n"
        "launcher = sys.argv[1]\n"
        "sys.version_info = (3, 6, 0)\n"
        "Path.is_file = lambda path: False\n"
        "shutil.which = lambda name: None\n"
        "sys.argv = [launcher]\n"
        "runpy.run_path(launcher, run_name='__main__')\n"
    )
    result = subprocess.run(
        [sys.executable, "-B", "-c", harness, str(LAUNCHER)],
        cwd=tmp_path, env=launcher_environment(), capture_output=True,
        text=True, encoding="utf-8", timeout=20,
    )
    assert result.returncode == 2
    assert result.stdout == ""
    assert result.stderr.strip()
    assert any("\u4e00" <= char <= "\u9fff" for char in result.stderr)


@pytest.mark.centos
def test_attempt_cap_survives_process_restart(tmp_path, ledger_path):
    path = ledger_path
    request = {"action": "reserve", "ledger": str(path), "tree_sha": "tree",
               "checks": ["linux", "windows"], "error_fingerprint": "network"}
    for index in range(3):
        request["attempt_id"] = str(index)
        code, value = invoke(tmp_path, request)
        assert code == 0 and value["attempts"] == index + 1
    before = path.read_bytes()
    request.update(attempt_id="fourth", checks=["windows", "linux"])
    assert invoke(tmp_path, request)[0] == 2
    assert path.read_bytes() == before
    request["tree_sha"] = "new-tree"
    assert invoke(tmp_path, request)[1]["attempts"] == 1
    request["tree_sha"] = "another-tree"
    code, value = invoke(tmp_path, request)
    assert code == 2 and value["status"] == "BLOCKED"
    path.write_text("invalid json", encoding="utf-8")
    assert invoke(tmp_path, request)[0] == 2
    assert path.read_text() == "invalid json"


@pytest.mark.centos
def test_poll_budget_and_interval(tmp_path, ledger_path):
    path = ledger_path
    request = {"action": "observe", "ledger": str(path), "head_sha": "head",
               "checks": {"linux": "pending"}}
    assert invoke(tmp_path, request)[0] == 0
    assert json.loads(path.read_text())["attempts"] == {}
    assert invoke(tmp_path, request)[0] == 2
    state = json.loads(path.read_text())
    state["polls"]["head"]["last"] = time.time() - 61
    state["polls"]["head"]["start"] = time.time() - 3601
    path.write_text(json.dumps(state), encoding="utf-8")
    assert invoke(tmp_path, request)[1]["status"] == "BLOCKED"


@pytest.mark.centos
@pytest.mark.parametrize("state", [
    {"version": True, "attempts": {}},
    {"version": 1.0, "attempts": {}},
    {"version": 1},
    {"version": 1, "attempts": {}, "unknown": {}},
    {"version": 1, "attempts": {"unrelated": "invalid"}},
    {"version": 1, "attempts": {"unrelated": ["same", "same"]}},
    {"version": 1, "attempts": {"first-failure": ["same"],
                              "second-failure": ["same"]}},
    {"version": 1, "attempts": {"unrelated": [""]}},
    {"version": 1, "attempts": {"unrelated": ["1", "2", "3", "4"]}},
    {"version": 1, "attempts": {}, "polls": {"other-head": {}}},
    {"version": 1, "attempts": {}, "polls": {"other-head": {
        "start": False, "last": 1, "signature": "{}", "unchanged": 0}}},
    {"version": 1, "attempts": {}, "polls": {"other-head": {
        "start": float("nan"), "last": 1, "signature": "{}", "unchanged": 0}}},
    {"version": 1, "attempts": {}, "polls": {"other-head": {
        "start": 2, "last": 1, "signature": "{}", "unchanged": 0}}},
    {"version": 1, "attempts": {}, "polls": {"other-head": {
        "start": 0, "last": 1, "signature": "null", "unchanged": 0}}},
])
@pytest.mark.parametrize("action", ["reserve", "observe"])
def test_corrupt_unrelated_history_blocks_both_actions(tmp_path, ledger_path, state, action):
    path = ledger_path
    path.write_text(json.dumps(state), encoding="utf-8")
    before = path.read_bytes()
    request = {"action": action, "ledger": str(path), "tree_sha": "tree",
               "head_sha": "new-head", "error_fingerprint": "network",
               "attempt_id": "fresh",
               "checks": ["linux"] if action == "reserve" else {"linux": "pending"}}
    code, value = invoke(tmp_path, request)
    assert code == 2 and value["status"] == "BLOCKED"
    assert path.read_bytes() == before


@pytest.mark.parametrize("checks", [None, [], ["pending"], {"linux": None},
                                   {"": "pending"}, {"linux": ""}])
def test_invalid_observation_is_not_saved(tmp_path, ledger_path, checks):
    path = ledger_path
    request = {"action": "reserve", "ledger": str(path), "tree_sha": "tree",
               "checks": ["linux"], "error_fingerprint": "network", "attempt_id": "1"}
    assert invoke(tmp_path, request)[0] == 0
    before = path.read_bytes()
    code, value = invoke(tmp_path, {"action": "observe", "ledger": str(path),
                                         "head_sha": "head", "checks": checks})
    assert code == 2 and value["status"] == "BLOCKED"
    assert path.read_bytes() == before


@pytest.mark.parametrize("checks", [[], [""]])
def test_invalid_failure_checks_are_not_reserved(tmp_path, ledger_path, checks):
    path = ledger_path
    code, value = invoke(tmp_path, {
        "action": "reserve", "ledger": str(path), "tree_sha": "tree",
        "checks": checks, "error_fingerprint": "network", "attempt_id": "1"})
    assert code == 2 and value["status"] == "BLOCKED"
    assert not path.exists()


@pytest.mark.centos
def test_unchanged_budget_and_head_isolation(tmp_path, ledger_path):
    path = ledger_path
    request = {"action": "observe", "ledger": str(path), "head_sha": "head",
               "checks": {"linux": "pending", "windows": "pending"}}
    code, value = invoke(tmp_path, request)
    assert code == 0 and value["unchanged"] == 0
    state = json.loads(path.read_text())
    state["polls"]["head"]["start"] -= 11 * 61
    path.write_text(json.dumps(state), encoding="utf-8")
    for count in range(1, 11):
        state = json.loads(path.read_text())
        state["polls"]["head"]["last"] = time.time() - 61
        path.write_text(json.dumps(state), encoding="utf-8")
        request["checks"] = {"windows": "pending", "linux": "pending"}
        code, value = invoke(tmp_path, request)
        assert code == 0 and value["unchanged"] == count
        assert value["status"] == ("BLOCKED" if count == 10 else "OBSERVED")
    request["head_sha"] = "new-head"
    code, value = invoke(tmp_path, request)
    assert code == 0 and value["status"] == "OBSERVED"
    assert value["unchanged"] == 0


@pytest.mark.centos
@pytest.mark.parametrize("ledger", [
    '{"version":1,"attempts":{"failure":["1","2","3"]},"attempts":{}}',
    '{"version":1,"attempts":{"failure":["1","2","3"],"failure":["4"]}}',
    '{"version":1,"attempts":{},"polls":{"head":{"start":0,"last":1,'
    '"signature":"{}","unchanged":10,"unchanged":0}}}',
    json.dumps({"version": 1, "attempts": {}, "polls": {"head": {
        "start": 0, "last": 1,
        "signature": '{"linux":"pending","linux":"success"}', "unchanged": 0}}}),
])
@pytest.mark.parametrize("action", ["reserve", "observe"])
def test_duplicate_ledger_fields_block_both_actions(tmp_path, ledger_path, ledger, action):
    path = ledger_path
    path.write_text(ledger, encoding="utf-8")
    before = path.read_bytes()
    request = {"action": action, "ledger": str(path), "tree_sha": "tree",
               "head_sha": "new-head", "error_fingerprint": "network",
               "attempt_id": "fresh",
               "checks": ["linux"] if action == "reserve" else {"linux": "pending"}}
    code, value = invoke(tmp_path, request)
    assert code == 2 and value["status"] == "BLOCKED"
    assert path.read_bytes() == before


def test_bootstrap_interrupt_during_discovery_exits_130_in_chinese(tmp_path):
    bootstrap = LAUNCHER.parents[1] / "bootstrap.py"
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
    env = launcher_environment()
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


@pytest.mark.skipif(os.name != "nt", reason="Windows console interruption")
def test_windows_launcher_interrupt_terminates_ignoring_child(tmp_path):
    child = tmp_path / "ignores-interrupt.py"
    pid_file = tmp_path / "child.pid"
    child.write_text(
        "import os, signal, sys, time\n"
        "from pathlib import Path\n"
        "signal.signal(signal.SIGBREAK, signal.SIG_IGN)\n"
        "signal.signal(signal.SIGINT, signal.SIG_IGN)\n"
        "Path(sys.argv[1]).write_text(str(os.getpid()), encoding='utf-8')\n"
        "print('READY', flush=True)\n"
        "time.sleep(15)\n",
        encoding="utf-8",
    )
    harness = (
        "import runpy, signal, subprocess, sys\n"
        "real_popen = subprocess.Popen\n"
        "real_wait = real_popen.wait\n"
        "child, pid_file = sys.argv[2:4]\n"
        "reported = False\n"
        "def waiting(process, *args, **kwargs):\n"
        "    global reported\n"
        "    if not reported:\n"
        "        reported = True\n"
        "        print('WAITING', flush=True)\n"
        "    return real_wait(process, *args, **kwargs)\n"
        "def launch(argv, *args, **kwargs):\n"
        "    argv = [argv[0], '-B', child, pid_file]\n"
        "    return real_popen(argv, *args, **kwargs)\n"
        "real_popen.wait = waiting\n"
        "subprocess.Popen = launch\n"
        "def interrupt(*args):\n"
        "    raise KeyboardInterrupt\n"
        "signal.signal(signal.SIGBREAK, interrupt)\n"
        "sys.argv = [sys.argv[1]]\n"
        "runpy.run_path(sys.argv[0], run_name='__main__')\n"
    )
    process = subprocess.Popen(
        [sys.executable, "-B", "-c", harness, str(LAUNCHER),
         str(child), str(pid_file)],
        cwd=tmp_path, env=launcher_environment(),
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        encoding="utf-8", creationflags=subprocess.CREATE_NEW_PROCESS_GROUP,
    )
    try:
        assert process.stdout is not None
        lines = queue.Queue()

        def read_readiness():
            for _ in range(2):
                lines.put(process.stdout.readline().strip())

        threading.Thread(target=read_readiness, daemon=True).start()
        assert {lines.get(timeout=5), lines.get(timeout=5)} == {"READY", "WAITING"}
        process.send_signal(signal.CTRL_BREAK_EVENT)
        stdout, stderr = process.communicate(timeout=5)
        assert process.returncode == 130, (stdout, stderr)
        assert stderr.strip()
        assert any("\u4e00" <= char <= "\u9fff" for char in stderr)
        child_pid = pid_file.read_text(encoding="utf-8").strip()
        listing = subprocess.run(
            [shutil.which("tasklist"), "/FI", f"PID eq {child_pid}", "/FO", "CSV", "/NH"],
            capture_output=True, text=True, timeout=10, check=False,
            encoding=locale.getencoding(),
        )
        assert listing.returncode == 0, listing.stderr
        assert all(
            len(row) < 2 or row[1] != child_pid
            for row in csv.reader(listing.stdout.splitlines())
        )
    finally:
        cleanup_pid = None
        if process.poll() is None:
            cleanup_pid = str(process.pid)
        elif pid_file.is_file():
            cleanup_pid = pid_file.read_text(encoding="utf-8")
        if cleanup_pid is not None:
            subprocess.run(
                [shutil.which("taskkill"), "/PID", cleanup_pid, "/T", "/F"],
                capture_output=True, timeout=10, check=False,
            )
        process.communicate(timeout=10)
