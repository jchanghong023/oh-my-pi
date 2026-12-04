"""UTF-8 stream configuration with caller-owned encoding error policy."""

from __future__ import annotations

from typing import TYPE_CHECKING, Protocol, cast, runtime_checkable

if TYPE_CHECKING:
    from typing import TextIO


@runtime_checkable
class _ReconfigurableStream(Protocol):
    def reconfigure(self, *, encoding: str, errors: str = ...) -> None: ...


def configure_utf8_streams(*streams: TextIO, errors: str | None = None) -> None:
    """Configure capable streams without changing an unspecified error policy."""
    for stream in streams:
        if isinstance(stream, _ReconfigurableStream):
            policy = errors
            if policy is None:
                # Passing only the encoding resets an established error policy
                # to strict, so re-assert the stream's current policy explicitly.
                policy = cast("str", getattr(stream, "errors", "strict"))
            stream.reconfigure(encoding="utf-8", errors=policy)
