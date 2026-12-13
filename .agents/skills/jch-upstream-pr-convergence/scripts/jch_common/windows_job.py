"""Own a Windows process tree before allowing its wrapper to start work.

Job lifecycle: https://learn.microsoft.com/windows/win32/procthread/job-objects
"""

import ctypes
import time
from collections.abc import Generator
from contextlib import contextmanager
from typing import Protocol, cast, final

KILL_ON_CLOSE = 0x2000
EXTENDED_LIMITS = 9
BASIC_ACCOUNTING = 1
PROCESS_ACCESS = 0x0101  # PROCESS_SET_QUOTA | PROCESS_TERMINATE


class Function(Protocol):
    argtypes: tuple[object, ...]
    restype: object

    def __call__(self, *arguments: object) -> int: ...


@final
class Limits(ctypes.Structure):
    flags: int = 0
    _fields_ = (
        ("process_time", ctypes.c_int64),
        ("job_time", ctypes.c_int64),
        ("flags", ctypes.c_uint32),
        ("minimum", ctypes.c_size_t),
        ("maximum", ctypes.c_size_t),
        ("active_limit", ctypes.c_uint32),
        ("affinity", ctypes.c_size_t),
        ("priority", ctypes.c_uint32),
        ("scheduling", ctypes.c_uint32),
        ("io", ctypes.c_uint64 * 6),
        ("process_memory", ctypes.c_size_t),
        ("job_memory", ctypes.c_size_t),
        ("peak_process", ctypes.c_size_t),
        ("peak_job", ctypes.c_size_t),
    )


@final
class Accounting(ctypes.Structure):
    active: int = 0
    _fields_ = (
        ("times", ctypes.c_int64 * 4),
        ("faults", ctypes.c_uint32),
        ("total", ctypes.c_uint32),
        ("active", ctypes.c_uint32),
        ("terminated", ctypes.c_uint32),
    )


def api(name: str, arguments: tuple[object, ...], result: object) -> Function:
    library = ctypes.WinDLL("kernel32", use_last_error=True)
    function = cast("Function", cast("object", getattr(library, name)))
    function.argtypes = arguments
    function.restype = result
    return function


@final
class Job:
    def __init__(self) -> None:
        self.stopped = False
        self.joined = False
        self.handle: int = api(
            "CreateJobObjectW", (ctypes.c_void_p, ctypes.c_wchar_p), ctypes.c_void_p
        )(None, None)
        if not self.handle:
            raise ctypes.WinError(ctypes.get_last_error())

    def prepare(self, pid: int) -> None:
        limits = Limits()
        limits.flags = KILL_ON_CLOSE
        configure = api(
            "SetInformationJobObject",
            (ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32),
            ctypes.c_int,
        )
        if not configure(
            self.handle, EXTENDED_LIMITS, ctypes.byref(limits), ctypes.sizeof(limits)
        ):
            raise ctypes.WinError(ctypes.get_last_error())
        process = api(
            "OpenProcess",
            (ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32),
            ctypes.c_void_p,
        )(PROCESS_ACCESS, 0, pid)
        if not process:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            attach = api(
                "AssignProcessToJobObject",
                (ctypes.c_void_p, ctypes.c_void_p),
                ctypes.c_int,
            )
            if not attach(self.handle, process):
                raise ctypes.WinError(ctypes.get_last_error())
        finally:
            _ = api("CloseHandle", (ctypes.c_void_p,), ctypes.c_int)(process)

    def stop(self, deadline: float | None = None) -> bool:
        if self.stopped:
            return self.joined
        terminate = api(
            "TerminateJobObject", (ctypes.c_void_p, ctypes.c_uint32), ctypes.c_int
        )
        if not terminate(self.handle, 1):
            raise ctypes.WinError(ctypes.get_last_error())
        self.stopped = True
        query = api(
            "QueryInformationJobObject",
            (
                ctypes.c_void_p,
                ctypes.c_int,
                ctypes.c_void_p,
                ctypes.c_uint32,
                ctypes.c_void_p,
            ),
            ctypes.c_int,
        )
        accounting = Accounting()
        while True:
            if not query(
                self.handle,
                BASIC_ACCOUNTING,
                ctypes.byref(accounting),
                ctypes.sizeof(accounting),
                None,
            ):
                raise ctypes.WinError(ctypes.get_last_error())
            if not accounting.active:
                self.joined = True
                return True
            if deadline is not None and time.monotonic() >= deadline:
                return False
            time.sleep(0.01)

    def close(self) -> None:
        _ = api("CloseHandle", (ctypes.c_void_p,), ctypes.c_int)(self.handle)


@contextmanager
def assigned_job(
    pid: int, deadline: float | None = None
) -> Generator[Job]:
    job = Job()
    try:
        job.prepare(pid)
        try:
            yield job
        finally:
            _ = job.stop(deadline)
    finally:
        job.close()
