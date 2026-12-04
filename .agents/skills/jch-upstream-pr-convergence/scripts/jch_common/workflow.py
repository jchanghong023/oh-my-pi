"""Shared JSON contracts, durable records, and advisory workflow locks."""

import contextlib
import json
import math
import os
import subprocess
import sys
import tempfile
from collections.abc import Callable, Generator
from pathlib import Path
from typing import cast

from jch_common.streams import configure_utf8_streams


def record(value: object) -> dict[str, object]:
    if not isinstance(value, dict):
        msg = "Expected a JSON object."
        raise TypeError(msg)
    return cast("dict[str, object]", value)


def text_field(value: dict[str, object], key: str) -> str:
    item = value.get(key)
    if not isinstance(item, str) or not item:
        msg = f"{key} must be a nonempty string."
        raise TypeError(msg)
    return item


def strings(value: object) -> list[str]:
    if not isinstance(value, list):
        msg = "Expected an array of strings."
        raise TypeError(msg)
    if not all(isinstance(v, str) for v in cast("list[object]", value)):
        msg = "Expected an array of strings."
        raise TypeError(msg)
    return cast("list[str]", value)


def positive(value: object) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        msg = "Expected a positive finite number."
        raise TypeError(msg)
    try:
        result = float(value)
    except OverflowError as error:
        msg = "Expected a positive finite number."
        raise ValueError(msg) from error
    if not math.isfinite(result) or result <= 0:
        msg = "Expected a positive finite number."
        raise ValueError(msg)
    return result


def load_record(path: Path) -> dict[str, object]:
    return record(cast("object", json.loads(path.read_text(encoding="utf-8"))))


def save_record(path: Path, value: dict[str, object]) -> None:
    """Replace one record atomically; callers serialize read/modify/write cycles."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix=path.name + ".", dir=path.parent)
    pending = Path(name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as stream:
            _ = stream.write(json.dumps(value, ensure_ascii=True, allow_nan=False))
            stream.flush()
            os.fsync(stream.fileno())
        _ = pending.replace(path)
    finally:
        pending.unlink(missing_ok=True)


def lock_descriptor(fd: int, *, release: bool) -> None:
    if sys.platform == "win32":
        import msvcrt  # noqa: PLC0415 - Windows-only standard library module

        _ = os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_UNLCK if release else msvcrt.LK_NBLCK, 1)
    else:
        import fcntl  # noqa: PLC0415 - POSIX-only standard library module

        fcntl.flock(fd, fcntl.LOCK_UN if release else fcntl.LOCK_EX | fcntl.LOCK_NB)


@contextlib.contextmanager
def held_lock(path: Path) -> Generator[None]:
    """Keep a stable file locked; never infer ownership from its payload or unlink."""
    fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        os.set_inheritable(fd, False)  # noqa: FBT003 - stdlib positional-only API
        lock_descriptor(fd, release=False)
        try:
            yield
        finally:
            lock_descriptor(fd, release=True)
    finally:
        os.close(fd)


def json_main(action: Callable[[dict[str, object]], dict[str, object]]) -> int:
    """Run a single JSON request without converting failures into successful records."""
    configure_utf8_streams(sys.stdin, errors="strict")
    configure_utf8_streams(sys.stdout, sys.stderr, errors="backslashreplace")
    try:
        result = action(record(cast("object", json.load(sys.stdin))))
    except (
        OSError,
        ValueError,
        TypeError,
        KeyError,
        subprocess.TimeoutExpired,
    ) as error:
        print(json.dumps({"status": "BLOCKED", "error": str(error)}), flush=True)
        return 2
    print(json.dumps(result, ensure_ascii=True), flush=True)
    code = result.get("exit_code", 0)
    return (128 - code if code < 0 else code) if isinstance(code, int) else 0
