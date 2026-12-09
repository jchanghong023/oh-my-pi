"""Fixture builders and subprocess helpers for the workflow tests."""

import shutil
import subprocess
import sys
from pathlib import Path

from tests.skill_runtime import get_deployed_skill, skill_environment

GIT = shutil.which("git")


def command(skill):
    """Argv that launches a deployed skill's workflow in a subprocess."""
    launcher = get_deployed_skill(skill) / "scripts" / "workflow.py"
    return [sys.executable, "-B", str(launcher)]


def environment(tmp_path):
    """Isolated environment for workflow subprocesses under ``tmp_path``."""
    env = skill_environment()
    env["HOME"] = str(tmp_path)
    env["USERPROFILE"] = str(tmp_path)
    env["GIT_CONFIG_NOSYSTEM"] = "1"
    return env


def git(path, *args):
    """Run git in ``path``; return stripped stdout, failing loudly on error."""
    if GIT is None:
        raise AssertionError("git not found on PATH")
    completed = subprocess.run(
        [GIT, "-C", str(path), *args],
        env=environment(path),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        stdin=subprocess.DEVNULL,
        timeout=30,
        check=False,
    )
    if completed.returncode != 0:
        raise AssertionError(
            f"git -C {path} {' '.join(args)} failed "
            f"({completed.returncode}):\n{completed.stderr}"
        )
    return completed.stdout.strip()


def repository(path):
    """Create a repository on branch ``main`` with one committed ``source.txt``."""
    path = Path(path)
    path.mkdir(parents=True)
    git(path, "init")
    git(path, "symbolic-ref", "HEAD", "refs/heads/main")
    git(path, "config", "user.name", "JCH Workflow Tests")
    git(path, "config", "user.email", "jch-workflow-tests@example.invalid")
    git(path, "config", "commit.gpgsign", "false")
    (path / "source.txt").write_bytes(b"first")
    git(path, "add", "source.txt")
    git(path, "commit", "-m", "Fixture repository")
    return path
