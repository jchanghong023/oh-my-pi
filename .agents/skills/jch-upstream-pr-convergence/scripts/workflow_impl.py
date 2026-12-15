"""Supervise one PR's write session across adaptive JSON-line requests."""

import argparse
import contextlib
import datetime
import errno
import getpass
import json
import os
import queue
import re
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Generator
from dataclasses import dataclass
from pathlib import Path
from typing import cast

from jch_common.filesystem import is_link_stat, lexical_absolute, lstat_path
from jch_common.processes import git, run
from jch_common.streams import configure_utf8_streams
from jch_common.workflow import (
    held_lock,
    load_record,
    lock_descriptor,
    positive,
    record,
    save_record,
    strings,
    text_field,
)


@dataclass(frozen=True)
class CloneCheckout:
    source: Path
    upstream_url: str

    @property
    def path(self) -> Path:
        return self.source.with_name(f"{self.source.name}-pr-clone")

    def initialize(self, deadline: float) -> tuple[Path, bool]:
        created = lstat_path(self.path) is None
        if not created:
            admin, _marker = self.verify(deadline)
            return admin, created
        # Build the clone under a private staging name so an interruption never
        # leaves a marker-free directory at the shared fixed path. Publish only
        # after the ownership record is written, and never replace the fixed
        # path if something appeared there meanwhile.
        staging = Path(
            tempfile.mkdtemp(
                prefix=f"{self.path.name}.partial-", dir=self.source.parent
            )
        )
        try:
            _ = git(
                self.source.parent,
                "clone",
                "--no-hardlinks",
                "--no-checkout",
                "--",
                self.upstream_url,
                str(staging),
                timeout=time_left(deadline),
            )
            _admin, _marker = self.verify(deadline, created=True, checkout=staging)
            self.publish(staging)
        except BaseException:
            self.discard(staging)
            raise
        return self.path / ".git", True

    def publish(self, staging: Path) -> None:
        """Move a fully initialized clone to the fixed path without replacing."""
        if lstat_path(self.path) is not None:
            msg = f"Shared clone path appeared during initialization: {self.path}"
            raise ValueError(msg)
        os.rename(staging, self.path)

    def discard(self, staging: Path) -> None:
        """Remove only the staging clone this initialization created."""
        entry = lstat_path(staging)
        if entry is None or is_link_stat(entry) or not stat.S_ISDIR(entry.st_mode):
            return
        with contextlib.suppress(OSError):
            shutil.rmtree(staging)

    def verify(
        self, deadline: float, *, created: bool = False, checkout: Path | None = None
    ) -> tuple[Path, dict[str, object]]:
        cwd = self.path if checkout is None else checkout
        admin = cwd / ".git"
        marker_path = admin / "jch-upstream-pr-extractor" / "clone.json"
        for directory in (cwd, admin, marker_path.parent):
            entry = lstat_path(directory)
            if entry is None and created and directory == marker_path.parent:
                continue
            if entry is None or is_link_stat(entry) or not stat.S_ISDIR(entry.st_mode):
                msg = f"Shared clone ownership requires a real directory: {directory}"
                raise ValueError(msg)
        marker: dict[str, object] = {
            "source": str(self.source),
            "upstream_url": self.upstream_url,
        }
        entry = lstat_path(marker_path)
        if created:
            if entry is not None:
                msg = f"Refusing to replace an existing clone marker: {marker_path}"
                raise ValueError(msg)
        elif (
            entry is None
            or is_link_stat(entry)
            or not stat.S_ISREG(entry.st_mode)
            or load_record(marker_path) != marker
        ):
            msg = f"Shared clone owner or upstream mismatch: {marker_path}"
            raise ValueError(msg)
        top, git_dir, common = git(
            cwd,
            "rev-parse",
            "--show-toplevel",
            "--git-dir",
            "--git-common-dir",
            timeout=min(30, time_left(deadline)),
        ).splitlines()
        if (
            Path(top).resolve() != cwd
            or (cwd / git_dir).resolve() != admin
            or (cwd / common).resolve() != admin
        ):
            msg = f"Shared clone is not its own main Git worktree: {cwd}"
            raise ValueError(msg)
        if (
            git(
                cwd,
                "config",
                "--null",
                "--get-regexp",
                r"^remote\.origin\.url$",
                timeout=min(30, time_left(deadline)),
            )
            != f"remote.origin.url\n{self.upstream_url}\0"
            or git(
                cwd,
                "ls-remote",
                "--get-url",
                "origin",
                timeout=min(30, time_left(deadline)),
            )
            != self.upstream_url
        ):
            msg = f"Shared clone origin URL does not match verified upstream: {cwd}"
            raise ValueError(msg)
        if created:
            save_record(marker_path, marker)
        return admin, marker


