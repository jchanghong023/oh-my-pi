"""Filesystem observations without link traversal or application policy."""

import os
import stat
from os import PathLike
from pathlib import Path


def is_reparse_stat(value: os.stat_result) -> bool:
    """Return whether a stat result carries the Windows reparse-point flag."""
    flag = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)
    return bool(flag and getattr(value, "st_file_attributes", 0) & flag)


def is_link_stat(value: os.stat_result) -> bool:
    """Treat symlinks and reparse points uniformly as linked filesystem nodes."""
    return stat.S_ISLNK(value.st_mode) or is_reparse_stat(value)


def lstat_path(path: str | PathLike[str]) -> os.stat_result | None:
    """Inspect the node itself; only a missing node becomes None."""
    try:
        return os.lstat(str(path))
    except FileNotFoundError:
        return None


def lexical_absolute(path: str | PathLike[str]) -> Path:
    """Collapse lexical components without expanding a home or following links."""
    return Path(os.path.normpath(str(Path(path).absolute())))


def stat_identity(value: os.stat_result) -> tuple[int, int]:
    """Return the device and inode identity of an observed node."""
    return value.st_dev, value.st_ino
