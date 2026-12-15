"""Exercise the fixed-clone write window with local, offline Git repositories.

Clone mode accepts a verified local upstream path as ``--clone-url`` so every
case here runs without network access. The rejection cases prove a foreign or
tampered clone is never adopted or repaired, and the lock cases prove the guard
stays beside the clone while the PR session lock lives inside it.
"""

import contextlib
import json
import os
import queue
import shutil
import signal
import subprocess
import threading

import pytest

from tests.test_workflow import (
    gated_command,
    git_version,
    receive_response,
    require_worktrees,
    requires_worktrees,
    send_request,
    wait_for_file,
)
from tests.test_workflow_support import command, environment, git, repository

SKILL = "jch-upstream-pr-convergence"


def clone_path(source):
    return source.with_name(f"{source.name}-pr-clone")


def clone_command(source, upstream, pr=1, budget=60):
    return command(SKILL) + [
        "--repo", str(source), "--pr", str(pr), "--budget", str(budget),
        "--clone-url", str(upstream),
    ]


def run_clone(tmp_path, source, upstream, requests, *, pr=1, budget=60):
    """Send a full request batch to one clone-mode session and collect replies."""
    payload = "".join(json.dumps(item) + "\n" for item in requests)
    completed = subprocess.run(
        clone_command(source, upstream, pr=pr, budget=budget),
        input=payload, cwd=tmp_path, env=environment(tmp_path),
        capture_output=True, text=True, encoding="utf-8", timeout=budget + 30,
        check=False,
    )
    values = [json.loads(line) for line in completed.stdout.splitlines() if line.strip()]
    return completed, values