RebaseCandidates = dict[Path, tuple[Path, dict[str, object]]]


@dataclass(frozen=True)
class Session:
    root: Path
    common: Path
    namespace: Path
    pr: str
    clone: CloneCheckout | None = None


@contextlib.contextmanager
def shared_clone_lock(path: Path) -> Generator[None]:
    entry = lstat_path(path)
    if entry is not None and (is_link_stat(entry) or not stat.S_ISREG(entry.st_mode)):
        msg = f"Shared clone lock must be a regular file: {path}"
        raise ValueError(msg)
    with held_lock(path):
        yield


@contextlib.contextmanager
def metadata_lock(path: Path, deadline: float) -> Generator[None]:
    """Wait for the shared metadata lock only within this request's deadline."""
    fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        os.set_inheritable(fd, False)  # noqa: FBT003 - stdlib positional-only API
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise subprocess.TimeoutExpired(["metadata lock", str(path)], 0)
            try:
                lock_descriptor(fd, release=False)
                break
            except OSError as error:
                if error.errno not in (
                    errno.EACCES,
                    errno.EAGAIN,
                    errno.EDEADLK,
                ) and getattr(error, "winerror", None) not in (33, 36):
                    raise
                time.sleep(min(0.05, max(0, deadline - time.monotonic())))
        try:
            yield
        finally:
            lock_descriptor(fd, release=True)
    finally:
        os.close(fd)


def time_left(deadline: float) -> float:
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise subprocess.TimeoutExpired(["request deadline"], 0)
    return remaining


def owned_worktree(
    request: dict[str, object], cwd: Path, namespace: Path, deadline: float
) -> dict[str, object]:
    def query(directory: Path, *arguments: str) -> str:
        return git(
            directory,
            *arguments,
            timeout=min(30, time_left(deadline)),
        )

    target = Path(text_field(request, "path")).resolve()
    if target == namespace or not target.is_relative_to(namespace):
        msg = "Worktree must be inside this repository's maintenance namespace."
        raise ValueError(msg)
    pr = text_field(request, "pr")
    admin = (target / query(target, "rev-parse", "--git-dir")).resolve()
    common = (target / query(target, "rev-parse", "--git-common-dir")).resolve()
    expected_common = (cwd / query(cwd, "rev-parse", "--git-common-dir")).resolve()
    marker = load_record(admin / "jch-pr-convergence.json")
    if common != expected_common or marker.get("pr") != pr:
        msg = "Worktree ownership does not match this repository and PR."
        raise ValueError(msg)
    if marker.get("path") != str(target):
        msg = "Worktree marker belongs to another path."
        raise ValueError(msg)
    if query(target, "rev-parse", "--abbrev-ref", "HEAD") != "HEAD":
        msg = "Owned maintenance worktrees must remain detached."
        raise ValueError(msg)
    return {
        "status": "OWNED",
        "path": str(target),
        "dirty": bool(query(target, "status", "--porcelain")),
    }


def query_git(cwd: Path, deadline: float, *arguments: str) -> str:
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise subprocess.TimeoutExpired(["git", *arguments], 0)
    return git(cwd, *arguments, timeout=min(30, remaining))


def legacy_identity(
    request: dict[str, object], session: Session, cwd: Path, deadline: float
) -> tuple[Path, dict[str, object]] | None:
    if request["action"] == "owned" and text_field(request, "pr") != session.pr:
        msg = "Requested PR does not match this session."
        raise ValueError(msg)
    if Path(query_git(cwd, deadline, "rev-parse", "--show-toplevel")).resolve() != cwd:
        msg = "cwd must be a worktree root."
        raise ValueError(msg)
    common = (cwd / query_git(cwd, deadline, "rev-parse", "--git-common-dir")).resolve()
    if common != session.common:
        msg = "Command worktree belongs to a different repository."
        raise ValueError(msg)
    if cwd == session.root:
        return None
    identity = rebase_identity(cwd, common, session.namespace, session.pr, deadline)
    if identity is None:
        msg = "Command requires a detached worktree owned by this session's PR."
        raise ValueError(msg)
    return identity


