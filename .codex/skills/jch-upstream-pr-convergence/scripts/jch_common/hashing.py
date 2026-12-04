"""Streaming file identities without application-specific filesystem guards."""

import hashlib
from os import PathLike
from pathlib import Path


def sha256_file(path: str | PathLike[str], *, chunk_size: int = 1024 * 1024) -> str:
    """Hash binary file contents in bounded chunks; propagate filesystem errors."""
    if chunk_size <= 0:
        msg = "chunk_size must be positive"
        raise ValueError(msg)
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for chunk in iter(lambda: stream.read(chunk_size), b""):
            digest.update(chunk)
    return digest.hexdigest()