@contextlib.contextmanager
def clone_session(tmp_path, source, upstream, pr=1, budget=60):
    """Keep a clone-mode session alive so guard-lock contention is observable."""
    process = subprocess.Popen(
        clone_command(source, upstream, pr=pr, budget=budget),
        cwd=tmp_path, env=environment(tmp_path), stdin=subprocess.PIPE,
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
        ready = receive_response(responses)
        assert ready["status"] == "LOCKED", ready
        yield process, responses, ready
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


@requires_worktrees
def test_clone_main_path_reports_lock_and_runs_in_clone(tmp_path):
    upstream = repository(tmp_path / "up")
    source = repository(tmp_path / "src")
    clone = clone_path(source)
    completed, values = run_clone(
        tmp_path, source, upstream,
        [
            {"action": "run", "cwd": str(clone), "timeout": 20,
             "argv": ["git", "status", "--short"]},
            {"action": "close"},
        ],
    )
    assert completed.returncode == 0, completed.stderr
    assert [value["status"] for value in values] == ["LOCKED", "COMPLETED", "CLOSED"]
    locked = values[0]
    assert locked["created"] is True
    assert locked["path"] == str(clone)
    assert values[1]["exit_code"] == 0

    # Guard is a sibling file; PR session lock lives inside the clone's .git.
    guard = source.with_name(f"{source.name}-pr-clone.lock")
    assert guard.is_file()
    pr_lock = clone / ".git" / "jch-pr-convergence.pr-1.write.lock"
    assert pr_lock.is_file()
    assert not (source / ".git" / "jch-pr-convergence.pr-1.write.lock").exists()
    marker = json.loads(
        (clone / ".git" / "jch-upstream-pr-extractor" / "clone.json").read_text(
            encoding="utf-8"
        )
    )
    assert marker == {"source": str(source), "upstream_url": str(upstream)}


@requires_worktrees
def test_clone_reuse_requires_same_upstream(tmp_path):
    upstream = repository(tmp_path / "up")
    other_upstream = repository(tmp_path / "other")
    source = repository(tmp_path / "src")
    clone = clone_path(source)
    request = {"action": "run", "cwd": str(clone), "timeout": 20,
               "argv": ["git", "status", "--short"]}

    _, first = run_clone(tmp_path, source, upstream, [request, {"action": "close"}])
    assert [value["status"] for value in first] == ["LOCKED", "COMPLETED", "CLOSED"]
    assert first[0]["created"] is True

    _, reused = run_clone(tmp_path, source, upstream, [request, {"action": "close"}])
    assert [value["status"] for value in reused] == ["LOCKED", "COMPLETED", "CLOSED"]
    assert reused[0]["created"] is False

    _, foreign = run_clone(
        tmp_path, source, other_upstream, [request, {"action": "close"}]
    )
    assert foreign[0]["status"] == "AUTO_BLOCKED"
    assert "mismatch" in foreign[0]["error"]


@requires_worktrees
def test_clone_rejects_foreign_clone_without_replacing_it(tmp_path):
    upstream = repository(tmp_path / "up")
    foreign_upstream = repository(tmp_path / "foreign")
    source = repository(tmp_path / "src")
    clone = clone_path(source)
    git(tmp_path, "clone", "--no-hardlinks", "--no-checkout", "--",
        str(foreign_upstream), str(clone))
    origin = git(clone, "config", "--get", "remote.origin.url")

    completed, values = run_clone(
        tmp_path, source, upstream,
        [{"action": "close"}],
    )
    assert completed.returncode == 2, completed.stderr
    assert values[0]["status"] == "AUTO_BLOCKED"
    # A foreign clone is never adopted, repaired, or deleted.
    assert clone.is_dir()
    assert git(clone, "config", "--get", "remote.origin.url") == origin
    assert not (clone / ".git" / "jch-upstream-pr-extractor" / "clone.json").exists()
    assert not (clone / ".git" / "jch-pr-convergence.pr-1.write.lock").exists()


@requires_worktrees
def test_clone_rejects_occupied_non_git_path(tmp_path):
    upstream = repository(tmp_path / "up")
    source = repository(tmp_path / "src")
    clone = clone_path(source)
    clone.mkdir()

    completed, values = run_clone(tmp_path, source, upstream, [{"action": "close"}])
    assert completed.returncode == 2, completed.stderr
    assert values[0]["status"] == "AUTO_BLOCKED"
    assert "directory" in values[0]["error"]
    assert list(clone.iterdir()) == []


@requires_worktrees
@pytest.mark.skipif(os.name == "nt", reason="symlink creation needs elevation on Windows")
def test_clone_rejects_symlinked_checkout(tmp_path):
    upstream = repository(tmp_path / "up")
    source = repository(tmp_path / "src")
    real = repository(tmp_path / "real-clone")
    clone = clone_path(source)
    clone.symlink_to(real, target_is_directory=True)

    _, values = run_clone(tmp_path, source, upstream, [{"action": "close"}])
    assert values[0]["status"] == "AUTO_BLOCKED"


@requires_worktrees
def test_clone_guards_lock_blocks_second_session(tmp_path):
    upstream = repository(tmp_path / "up")
    source = repository(tmp_path / "src")
    entered = tmp_path / "entered"
    release = tmp_path / "release"
    argv = gated_command(entered, release)
    with clone_session(tmp_path, source, upstream) as (process, responses, ready):
        assert ready["created"] is True
        send_request(process, {"action": "run", "cwd": str(clone_path(source)),
                               "timeout": 25, "argv": argv})
        wait_for_file(entered, timeout=15)
        # A different PR proves the sibling clone guard blocks the session;
        # reusing pr=1 would also contend on the PR session lock.
        _, blocked = run_clone(
            tmp_path, source, upstream, [{"action": "close"}], pr=2, budget=30
        )
        assert blocked[0]["status"] == "AUTO_BLOCKED"
        assert blocked[0]["error"]
        assert not (
            clone_path(source)
            / ".git"
            / "jch-pr-convergence.pr-2.write.lock"
        ).exists()
        release.touch()
        assert receive_response(responses)["status"] == "COMPLETED"

    _, resumed = run_clone(
        tmp_path, source, upstream,
        [{"action": "close"}],
    )
    assert resumed[0]["status"] == "LOCKED"
    assert resumed[0]["created"] is False


@requires_worktrees
@pytest.mark.parametrize("payload", [
    {"action": "run", "cwd": "SRC", "timeout": 20, "argv": ["git", "status"]},
    {"action": "owned", "cwd": "CLONE", "path": "CLONE", "timeout": 30, "pr": "1"},
])
def test_clone_rejects_non_clone_cwd_and_legacy_ownership(tmp_path, payload):
    upstream = repository(tmp_path / "up")
    source = repository(tmp_path / "src")
    clone = clone_path(source)
    run_clone(tmp_path, source, upstream, [{"action": "close"}])
    if payload["cwd"] == "SRC":
        payload["cwd"] = str(source)
    else:
        payload["cwd"] = str(clone)
        payload["path"] = str(clone)

    _, values = run_clone(tmp_path, source, upstream, [payload])
    assert [value["status"] for value in values] == ["LOCKED", "AUTO_BLOCKED"]
    expected_error = (
        "Shared checkout requests must use the fixed sibling clone as cwd."
        if payload["action"] == "run"
        else "Shared checkout sessions do not support legacy worktree ownership checks."
    )
    assert values[-1]["error"] == expected_error, values[-1]