def remember_clean_checkout(
    cwd: Path,
    identity: tuple[Path, dict[str, object]],
    candidates: RebaseCandidates,
    deadline: float,
) -> None:
    admin, _marker = identity
    if (
        cwd not in candidates
        and not any(
            (admin / name).exists() for name in ("rebase-merge", "rebase-apply")
        )
        and query_git(cwd, deadline, "rev-parse", "--abbrev-ref", "HEAD") == "HEAD"
        and not query_git(cwd, deadline, "status", "--porcelain")
    ):
        candidates[cwd] = identity


def _dispatch(
    request: dict[str, object],
    session: Session,
    deadline: float,
    candidates: RebaseCandidates | None = None,
) -> dict[str, object]:
    action = text_field(request, "action")
    if action not in ("run", "push", "owned"):
        msg = "Expected run, push, owned, or close."
        raise ValueError(msg)
    raw_cwd = Path(text_field(request, "cwd"))
    clone = session.clone
    if clone is None:
        cwd = raw_cwd.resolve()
        identity = legacy_identity(request, session, cwd, deadline)
    else:
        cwd = lexical_absolute(raw_cwd)
        if cwd != clone.path:
            msg = "Shared checkout requests must use the fixed sibling clone as cwd."
            raise ValueError(msg)
        if action == "owned":
            msg = "Shared checkout sessions do not support legacy worktree ownership checks."
            raise ValueError(msg)
        identity = clone.verify(deadline)
    if action == "owned":
        return owned_worktree(request, cwd, session.namespace, deadline)
    if action == "run":
        argv = strings(request.get("argv"))
        if candidates is not None and identity is not None:
            remember_clean_checkout(cwd, identity, candidates, deadline)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise subprocess.TimeoutExpired(argv, 0)
        return run(argv, cwd, remaining, missing_command_result=True)
    return push(request, cwd, deadline)


def push(request: dict[str, object], cwd: Path, deadline: float) -> dict[str, object]:
    url = text_field(request, "url")
    branch = text_field(request, "branch")
    expected = text_field(request, "expected_sha")
    head = text_field(request, "head_sha")
    if (
        re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", head) is None
        or query_git(cwd, deadline, "rev-parse", "--verify", f"{head}^{{commit}}")
        != head
    ):
        msg = "head_sha must be the full SHA of an existing commit."
        raise ValueError(msg)
    branch_ref = f"refs/heads/{branch}"
    _ = query_git(cwd, deadline, "check-ref-format", branch_ref)
    actual = query_git(cwd, deadline, "ls-remote", "--", url, branch_ref).split()
    if not actual or actual[0] != expected:
        msg = "Remote head changed; re-diagnose before pushing."
        raise ValueError(msg)
    return run(
        [
            "git",
            "push",
            f"--force-with-lease=refs/heads/{branch}:{expected}",
            "--",
            url,
            f"{head}:refs/heads/{branch}",
        ],
        cwd,
        time_left(deadline),
    )


def dispatch(
    request: dict[str, object],
    session: Session,
    deadline: float,
    candidates: RebaseCandidates | None = None,
) -> dict[str, object]:
    """Return query timeouts as command results before session recovery runs."""
    try:
        if session.clone is None:
            cwd = Path(text_field(request, "cwd")).resolve()
            if cwd == session.root and request.get("action") != "push":
                with metadata_lock(
                    session.common / "jch-pr-convergence.write.lock", deadline
                ):
                    return _dispatch(request, session, deadline, candidates)
        return _dispatch(request, session, deadline, candidates)
    except subprocess.TimeoutExpired as error:
        return {
            "status": "TIMEOUT",
            "error": str(error),
            "stdout": cast("str | None", error.output) or "",
            "stderr": error.stderr or "",
        }


def read_requests(inbox: queue.Queue[str | OSError | UnicodeError | None]) -> None:
    try:
        for line in sys.stdin:
            inbox.put(line)
    except (OSError, UnicodeError) as error:
        inbox.put(error)
    else:
        inbox.put(None)


def rebase_identity(
    cwd: Path, common: Path, namespace: Path, pr: str, deadline: float
) -> tuple[Path, dict[str, object]] | None:
    """Recognize only marked, detached maintenance worktrees."""
    if cwd == namespace or not cwd.is_relative_to(namespace):
        return None

    def query(*arguments: str) -> str:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise subprocess.TimeoutExpired(["git", *arguments], 0)
        return git(cwd, *arguments, timeout=min(30, remaining))

    admin = (cwd / query("rev-parse", "--git-dir")).resolve()
    marker_path = admin / "jch-pr-convergence.json"
    if not marker_path.is_file():
        return None
    marker = load_record(marker_path)
    if (
        marker.get("path") != str(cwd)
        or marker.get("pr") != pr
        or (cwd / query("rev-parse", "--git-common-dir")).resolve() != common
        or query("rev-parse", "--abbrev-ref", "HEAD") != "HEAD"
    ):
        return None
    return admin, marker


