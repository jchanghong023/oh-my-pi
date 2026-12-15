"""Exercise PR-scoped sessions, shared metadata exclusion, and owned recovery."""

import contextlib
import json
import os
import queue
import re
import shlex
import shutil
import signal
import subprocess
import sys
import time
import threading
import venv
from pathlib import Path

import pytest

from tests.test_workflow_support import command, environment, git, repository

SKILL = "jch-upstream-pr-convergence"
# SKILL.md 7.1: the write window resolves --git-common-dir and drives worktrees,
# both needing Git >= 2.5; the workflow AUTO_BLOCKs below that floor.
MINIMUM_GIT_VERSION = (2, 5)


def workflow_command(root, pr=1, budget=120):
    return command(SKILL) + [
        "--repo", str(root), "--pr", str(pr), "--budget", str(budget),
    ]


@contextlib.contextmanager
def workflow_session(tmp_path, root, pr, budget=120, env=None):
    """Keep a public session alive and bound reads even on protocol failures."""
    session_env = environment(tmp_path) if env is None else env
    process = subprocess.Popen(
        workflow_command(root, pr=pr, budget=budget),
        cwd=tmp_path, env=session_env, stdin=subprocess.PIPE,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        encoding="utf-8", start_new_session=os.name != "nt",
    )
    responses = queue.Queue()

    def collect():
        try:
            for line in process.stdout:
                responses.put(line)
        finally:
            responses.put(None)

    reader = threading.Thread(target=collect, daemon=True)
    reader.start()
    try:
        assert receive_response(responses)["status"] == "LOCKED"
        yield process, responses
    finally:
        if process.poll() is None:
            try:
                send_request(process, {"action": "close"})
                process.wait(timeout=3)
            except (OSError, subprocess.TimeoutExpired):
                if os.name == "nt":
                    subprocess.run(
                        [shutil.which("taskkill"), "/PID", str(process.pid), "/T", "/F"],
                        capture_output=True, check=False, timeout=15,
                    )
                else:
                    try:
                        os.killpg(process.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                if process.poll() is None:
                    process.kill()
                process.wait(timeout=15)
        reader.join(timeout=5)
        process.stdin.close()
        process.stdout.close()
        process.stderr.close()


def send_request(process, request):
    process.stdin.write(json.dumps(request) + "\n")
    process.stdin.flush()


def receive_response(responses, timeout=30):
    line = responses.get(timeout=timeout)
    assert line is not None, "workflow exited before returning a JSON response"
    return json.loads(line)


def wait_for_file(path, timeout=30):
    deadline = time.monotonic() + timeout
    while not path.exists() and time.monotonic() < deadline:
        time.sleep(0.02)
    assert path.exists(), f"child did not reach synchronization point: {path}"


def legacy_worktree(root, target, pr, sha):
    """Set up a worktree and ownership marker left by an older skill release."""
    target.parent.mkdir(parents=True, exist_ok=True)
    git(root, "worktree", "add", "--detach", str(target), sha)
    admin = (target / git(target, "rev-parse", "--git-dir")).resolve()
    (admin / "jch-pr-convergence.json").write_text(
        json.dumps({
            "pr": str(pr), "path": str(target.resolve()),
            "created": "2026-01-01T00:00:00+00:00",
        }),
        encoding="utf-8",
    )
    return admin


def gated_command(entered, release):
    return [
        sys.executable, "-B", "-c",
        "import sys, time; from pathlib import Path; "
        f"entered, release = Path({str(entered)!r}), Path({str(release)!r}); "
        "entered.touch(); deadline = time.monotonic() + 25\n"
        "while not release.exists():\n"
        "    if time.monotonic() >= deadline: sys.exit(37)\n"
        "    time.sleep(0.02)\n"
        "print('released')",
    ]


def _git_version():
    executable = shutil.which("git")
    if executable is None:
        return None
    completed = subprocess.run(  # noqa: S603 - absolute executable and fixed argv
        [executable, "--version"], capture_output=True, text=True, check=False
    )
    match = re.search(r"(\d+)\.(\d+)", completed.stdout)
    return (int(match.group(1)), int(match.group(2))) if match else None


@pytest.fixture(scope="session")
def git_version():
    return _git_version()


@pytest.fixture
def require_worktrees(git_version):
    if git_version is not None and git_version < MINIMUM_GIT_VERSION:
        pytest.skip(
            "jch-upstream-pr-convergence needs Git 2.5+ (--git-common-dir, worktrees)"
        )


requires_worktrees = pytest.mark.usefixtures("require_worktrees")


def test_fixture_repository_ignores_inherited_git_paths(tmp_path, monkeypatch):
    inherited_git_dir = tmp_path / "outside.git"
    inherited_index = tmp_path / "outside.index"
    monkeypatch.setenv("GIT_DIR", str(inherited_git_dir))
    monkeypatch.setenv("GIT_INDEX_FILE", str(inherited_index))

    fixture = repository(tmp_path / "repo")

    assert git(fixture, "show", "HEAD:source.txt") == "first"
    assert not inherited_git_dir.exists()
    assert not inherited_index.exists()


@pytest.mark.centos
@requires_worktrees
def test_pr_lock_covers_multiple_commands_and_preserves_file(tmp_path):
    root = repository(tmp_path / "repo")
    # Success budgets include Git probes and Windows job-wrapper startup under
    # the slowtest worker load; deadline behavior has dedicated tests below.
    argv = workflow_command(root)
    with subprocess.Popen(argv, cwd=tmp_path, env=environment(tmp_path),
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, text=True, encoding="utf-8") as process:
        assert json.loads(process.stdout.readline())["status"] == "LOCKED"
        rival = subprocess.run(argv, input='{"action":"close"}\n',
                               cwd=tmp_path, env=environment(tmp_path),
                               capture_output=True, text=True, timeout=30)
        assert rival.returncode == 2
        for text in ("first", "second"):
            request = {"action": "run", "cwd": str(root), "timeout": 30,
                       "argv": [sys.executable, "-B", "-c", f"print({text!r})"]}
            process.stdin.write(json.dumps(request) + "\n")
            process.stdin.flush()
            result = json.loads(process.stdout.readline())
            assert result["status"] == "COMPLETED", result
            assert result["stdout"].strip() == text and result["exit_code"] == 0
        process.stdin.write('{"action":"close"}\n')
        process.stdin.flush()
        assert json.loads(process.stdout.readline())["status"] == "CLOSED"
        assert process.wait(timeout=30) == 0
    assert (root / ".git/jch-pr-convergence.pr-1.write.lock").exists()
    assert (root / ".git/jch-pr-convergence.write.lock").exists()
    again = subprocess.run(argv, input='{"action":"close"}\n', cwd=tmp_path,
                           env=environment(tmp_path), capture_output=True,
                           text=True, timeout=30)
    assert again.returncode == 0


@requires_worktrees
def test_timeout_releases_lock_and_does_not_report_completed(tmp_path):
    root = repository(tmp_path / "repo")
    request = {"action": "run", "cwd": str(root), "timeout": 0.5,
               "argv": [sys.executable, "-B", "-c", "import time; time.sleep(30)"]}
    result = subprocess.run(workflow_command(root),
                            input=json.dumps(request) + "\n", cwd=tmp_path,
                            env=environment(tmp_path), capture_output=True,
                            text=True, timeout=15)
    assert result.returncode == 1
    assert json.loads(result.stdout.splitlines()[-1])["status"] == "TIMEOUT"
    assert git(root, "status", "--porcelain") == ""


@pytest.mark.centos
@requires_worktrees
def test_legacy_ownership_and_stale_push_lease(tmp_path):
    root = repository(tmp_path / "repo")
    remote = tmp_path / "remote.git"
    remote.mkdir()
    git(remote, "init", "--bare")
    git(root, "push", str(remote), "HEAD:refs/heads/pr")
    sha = git(root, "rev-parse", "HEAD")
    target = tmp_path / ".pr-maintenance/repo/pr-1"
    legacy_worktree(root, target, 1, sha)
    requests = [
        {"action": "owned", "cwd": str(root), "timeout": 30,
         "path": str(target), "pr": "1"},
        {"action": "push", "cwd": str(target), "timeout": 60,
         "url": str(remote), "branch": "pr", "expected_sha": "0" * 40,
         "head_sha": sha},
    ]
    result = subprocess.run(workflow_command(root),
                            input="\n".join(map(json.dumps, requests)) + "\n",
                            cwd=tmp_path, env=environment(tmp_path),
                            capture_output=True, text=True, timeout=150)
    assert result.returncode == 2, result.stderr
    values = list(map(json.loads, result.stdout.splitlines()))
    assert [v["status"] for v in values] == ["LOCKED", "OWNED", "AUTO_BLOCKED"]
    assert Path(values[1]["path"]) == target.resolve()
    assert values[1]["dirty"] is False
    assert git(remote, "rev-parse", "refs/heads/pr") == sha
    assert target.is_dir()


@pytest.mark.centos
@requires_worktrees
def test_legacy_worktree_pushes_pinned_commit_to_local_remote(tmp_path):
    root = repository(tmp_path / "repo")
    remote = tmp_path / "remote.git"
    remote.mkdir()
    git(remote, "init", "--bare")
    git(root, "push", str(remote), "HEAD:refs/heads/pr")
    original_remote_sha = git(remote, "rev-parse", "refs/heads/pr")
    original_user_branch = git(root, "symbolic-ref", "HEAD")
    target = tmp_path / ".pr-maintenance/repo/pr-1"
    legacy_worktree(root, target, 1, original_remote_sha)
    commit_argv = [
        shutil.which("git"), "-c", "commit.gpgsign=false", "commit", "-am",
        "Pinned local maintenance",
    ]
    commit = (
        "import subprocess; from pathlib import Path; "
        "Path('source.txt').write_text('maintained fixture\\n', encoding='utf-8'); "
        f"subprocess.run({commit_argv!r}, check=True)"
    )
    with workflow_session(tmp_path, root, 1) as (process, responses):
        send_request(process, {
            "action": "run", "cwd": str(target), "timeout": 30,
            "argv": [sys.executable, "-B", "-c", commit],
        })
        result = receive_response(responses)
        assert result["status"] == "COMPLETED" and result["exit_code"] == 0, result
        pinned_sha = git(target, "rev-parse", "HEAD")
        assert pinned_sha != original_remote_sha
        send_request(process, {
            "action": "push", "cwd": str(target), "timeout": 60,
            "url": str(remote), "branch": "pr", "expected_sha": original_remote_sha,
            "head_sha": pinned_sha,
        })
        result = receive_response(responses)
        assert result["status"] == "COMPLETED" and result["exit_code"] == 0, result
    remote_branch_sha = git(remote, "rev-parse", "refs/heads/pr")
    owned_worktree_sha = git(target, "rev-parse", "HEAD")
    original_user_branch_sha = git(root, "rev-parse", original_user_branch)
    assert remote_branch_sha == owned_worktree_sha == pinned_sha
    assert original_user_branch_sha == original_remote_sha
    assert git(root, "symbolic-ref", "HEAD") == original_user_branch
    assert git(target, "rev-parse", "HEAD^") == original_remote_sha
    assert git(target, "status", "--porcelain") == ""


@pytest.mark.centos
@requires_worktrees
def test_timeout_stops_child_writers_before_releasing_window(tmp_path):
    root = repository(tmp_path / "repo")
    marker = tmp_path / "late-write.txt"
    child = f"import time; from pathlib import Path; time.sleep(2); Path({str(marker)!r}).write_text('late')"
    parent = f"import subprocess, sys, time; subprocess.Popen([sys.executable, '-B', '-c', {child!r}]); time.sleep(30)"
    request = {"action": "run", "cwd": str(root), "timeout": 1,
               "argv": [sys.executable, "-B", "-c", parent]}
    result = subprocess.run(workflow_command(root),
                            input=json.dumps(request) + "\n", cwd=tmp_path,
                            env=environment(tmp_path), capture_output=True,
                            text=True, timeout=15)
    assert result.returncode == 1, result.stdout + result.stderr
    assert json.loads(result.stdout.splitlines()[-1])["status"] == "TIMEOUT"
    time.sleep(2)
    assert not marker.exists()


@requires_worktrees
@pytest.mark.parametrize("payload", [b"{invalid}\n", b"\xff\n"])
def test_malformed_input_blocks_promptly_and_releases_lock(tmp_path, payload):
    root = repository(tmp_path / "repo")
    argv = workflow_command(root, budget=30)
    result = subprocess.run(argv, input=payload, cwd=tmp_path,
                            env=environment(tmp_path), capture_output=True,
                            timeout=10)
    assert result.returncode == 2, result.stdout + result.stderr
    values = list(map(json.loads, result.stdout.decode("utf-8").splitlines()))
    assert [value["status"] for value in values] == ["LOCKED", "AUTO_BLOCKED"]
    assert values[-1]["error"]
    assert b"Traceback" not in result.stderr
    again = subprocess.run(argv, input=b'{"action":"close"}\n', cwd=tmp_path,
                           env=environment(tmp_path), capture_output=True,
                           timeout=10)
    assert again.returncode == 0, again.stdout + again.stderr


@requires_worktrees
def test_missing_command_reports_result_and_keeps_session_alive(tmp_path):
    root = repository(tmp_path / "repo")
    missing = "jch-missing-tool-7f3a"
    with workflow_session(tmp_path, root, 1) as (process, responses):
        send_request(process, {
            "action": "run", "cwd": str(root), "timeout": 30,
            "argv": [missing],
        })
        result = receive_response(responses)
        assert result["status"] == "COMPLETED", result
        assert result["exit_code"] == 127
        assert missing in result["stderr"]
        assert result["stdout"] == ""
        send_request(process, {
            "action": "run", "cwd": str(root), "timeout": 30,
            "argv": [sys.executable, "-B", "-c", "print('still-alive')"],
        })
        result = receive_response(responses)
        assert result["status"] == "COMPLETED", result
        assert result["exit_code"] == 0
        assert result["stdout"].strip() == "still-alive"


@requires_worktrees
def test_popen_missing_command_returns_result_and_keeps_session_alive(tmp_path):
    root = repository(tmp_path / "repo")
    marker = "jch-popen-missing-boundary"
    override = tmp_path / "popen-override"
    override.mkdir()
    (override / "sitecustomize.py").write_text(
        "import subprocess, sys\n"
        "from pathlib import Path\n"
        "if Path(sys.argv[0]).name == 'workflow_impl.py':\n"
        "    original_init = subprocess.Popen.__init__\n"
        "    def launch(process, command, *args, **kwargs):\n"
        f"        if {marker!r} in command:\n"
        f"            raise FileNotFoundError(2, {marker!r}, str(command[0]))\n"
        "        return original_init(process, command, *args, **kwargs)\n"
        "    subprocess.Popen.__init__ = launch\n",
        encoding="utf-8",
    )
    env = environment(tmp_path)
    env["PYTHONPATH"] = str(override)
    with workflow_session(tmp_path, root, 1, env=env) as (process, responses):
        send_request(process, {
            "action": "run", "cwd": str(root), "timeout": 30,
            "argv": [sys.executable, "-B", "-c", "pass", marker],
        })
        result = receive_response(responses)
        assert result["status"] == "COMPLETED", result
        assert result["exit_code"] == 127
        assert marker in result["stderr"]
        assert result["stdout"] == ""
        send_request(process, {
            "action": "run", "cwd": str(root), "timeout": 30,
            "argv": [sys.executable, "-B", "-c", "print('after-popen-failure')"],
        })
        result = receive_response(responses)
        assert result["status"] == "COMPLETED", result
        assert result["exit_code"] == 0
        assert result["stdout"].strip() == "after-popen-failure"


def test_missing_command_boundary_does_not_swallow_missing_cwd(tmp_path):
    scripts = Path(command(SKILL)[-1]).parent
    missing_cwd = tmp_path / "missing-cwd"
    harness = (
        "import os, sys\n"
        "from pathlib import Path\n"
        f"sys.path.insert(0, {str(scripts)!r})\n"
        "from jch_common import processes\n"
        "cwd_error = NotADirectoryError if os.name == 'nt' else FileNotFoundError\n"
        "for argv, error_type in (\n"
        "    ([sys.executable, '-c', 'pass'], cwd_error),\n"
        "    (['jch-missing-command-with-missing-cwd'], FileNotFoundError),\n"
        "):\n"
        "    try:\n"
        f"        processes.run(argv, Path({str(missing_cwd)!r}), 5, missing_command_result=True)\n"
        "    except error_type:\n"
        "        continue\n"
        "    except BaseException as error:\n"
        "        raise SystemExit(f'WRONG-ERROR {type(error).__name__}: {error}')\n"
        "    raise SystemExit('SWALLOWED')\n"
        "print('RAISED')\n"
    )
    result = subprocess.run(
        [sys.executable, "-B", "-c", harness],
        cwd=tmp_path, env=environment(tmp_path), capture_output=True,
        text=True, encoding="utf-8", timeout=15,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert result.stdout.strip() == "RAISED"


@pytest.mark.centos
def test_old_git_blocks_before_any_write(tmp_path, git_version):
    if git_version is None or git_version >= MINIMUM_GIT_VERSION:
        pytest.skip("Requires the actual pre-2.5 Git baseline")
    root = tmp_path / "repo"
    root.mkdir()
    result = subprocess.run(workflow_command(root),
                            input='{"action":"close"}\n', cwd=tmp_path,
                            env=environment(tmp_path), capture_output=True,
                            text=True, encoding="utf-8", timeout=10)
    assert result.returncode == 2, result.stdout + result.stderr
    value = json.loads(result.stdout)
    assert value["status"] == "AUTO_BLOCKED"
    assert value["error"]
    assert list(root.iterdir()) == []


@requires_worktrees
def test_idle_budget_exhaustion_reports_reason(tmp_path):
    root = repository(tmp_path / "repo")
    argv = workflow_command(root, budget=5)
    with subprocess.Popen(argv, cwd=tmp_path, env=environment(tmp_path),
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, text=True, encoding="utf-8") as process:
        assert json.loads(process.stdout.readline())["status"] == "LOCKED"
        assert process.wait(timeout=10) == 2
        value = json.loads(process.stdout.readline())
        assert value["status"] == "AUTO_BLOCKED"
        assert value["error"]


@requires_worktrees
def test_owned_rejects_marker_worktree_attached_to_user_branch(tmp_path):
    root = repository(tmp_path / "repo")
    sha = git(root, "rev-parse", "HEAD")
    target = tmp_path / ".pr-maintenance/repo/pr-1"
    legacy_worktree(root, target, 1, sha)
    git(target, "checkout", "-b", "user-work")
    request = {
        "action": "owned", "cwd": str(root), "timeout": 30,
        "path": str(target), "pr": "1",
    }
    result = subprocess.run(
        workflow_command(root),
        input=json.dumps(request) + "\n", cwd=tmp_path,
        env=environment(tmp_path), capture_output=True, text=True,
        encoding="utf-8", timeout=45,
    )
    assert result.returncode == 2, result.stdout + result.stderr
    values = list(map(json.loads, result.stdout.splitlines()))
    assert [value["status"] for value in values] == ["LOCKED", "AUTO_BLOCKED"]
    assert values[-1]["error"]
    assert git(target, "symbolic-ref", "HEAD") == "refs/heads/user-work"
    assert git(target, "rev-parse", "HEAD") == sha
    assert target.is_dir()
    again = subprocess.run(
        workflow_command(root), input='{"action":"close"}\n',
        cwd=tmp_path, env=environment(tmp_path), capture_output=True, text=True,
        encoding="utf-8", timeout=30,
    )
    assert again.returncode == 0, again.stdout + again.stderr


@requires_worktrees
def test_oversized_integer_timeout_blocks_without_executing_command(tmp_path):
    root = repository(tmp_path / "repo")
    marker = tmp_path / "should-not-exist"
    request = {
        "action": "run", "cwd": str(root), "timeout": 10 ** 400,
        "argv": [
            sys.executable, "-B", "-c",
            f"from pathlib import Path; Path({str(marker)!r}).touch()",
        ],
    }
    result = subprocess.run(
        workflow_command(root),
        input=json.dumps(request) + "\n", cwd=tmp_path,
        env=environment(tmp_path), capture_output=True, text=True,
        encoding="utf-8", timeout=10,
    )
    assert result.returncode == 2, result.stdout + result.stderr
    values = list(map(json.loads, result.stdout.splitlines()))
    assert [value["status"] for value in values] == ["LOCKED", "AUTO_BLOCKED"]
    assert values[-1]["error"]
    assert "Traceback" not in result.stderr
    assert not marker.exists()


@requires_worktrees
def test_git_query_timeout_reports_evidence_and_releases_lock(tmp_path):
    root = repository(tmp_path / "repo")
    real_git = shutil.which("git")
    shim_dir = tmp_path / "programs"
    shim_dir.mkdir()
    query_enabled = tmp_path / "query-enabled"
    code = (
        "import sys, time; print('query stdout', flush=True); "
        "print('query stderr', file=sys.stderr, flush=True); time.sleep(30)"
    )
    if os.name == "nt":
        shim = shim_dir / "git.cmd"
        shim.write_text(
            '@echo off\n'
            f'if exist "{query_enabled}" if "%~1"=="rev-parse" if "%~2"=="--show-toplevel" (\n'
            f'  "{sys.executable}" -B -c "{code}"\n'
            '  exit /b\n'
            ')\n'
            f'"{real_git}" %*\n',
            encoding="utf-8",
        )
    else:
        shim = shim_dir / "git"
        shim.write_text(
            '#!/bin/sh\n'
            f'if [ -f {shlex.quote(str(query_enabled))} ] && [ "$1" = rev-parse ] && [ "$2" = --show-toplevel ]; then\n'
            f'  exec {shlex.quote(sys.executable)} -B -c {shlex.quote(code)}\n'
            'fi\n'
            f'exec {shlex.quote(real_git)} "$@"\n',
            encoding="utf-8",
        )
        shim.chmod(0o700)
    shim_environment = environment(tmp_path)
    shim_environment["PATH"] = str(shim_dir) + os.pathsep + shim_environment["PATH"]
    request = {
        "action": "run", "cwd": str(root), "timeout": 2,
        "argv": [sys.executable, "-B", "-c", "print('must not execute')"],
    }
    argv = workflow_command(root)
    with subprocess.Popen(
        argv, cwd=tmp_path, env=shim_environment, stdin=subprocess.PIPE,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        encoding="utf-8", start_new_session=os.name != "nt",
    ) as process:
        try:
            # Startup Git probes are outside the request's query deadline.
            ready = json.loads(process.stdout.readline())
            assert ready["status"] == "LOCKED", ready
            query_enabled.touch()
            stdout, stderr = process.communicate(json.dumps(request) + "\n", timeout=15)
            assert process.returncode == 1, stdout + stderr
            values = [ready, *map(json.loads, stdout.splitlines())]
            assert [value["status"] for value in values] == ["LOCKED", "TIMEOUT"]
            assert values[-1]["stdout"].strip() == "query stdout"
            assert values[-1]["stderr"].strip() == "query stderr"
            assert values[-1]["error"]
            assert "must not execute" not in stdout
            assert "Traceback" not in stderr
        finally:
            # The public launcher delegates to another process. Reap its whole
            # owned tree on fixture/assertion failure, not just the launcher.
            try:
                if os.name == "nt":
                    if process.poll() is None:
                        subprocess.run(
                            ["taskkill", "/PID", str(process.pid), "/T", "/F"],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            check=False, timeout=15,
                        )
                else:
                    try:
                        os.killpg(process.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
            finally:
                if process.poll() is None:
                    process.kill()
                process.wait(timeout=15)
    again = subprocess.run(
        argv, input='{"action":"close"}\n', cwd=tmp_path,
        env=environment(tmp_path), capture_output=True, text=True,
        encoding="utf-8", timeout=10,
    )
    assert again.returncode == 0, again.stdout + again.stderr


@pytest.mark.centos
@requires_worktrees
@pytest.mark.parametrize("lookup", ["relative-command", "relative-path-entry"])
def test_run_resolves_executable_from_requested_worktree(tmp_path, lookup):
    root = repository(tmp_path / "repo")
    tools = root / "tools"
    tools.mkdir()
    name = "selected.cmd" if os.name == "nt" else "selected"
    selected = tools / name
    selected.write_text(
        "@echo requested-worktree\n" if os.name == "nt"
        else "#!/bin/sh\nprintf 'requested-worktree\\n'\n",
        encoding="utf-8",
    )
    selected.chmod(0o700)
    env = environment(tmp_path)
    if lookup == "relative-path-entry":
        env["PATH"] = "tools" + os.pathsep + env["PATH"]
        executable = name
    else:
        executable = str(selected.relative_to(root))
    request = {"action": "run", "cwd": str(root), "timeout": 30,
               "argv": [executable]}
    result = subprocess.run(
        workflow_command(root, budget=60),
        input=json.dumps(request) + "\n", cwd=tmp_path, env=env,
        capture_output=True, text=True, encoding="utf-8", timeout=60,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    value = json.loads(result.stdout.splitlines()[1])
    assert value["status"] == "COMPLETED"
    assert value["exit_code"] == 0
    assert value["stdout"].strip() == "requested-worktree"


@pytest.mark.centos
@requires_worktrees
@pytest.mark.skipif(os.name == "nt", reason="POSIX venv symlink invocation identity")
def test_run_preserves_absolute_venv_interpreter_identity(tmp_path):
    root = repository(tmp_path / "repo")
    virtualenv = tmp_path / "venv"
    venv.EnvBuilder(with_pip=False, symlinks=True).create(virtualenv)
    python = virtualenv / "bin/python"
    assert python.is_symlink()
    request = {
        "action": "run", "cwd": str(root), "timeout": 30,
        "argv": [str(python), "-B", "-c",
                 "import json, sys; print(json.dumps([sys.executable, sys.prefix]))"],
    }
    result = subprocess.run(
        workflow_command(root, budget=60),
        input=json.dumps(request) + "\n", cwd=tmp_path, env=environment(tmp_path),
        capture_output=True, text=True, encoding="utf-8", timeout=60,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    value = json.loads(result.stdout.splitlines()[1])
    assert value["status"] == "COMPLETED" and value["exit_code"] == 0
    assert json.loads(value["stdout"]) == [str(python), str(virtualenv)]


def _conflicting_rebase_repo(tmp_path):
    """Build the owned-conflicting-rebase fixture shared by both recovery tests.

    The repository needs two detached commits whose ``source.txt`` edits
    conflict, so rebasing the feature commit onto the upstream commit inside an
    owned worktree stops with a non-zero exit code and leaves a real rebase
    state directory behind.
    """
    root = repository(tmp_path / "repo")
    base = git(root, "rev-parse", "HEAD")
    (root / "source.txt").write_text("feature\n", encoding="utf-8")
    git(root, "commit", "-am", "Feature")
    feature = git(root, "rev-parse", "HEAD")
    git(root, "checkout", "--detach", base)
    (root / "source.txt").write_text("upstream\n", encoding="utf-8")
    git(root, "commit", "-am", "Upstream")
    upstream = git(root, "rev-parse", "HEAD")
    return root, feature, upstream


@pytest.mark.centos
@requires_worktrees
@pytest.mark.parametrize("ending", ["command-timeout", "idle-timeout", "abort-failure"])
def test_owned_conflicting_rebase_recovers_before_window_unlocks(tmp_path, ending):
    root, feature, upstream = _conflicting_rebase_repo(tmp_path)
    target = tmp_path / ".pr-maintenance/repo/pr-1"
    legacy_worktree(root, target, 1, feature)
    env = environment(tmp_path)
    if ending == "abort-failure":
        programs = tmp_path / "programs"
        programs.mkdir()
        real_git = shutil.which("git")
        shim = programs / ("git.cmd" if os.name == "nt" else "git")
        shim.write_text(
            '@echo off\n'
            'if "%~1"=="rebase" if "%~2"=="--abort" (\n'
            '  echo recovery-refused 1>&2\n  exit /b 37\n)\n'
            f'"{real_git}" %*\n'
            if os.name == "nt" else
            '#!/bin/sh\n'
            'if [ "$1" = rebase ] && [ "$2" = --abort ]; then\n'
            '  echo recovery-refused >&2\n  exit 37\nfi\n'
            f'exec {shlex.quote(real_git)} "$@"\n',
            encoding="utf-8",
        )
        shim.chmod(0o700)
        env["PATH"] = str(programs) + os.pathsep + env["PATH"]
    if ending == "idle-timeout":
        # Control only the standard-library clock/output boundary in the deployed
        # CLI process. Recovery still has only the original budget's reserved
        # 24 seconds after logical idle expiry.
        clock = tmp_path / "clock"
        clock.mkdir()
        # The CLI child only records what it observed; the parent test owns
        # every assertion, so a failure names the observed fact instead of
        # leaving a traceback inside the child's captured output.
        rebase_observation = tmp_path / "conflicting-rebase.json"
        lock_observation = tmp_path / "recovery-lock-probe.json"
        intercepted_observation = tmp_path / "intercepted-stdout.jsonl"
        (clock / "sitecustomize.py").write_text(
            # Import wait implementations before changing time.monotonic: their
            # captured clock aliases must retain real subprocess/control bounds.
            "import json, subprocess, sys, threading, time\n"
            "from pathlib import Path\n"
            "if Path(sys.argv[0]).name == 'workflow_impl.py':\n"
            "    real_clock = time.monotonic\n"
            "    started = real_clock()\n"
            "    expired_at = None\n"
            "    def clock():\n"
            "        if expired_at is None:\n"
            "            return started\n"
            "        return started + 96.1 + real_clock() - expired_at\n"
            f"    rebase_observation = Path({str(rebase_observation)!r})\n"
            f"    lock_observation = Path({str(lock_observation)!r})\n"
            f"    intercepted_observation = Path({str(intercepted_observation)!r})\n"
            "    def record(path, value):\n"
            "        pending = path.with_name(path.name + '.partial')\n"
            "        pending.write_text(json.dumps(value), encoding='utf-8')\n"
            "        pending.replace(path)\n"
            "    class Output:\n"
            "        def __init__(self, stream):\n"
            "            self.stream = stream\n"
            "        def __getattr__(self, name):\n"
            "            return getattr(self.stream, name)\n"
            "        def write(self, text):\n"
            "            global expired_at\n"
            "            # Only the original 120-second session owns this log;\n"
            "            # the rival probe inherits PYTHONPATH but uses 30 seconds.\n"
            "            if text.startswith('{') and sys.argv[sys.argv.index('--budget') + 1] == '120':\n"
            "                with intercepted_observation.open('a', encoding='utf-8') as sink:\n"
            "                    _ = sink.write(text + '\\n')\n"
            "                value = json.loads(text)\n"
            "                if value.get('status') == 'COMPLETED' and value.get('exit_code'):\n"
            f"                    target = Path({str(target)!r})\n"
            "                    admin = (target / (target / '.git').read_text(encoding='utf-8').strip().split(': ', 1)[1]).resolve()\n"
            "                    record(rebase_observation, {\n"
            "                        'admin_dir': str(admin),\n"
            "                        'rebase_state_present': any(\n"
            "                            (admin / name).exists()\n"
            "                            for name in ('rebase-merge', 'rebase-apply')\n"
            "                        ),\n"
            "                    })\n"
            "                    expired_at = real_clock()\n"
            "                if value.get('status') == 'RECOVERED':\n"
            f"                    rival = subprocess.run({workflow_command(root, budget=30)!r}, input='{{\"action\":\"close\"}}\\n', capture_output=True, text=True, timeout=15)\n"
            "                    statuses = []\n"
            "                    for line in rival.stdout.splitlines():\n"
            "                        try:\n"
            "                            statuses.append(json.loads(line)['status'])\n"
            "                        except (ValueError, KeyError, TypeError):\n"
            "                            statuses.append(None)\n"
            "                    record(lock_observation, {\n"
            "                        'returncode': rival.returncode,\n"
            "                        'statuses': statuses,\n"
            "                        'stdout': rival.stdout,\n"
            "                        'stderr': rival.stderr,\n"
            "                    })\n"
            "            return self.stream.write(text)\n"
            "    sys.stdout = Output(sys.stdout)\n"
            "    time.monotonic = clock\n",
            encoding="utf-8",
        )
        env["PYTHONPATH"] = str(clock)
    argv = workflow_command(root)
    received = []
    with subprocess.Popen(
        argv, cwd=tmp_path, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        stderr=subprocess.PIPE, text=True, encoding="utf-8",
    ) as process:
        locked = json.loads(process.stdout.readline())
        received.append(locked)
        assert locked["status"] == "LOCKED"
        send_request(process, {
            "action": "run", "cwd": str(target), "timeout": 30,
            "argv": ["git", "rebase", upstream],
        })
        value = json.loads(process.stdout.readline())
        received.append(value)
        assert value["status"] == "COMPLETED", value
        assert value["exit_code"] != 0
        if ending == "idle-timeout":
            # Recorded before advancing the clock: recovery can already have
            # finished by the time this reader receives the public result.
            assert rebase_observation.is_file(), (
                "the CLI must observe the owned conflicting rebase before the "
                "idle timeout fires"
            )
            rebase_fact = json.loads(rebase_observation.read_text(encoding="utf-8"))
            assert rebase_fact["rebase_state_present"] is True, rebase_fact
            admin = Path(rebase_fact["admin_dir"])
        else:
            admin = (target / git(target, "rev-parse", "--git-dir")).resolve()
            assert (admin / "rebase-merge").exists() or (admin / "rebase-apply").exists()
        if ending != "idle-timeout":
            request = {
                "action": "run", "cwd": str(target), "timeout": 2,
                "argv": [sys.executable, "-B", "-c", "import time; time.sleep(60)"],
            }
            process.stdin.write(json.dumps(request) + "\n")
            process.stdin.flush()
        process.wait(timeout=45)
        values = [json.loads(line) for line in process.stdout]
        received.extend(values)
        stderr = process.stderr.read()
    if ending == "abort-failure":
        assert process.returncode == 2, values
        failure = next(v for v in values if v["status"] == "RECOVERY_FAILED")
        assert failure["exit_code"] == 37
        assert "recovery-refused" in failure["stderr"]
        assert values[-1]["status"] == "AUTO_BLOCKED"
        assert "recovery failed" in values[-1]["error"]
        assert (admin / "rebase-merge").exists() or (admin / "rebase-apply").exists()
    else:
        assert process.returncode == (2 if ending == "idle-timeout" else 1), (values, stderr)
        if ending == "idle-timeout":
            assert [v["status"] for v in values] == ["RECOVERED", "AUTO_BLOCKED"], values
            # The intercepting wrapper must pass the CLI's own stdout through
            # unchanged: what it recorded is exactly what this process received.
            assert intercepted_observation.is_file(), (
                "the stdout wrapper recorded no public record at all"
            )
            intercepted = [
                json.loads(line)
                for line in intercepted_observation.read_text(
                    encoding="utf-8"
                ).splitlines()
            ]
            assert intercepted == received, (intercepted, received)
            # Rival probe issued while recovery still held the write window: its
            # observation was recorded in the child, its verdict is decided here.
            assert lock_observation.is_file(), (
                "recovery must finish inside the locked window"
            )
            lock_fact = json.loads(lock_observation.read_text(encoding="utf-8"))
            assert lock_fact["returncode"] == 2, lock_fact
            assert lock_fact["statuses"] == ["AUTO_BLOCKED"], lock_fact
        else:
            assert [v["status"] for v in values] == ["TIMEOUT", "RECOVERED"], values
        assert any(v["status"] == "RECOVERED" for v in values), values
        assert not (admin / "rebase-merge").exists()
        assert not (admin / "rebase-apply").exists()
        assert git(target, "rev-parse", "HEAD") == feature
        assert git(target, "status", "--porcelain") == ""
    again = subprocess.run(
        workflow_command(root), input='{"action":"close"}\n',
        cwd=tmp_path, env=environment(tmp_path), capture_output=True,
        text=True, encoding="utf-8", timeout=30,
    )
    assert again.returncode == 0, again.stdout + again.stderr


@pytest.mark.centos
@requires_worktrees
@pytest.mark.parametrize("ownership", [
    "user-worktree", "preexisting-owned-rebase", "other-pr-owned-rebase",
])
def test_timeout_preserves_rebases_not_started_in_owned_session(tmp_path, ownership):
    root, feature, upstream = _conflicting_rebase_repo(tmp_path)
    if ownership != "user-worktree":
        owner = 2 if ownership == "other-pr-owned-rebase" else 1
        target = tmp_path / f".pr-maintenance/repo/pr-{owner}"
        legacy_worktree(root, target, owner, feature)
    else:
        target = tmp_path / "user-worktree"
        git(root, "worktree", "add", "--detach", str(target), feature)
    conflict = subprocess.run(
        [shutil.which("git"), "rebase", upstream], cwd=target,
        env=environment(tmp_path), capture_output=True, text=True, timeout=30,
    )
    assert conflict.returncode != 0
    admin = (target / git(target, "rev-parse", "--git-dir")).resolve()
    before = (target / "source.txt").read_bytes()
    request = {
        "action": "run", "cwd": str(target), "timeout": 2,
        "argv": [sys.executable, "-B", "-c", "import time; time.sleep(60)"],
    }
    result = subprocess.run(
        workflow_command(root),
        input=json.dumps(request) + "\n", cwd=tmp_path, env=environment(tmp_path),
        capture_output=True, text=True, encoding="utf-8", timeout=30,
    )
    expected_code = 1 if ownership == "preexisting-owned-rebase" else 2
    expected_status = "TIMEOUT" if ownership == "preexisting-owned-rebase" else "AUTO_BLOCKED"
    assert result.returncode == expected_code, result.stdout + result.stderr
    values = [json.loads(line) for line in result.stdout.splitlines()]
    assert [value["status"] for value in values] == ["LOCKED", expected_status]
    assert (target / "source.txt").read_bytes() == before
    assert (admin / "rebase-merge").exists() or (admin / "rebase-apply").exists()


@pytest.mark.centos
@requires_worktrees
def test_different_pr_workers_repair_rebase_and_push_concurrently(tmp_path):
    root = repository(tmp_path / "repo")
    original_sha = git(root, "rev-parse", "HEAD")
    original_branch = git(root, "symbolic-ref", "HEAD")
    original_source = (root / "source.txt").read_bytes()
    upstream_fixture = tmp_path / "upstream-fixture"
    git(root, "worktree", "add", "--detach", str(upstream_fixture), original_sha)
    (upstream_fixture / "upstream.txt").write_text("new upstream\n", encoding="utf-8")
    git(upstream_fixture, "add", "upstream.txt")
    git(upstream_fixture, "commit", "-m", "Upstream addition")
    upstream = git(upstream_fixture, "rev-parse", "HEAD")
    # Git 2.5-2.16 has worktree add but not worktree remove (2.17): clean up
    # the fixture worktree and its administrative record directly.
    upstream_admin = (
        upstream_fixture
        / git(upstream_fixture, "rev-parse", "--git-dir")
    ).resolve()
    shutil.rmtree(upstream_fixture)
    shutil.rmtree(upstream_admin)
    remote = tmp_path / "remote.git"
    remote.mkdir()
    git(remote, "init", "--bare")
    for pr in (1, 2):
        git(root, "push", str(remote), f"HEAD:refs/heads/pr-{pr}")
    targets = [tmp_path / f".pr-maintenance/repo/pr-{pr}" for pr in (1, 2)]
    for pr, target in enumerate(targets, 1):
        legacy_worktree(root, target, pr, original_sha)
    rendezvous = [tmp_path / f"repair-{pr}.ready" for pr in (1, 2)]
    with workflow_session(tmp_path, root, 1) as first, \
            workflow_session(tmp_path, root, 2) as second:
        sessions = [first, second]
        # A sequential/global writer cannot pass: each live repair waits until
        # the other worktree's command has actually started, not just its session.
        for pr, (process, _responses), target, entered in zip(
            (1, 2), sessions, targets, rendezvous,
        ):
            code = (
                "import subprocess, sys, time; from pathlib import Path; "
                f"Path({str(entered)!r}).touch(); "
                "deadline = time.monotonic() + 20\n"
                f"while not all(Path(p).exists() for p in {[str(p) for p in rendezvous]!r}):\n"
                "    if time.monotonic() >= deadline: sys.exit(37)\n"
                "    time.sleep(0.02)\n"
                f"Path('source.txt').write_text('repair PR {pr}\\n', encoding='utf-8')\n"
                f"subprocess.run({[shutil.which('git'), '-c', 'commit.gpgsign=false', 'commit', '-am', f'Repair PR {pr}']!r}, check=True)\n"
            )
            send_request(process, {
                "action": "run", "cwd": str(target), "timeout": 30,
                "argv": [sys.executable, "-B", "-c", code],
            })
        for _process, responses in sessions:
            result = receive_response(responses)
            assert result["status"] == "COMPLETED", result
            assert result["exit_code"] == 0, result
        for (process, _responses), target in zip(sessions, targets):
            send_request(process, {
                "action": "run", "cwd": str(target), "timeout": 30,
                "argv": ["git", "rebase", upstream],
            })
        for _process, responses in sessions:
            result = receive_response(responses)
            assert result["status"] == "COMPLETED", result
            assert result["exit_code"] == 0, result
        for pr, (process, _responses), target in zip((1, 2), sessions, targets):
            repaired = git(target, "rev-parse", "HEAD")
            send_request(process, {
                "action": "push", "cwd": str(target), "timeout": 30,
                "url": str(remote), "branch": f"pr-{pr}",
                "expected_sha": original_sha, "head_sha": repaired,
            })
        for _process, responses in sessions:
            result = receive_response(responses)
            assert result["status"] == "COMPLETED", result
            assert result["exit_code"] == 0, result
        for pr, target in zip((1, 2), targets):
            repaired = git(target, "rev-parse", "HEAD")
            assert repaired != original_sha
            assert git(remote, "rev-parse", f"refs/heads/pr-{pr}") == repaired
            assert git(target, "status", "--porcelain") == ""
            assert git(target, "rev-parse", "HEAD^") == upstream
            assert (target / "upstream.txt").read_text(encoding="utf-8") == "new upstream\n"
        assert all((root / f".git/jch-pr-convergence.pr-{pr}.write.lock").is_file()
                   for pr in (1, 2))
    assert git(root, "rev-parse", "HEAD") == original_sha
    assert git(root, "symbolic-ref", "HEAD") == original_branch
    assert (root / "source.txt").read_bytes() == original_source
    assert git(root, "status", "--porcelain") == ""


@pytest.mark.centos
@requires_worktrees
def test_shared_metadata_queues_but_owned_local_commands_do_not(tmp_path):
    root = repository(tmp_path / "repo")
    sha = git(root, "rev-parse", "HEAD")
    target = tmp_path / ".pr-maintenance/repo/pr-2"
    legacy_worktree(root, target, 2, sha)
    entered, release = tmp_path / "root-entered", tmp_path / "root-release"
    shared_ran = tmp_path / "shared-ran"
    with workflow_session(tmp_path, root, 1) as first, \
            workflow_session(tmp_path, root, 2) as second:
        first_process, first_responses = first
        second_process, second_responses = second
        send_request(first_process, {
            "action": "run", "cwd": str(root), "timeout": 30,
            "argv": gated_command(entered, release),
        })
        try:
            wait_for_file(entered)
            send_request(second_process, {
                "action": "run", "cwd": str(target), "timeout": 15,
                "argv": [sys.executable, "-B", "-c", "print('owned-local')"],
            })
            local = receive_response(second_responses, timeout=20)
            assert local["status"] == "COMPLETED", local
            assert local["exit_code"] == 0
            assert local["stdout"].strip() == "owned-local"
            assert not release.exists()
            with pytest.raises(queue.Empty):
                first_responses.get(timeout=0.2)
            send_request(second_process, {
                "action": "run", "cwd": str(root), "timeout": 30,
                "argv": [
                    sys.executable, "-B", "-c",
                    "from pathlib import Path; "
                    f"Path({str(shared_ran)!r}).touch(); print('shared')",
                ],
            })
            with pytest.raises(queue.Empty):
                second_responses.get(timeout=0.5)
            assert not shared_ran.exists()
        finally:
            release.touch()
        first_result = receive_response(first_responses)
        assert first_result["status"] == "COMPLETED", first_result
        assert first_result["exit_code"] == 0, first_result
        queued = receive_response(second_responses)
        assert queued["status"] == "COMPLETED", queued
        assert queued["exit_code"] == 0, queued
        assert shared_ran.is_file()
        assert (root / ".git/jch-pr-convergence.write.lock").is_file()


@requires_worktrees
@pytest.mark.parametrize("deadline", ["request", "session"])
def test_shared_metadata_wait_consumes_existing_deadline(tmp_path, deadline):
    root = repository(tmp_path / "repo")
    entered, release = tmp_path / "root-entered", tmp_path / "root-release"
    forbidden = tmp_path / "must-not-run"
    budget = 120 if deadline == "request" else 8
    timeout = 0.5 if deadline == "request" else 30
    with workflow_session(tmp_path, root, 1) as first:
        process, responses = first
        send_request(process, {
            "action": "run", "cwd": str(root), "timeout": 30,
            "argv": gated_command(entered, release),
        })
        try:
            wait_for_file(entered)
            with workflow_session(tmp_path, root, 2, budget=budget) as second:
                queued_process, queued_responses = second
                started = time.monotonic()
                send_request(queued_process, {
                    "action": "run", "cwd": str(root), "timeout": timeout,
                    "argv": [
                        sys.executable, "-B", "-c",
                        f"from pathlib import Path; Path({str(forbidden)!r}).touch()",
                    ],
                })
                result = receive_response(queued_responses, timeout=15)
                assert result["status"] == "TIMEOUT", result
                assert queued_process.wait(timeout=5) == 1
                assert time.monotonic() - started < (10 if deadline == "request" else 13)
                assert not forbidden.exists()
            # The PR lock is released even though the sibling still holds the
            # metadata lock. Startup/idle/close must not wait for metadata.
            with workflow_session(tmp_path, root, 2, budget=30):
                assert not release.exists()
        finally:
            release.touch()
        result = receive_response(responses)
        assert result["status"] == "COMPLETED", result
        assert result["exit_code"] == 0, result
    assert not forbidden.exists()


@requires_worktrees
def test_linked_worktree_cannot_start_an_independent_session(tmp_path):
    root = repository(tmp_path / "repo")
    sha = git(root, "rev-parse", "HEAD")
    target = tmp_path / ".pr-maintenance/repo/pr-1"
    legacy_worktree(root, target, 1, sha)
    with workflow_session(tmp_path, root, 1):
        rival = subprocess.run(
            workflow_command(target, pr=2, budget=30),
            input='{"action":"close"}\n', cwd=tmp_path, env=environment(tmp_path),
            capture_output=True, text=True, encoding="utf-8", timeout=15,
        )
        assert rival.returncode == 2, rival.stdout + rival.stderr
        values = [json.loads(line) for line in rival.stdout.splitlines()]
        assert [value["status"] for value in values] == ["AUTO_BLOCKED"]
        assert "main repository" in values[0]["error"]
        assert not (root / ".git/jch-pr-convergence.pr-2.write.lock").exists()


@pytest.mark.parametrize("invalid", [
    "missing-pr", "zero-pr", "negative-pr", "fractional-pr", "text-pr",
    "missing-budget", "zero-budget", "negative-budget", "nan-budget",
    "infinite-budget", "relative-repo",
])
def test_invalid_session_cli_is_rejected_before_writes(tmp_path, invalid):
    root = tmp_path / "must-not-be-created"
    repo, pr, budget = str(root), "1", "120"
    overrides = {
        "zero-pr": "0", "negative-pr": "-1", "fractional-pr": "1.5", "text-pr": "abc",
    }
    pr = overrides.get(invalid, pr)
    budget = {
        "zero-budget": "0", "negative-budget": "-1", "nan-budget": "nan",
        "infinite-budget": "inf",
    }.get(invalid, budget)
    if invalid == "relative-repo":
        repo = "must-not-be-created"
    arguments = ["--repo", repo]
    if invalid != "missing-pr":
        arguments.extend(["--pr", pr])
    if invalid != "missing-budget":
        arguments.extend(["--budget", budget])
    result = subprocess.run(
        command(SKILL) + arguments, input='{"action":"close"}\n',
        cwd=tmp_path, env=environment(tmp_path), capture_output=True,
        text=True, encoding="utf-8", timeout=15,
    )
    assert result.returncode == 2
    assert result.stdout == ""
    assert "usage:" in result.stderr.lower()
    assert not root.exists()


@requires_worktrees
@pytest.mark.parametrize("requested_pr", ["0", "2"])
def test_ownership_request_pr_must_match_session(tmp_path, requested_pr):
    root = repository(tmp_path / "repo")
    sha = git(root, "rev-parse", "HEAD")
    target = tmp_path / ".pr-maintenance/repo/pr-1"
    legacy_worktree(root, target, 1, sha)
    request = {
        "action": "owned", "cwd": str(root), "timeout": 30,
        "path": str(target), "pr": requested_pr,
    }
    result = subprocess.run(
        workflow_command(root), input=json.dumps(request) + "\n",
        cwd=tmp_path, env=environment(tmp_path), capture_output=True,
        text=True, encoding="utf-8", timeout=45,
    )
    assert result.returncode == 2, result.stdout + result.stderr
    values = [json.loads(line) for line in result.stdout.splitlines()]
    assert [value["status"] for value in values] == ["LOCKED", "AUTO_BLOCKED"]
    assert values[-1]["error"]
    assert git(target, "rev-parse", "HEAD") == sha


@requires_worktrees
@pytest.mark.parametrize("identity", [
    "missing-marker", "other-pr", "zero-pr", "negative-pr", "text-pr",
    "other-path", "attached",
])
def test_worktree_run_requires_matching_positive_pr_and_detached_identity(tmp_path, identity):
    root = repository(tmp_path / "repo")
    sha = git(root, "rev-parse", "HEAD")
    target = tmp_path / ".pr-maintenance/repo/pr-1"
    forbidden = tmp_path / "must-not-run"
    admin = legacy_worktree(root, target, 1, sha)
    with workflow_session(tmp_path, root, 1) as session:
        marker_path = admin / "jch-pr-convergence.json"
        marker = json.loads(marker_path.read_text(encoding="utf-8"))
        if identity == "missing-marker":
            marker_path.unlink()
        elif identity == "attached":
            git(target, "checkout", "-b", "user-work")
        else:
            if identity == "other-path":
                marker["path"] = str(tmp_path / "another-worktree")
            else:
                marker["pr"] = {
                    "other-pr": "2", "zero-pr": "0", "negative-pr": "-1", "text-pr": "abc",
                }[identity]
            marker_path.write_text(json.dumps(marker), encoding="utf-8")
        process, responses = session
        send_request(process, {
            "action": "run", "cwd": str(target), "timeout": 30,
            "argv": [
                sys.executable, "-B", "-c",
                f"from pathlib import Path; Path({str(forbidden)!r}).touch()",
            ],
        })
        result = receive_response(responses)
        assert result["status"] == "AUTO_BLOCKED", result
        assert process.wait(timeout=10) == 2
    assert not forbidden.exists()
    assert git(target, "rev-parse", "HEAD") == sha
    assert (target / "source.txt").read_bytes() == b"first"


@requires_worktrees
def test_create_is_rejected_even_from_canonical_root(tmp_path):
    root = repository(tmp_path / "repo")
    sha = git(root, "rev-parse", "HEAD")
    target = tmp_path / ".pr-maintenance/repo/pr-1"
    before = git(root, "worktree", "list")
    with workflow_session(tmp_path, root, 1) as (process, responses):
        send_request(process, {
            "action": "create", "cwd": str(root), "timeout": 30,
            "path": str(target), "pr": "1", "head_sha": sha,
        })
        result = receive_response(responses)
        assert result["status"] == "AUTO_BLOCKED", result
        assert process.wait(timeout=10) == 2
    assert not target.exists()
    assert git(root, "worktree", "list") == before