def recover_rebases(
    candidates: RebaseCandidates,
    session: Session,
    deadline: float,
) -> None:
    """Discard this session's unfinished owned rebases before releasing its lock."""

    def validate_ownership(
        cwd: Path, identity: tuple[Path, dict[str, object]], states: list[Path]
    ) -> None:
        if session.clone is None:
            current = rebase_identity(
                cwd, session.common, session.namespace, session.pr, deadline
            )
        else:
            current = session.clone.verify(deadline)
            if (
                git(
                    cwd,
                    "rev-parse",
                    "--abbrev-ref",
                    "HEAD",
                    timeout=min(30, time_left(deadline)),
                )
                != "HEAD"
            ):
                current = None
        if current != identity:
            msg = (
                "Ownership or detached worktree identity changed; "
                "refusing rebase abort."
            )
            raise ValueError(msg)
        for state in states:
            if (
                state.exists()
                and (state / "head-name").read_text(encoding="utf-8").strip()
                != "detached HEAD"
            ):
                msg = "Rebase belongs to an attached branch; refusing rebase abort."
                raise ValueError(msg)

    failed = False
    for cwd, identity in candidates.items():
        admin, _marker = identity
        states = [admin / name for name in ("rebase-merge", "rebase-apply")]
        if not any(state.exists() for state in states):
            continue
        try:
            validate_ownership(cwd, identity, states)
            result = run(
                ["git", "rebase", "--abort"],
                cwd,
                time_left(deadline),
            )
            if (
                result["status"] != "COMPLETED"
                or result["exit_code"] != 0
                or any(state.exists() for state in states)
            ):
                print(
                    json.dumps(
                        {
                            **result,
                            "status": "RECOVERY_FAILED",
                            "path": str(cwd),
                            "error": "git rebase --abort did not complete recovery.",
                        }
                    ),
                    flush=True,
                )
                failed = True
                continue
            print(
                json.dumps(
                    {
                        "status": "RECOVERED",
                        "path": str(cwd),
                        "action": "git rebase --abort",
                    }
                ),
                flush=True,
            )
        except (OSError, ValueError, subprocess.TimeoutExpired) as error:
            print(
                json.dumps(
                    {
                        "status": "RECOVERY_FAILED",
                        "path": str(cwd),
                        "error": str(error),
                        "stdout": getattr(error, "output", None) or "",
                        "stderr": getattr(error, "stderr", None) or "",
                    }
                ),
                flush=True,
            )
            failed = True
    if failed:
        interrupted = sys.exception()
        msg = "Owned rebase recovery failed; see RECOVERY_FAILED records."
        if interrupted is not None:
            reason = (
                "Write-window budget exhausted."
                if isinstance(interrupted, queue.Empty)
                else str(interrupted)
            )
            msg += f" Original session failure: {reason}"
        raise ValueError(msg)


def serve_requests(session: Session, command_deadline: float, deadline: float) -> int:
    candidates: RebaseCandidates = {}
    inbox: queue.Queue[str | OSError | UnicodeError | None] = queue.Queue()
    threading.Thread(target=read_requests, args=(inbox,), daemon=True).start()
    try:
        while True:
            remaining = command_deadline - time.monotonic()
            if remaining <= 0:
                msg = "Write-window budget exhausted."
                raise ValueError(msg)
            line = inbox.get(timeout=remaining)
            if isinstance(line, (OSError, UnicodeError)):
                raise line
            if line is None:
                return 0
            request = record(cast("object", json.loads(line)))
            if request.get("action") == "close":
                break
            request_deadline = min(
                command_deadline,
                time.monotonic() + positive(request.get("timeout")),
            )
            result = dispatch(request, session, request_deadline, candidates)
            print(json.dumps(result), flush=True)
            if result["status"] == "TIMEOUT":
                return 1
    finally:
        recover_rebases(candidates, session, deadline)
    print('{"status":"CLOSED"}', flush=True)
    return 0


def serve(root: Path, pr: str, budget: float, *, clone_url: str | None = None) -> int:
    deadline = time.monotonic() + budget
    # Leave cleanup time inside the original wall-clock budget, not after it.
    command_deadline = deadline - min(30, budget / 5)
    version = git(root, "--version", timeout=min(30, budget))
    match = re.search(r"\bgit version (\d+)\.(\d+)", version)
    if match is None or tuple(map(int, match.groups())) < (2, 5):
        msg = "The write-window helper requires Git 2.5+ (--git-common-dir, worktrees)."
        raise ValueError(msg)
    common = (
        root
        / git(
            root,
            "rev-parse",
            "--git-common-dir",
            timeout=min(30, time_left(deadline)),
        )
    ).resolve()
    git_dir = (
        root
        / git(
            root,
            "rev-parse",
            "--git-dir",
            timeout=min(30, time_left(deadline)),
        )
    ).resolve()
    top = Path(
        git(
            root,
            "rev-parse",
            "--show-toplevel",
            timeout=min(30, time_left(deadline)),
        )
    ).resolve()
    if top != root or git_dir != common:
        msg = "--repo must identify the main repository worktree root."
        raise ValueError(msg)
    namespace = (root.parent / ".pr-maintenance" / root.name).resolve()
    clone = CloneCheckout(root, clone_url) if clone_url is not None else None
    session = Session(root, common, namespace, pr, clone)
    with contextlib.ExitStack() as locks:
        locked: dict[str, object] = {"status": "LOCKED", "pid": os.getpid()}
        lock_dir = common
        if clone is not None:
            guard = clone.path.with_name(f"{clone.path.name}.lock")
            _ = locks.enter_context(shared_clone_lock(guard))
            lock_dir, created = clone.initialize(command_deadline)
            locked.update(path=str(clone.path), created=created)
        pr_lock = lock_dir / f"jch-pr-convergence.pr-{pr}.write.lock"
        _ = locks.enter_context(
            held_lock(pr_lock) if clone is None else shared_clone_lock(pr_lock)
        )
        with pr_lock.open("r+b") as stream:
            _ = stream.seek(1)
            now = datetime.datetime.now(datetime.UTC).isoformat()
            payload = f"{os.getpid()} {now} {getpass.getuser()}@{socket.gethostname()}"
            _ = stream.write(payload.encode("utf-8"))
            _ = stream.truncate()
        print(json.dumps(locked), flush=True)
        return serve_requests(session, command_deadline, deadline)


def pr_argument(value: str) -> str:
    msg = "PR must be a positive integer."
    if re.fullmatch(r"[0-9]+", value) is None:
        raise argparse.ArgumentTypeError(msg)
    try:
        number = int(value)
    except ValueError as error:
        raise argparse.ArgumentTypeError(msg) from error
    if number <= 0:
        raise argparse.ArgumentTypeError(msg)
    return str(number)


def repo_argument(value: str) -> Path:
    path = Path(value)
    if not path.is_absolute():
        msg = "--repo must be an absolute path."
        raise argparse.ArgumentTypeError(msg)
    return path.resolve()


def budget_argument(value: str) -> float:
    try:
        return positive(float(value))
    except (TypeError, ValueError, OverflowError) as error:
        msg = "Budget must be a positive finite number."
        raise argparse.ArgumentTypeError(msg) from error


def main() -> int:
    configure_utf8_streams(sys.stdin, errors="strict")
    configure_utf8_streams(sys.stdout, sys.stderr, errors="backslashreplace")
    parser = argparse.ArgumentParser(description=__doc__)
    _ = parser.add_argument("--repo", type=repo_argument, required=True)
    _ = parser.add_argument("--pr", type=pr_argument, required=True)
    _ = parser.add_argument("--budget", type=budget_argument, required=True)
    _ = parser.add_argument("--clone-url", metavar="VERIFIED_UPSTREAM_FETCH_URL")
    args = parser.parse_args()
    try:
        return serve(
            cast("Path", args.repo),
            cast("str", args.pr),
            cast("float", args.budget),
            clone_url=cast("str | None", args.clone_url),
        )
    except subprocess.TimeoutExpired as error:
        print(
            json.dumps(
                {
                    "status": "TIMEOUT",
                    "error": str(error),
                    "stdout": cast("str | None", error.output) or "",
                    "stderr": error.stderr or "",
                }
            ),
            flush=True,
        )
        return 1
    except (OSError, ValueError, TypeError, queue.Empty) as error:
        message = (
            "Write-window budget exhausted."
            if isinstance(error, queue.Empty)
            else str(error)
        )
        print(json.dumps({"status": "AUTO_BLOCKED", "error": message}), flush=True)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
