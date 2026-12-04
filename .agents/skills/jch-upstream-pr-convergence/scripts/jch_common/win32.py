"""Cached Win32 ABI and borrowed-handle metadata; callers retain file policies."""

import ctypes
from ctypes import wintypes
from functools import lru_cache
from typing import Protocol, cast, final


class CreateFileFunction(Protocol):
    argtypes: tuple[object, ...]
    restype: object | None

    def __call__(self, path: str, _access: int, _share: int, *rest: object) -> int: ...


class GetInformationFunction(Protocol):
    argtypes: tuple[object, ...]
    restype: object | None

    def __call__(self, handle: int, information: object) -> int: ...


class CloseHandleFunction(Protocol):
    argtypes: tuple[object, ...]
    restype: object | None

    def __call__(self, handle: int) -> int: ...


@final
class FileInformation(ctypes.Structure):
    # ctypes replaces these typed defaults with C field descriptors.
    file_attributes: int = 0
    volume_serial_number: int = 0
    file_index_high: int = 0
    file_index_low: int = 0

    _fields_ = (
        ("file_attributes", wintypes.DWORD),
        ("creation_time", wintypes.FILETIME),
        ("access_time", wintypes.FILETIME),
        ("write_time", wintypes.FILETIME),
        ("volume_serial_number", wintypes.DWORD),
        ("file_size_high", wintypes.DWORD),
        ("file_size_low", wintypes.DWORD),
        ("number_of_links", wintypes.DWORD),
        ("file_index_high", wintypes.DWORD),
        ("file_index_low", wintypes.DWORD),
    )


@lru_cache(maxsize=1)
def windows_file_api() -> tuple[
    CreateFileFunction,
    GetInformationFunction,
    CloseHandleFunction,
    type[FileInformation],
]:
    """Load the Windows file APIs once without selecting access or share flags."""
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    create_file = cast("CreateFileFunction", cast("object", kernel32.CreateFileW))
    create_file.argtypes = (
        wintypes.LPCWSTR,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.LPVOID,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.HANDLE,
    )
    create_file.restype = wintypes.HANDLE
    information = cast(
        "GetInformationFunction", cast("object", kernel32.GetFileInformationByHandle)
    )
    information.argtypes = (wintypes.HANDLE, ctypes.POINTER(FileInformation))
    information.restype = wintypes.BOOL
    close_handle = cast("CloseHandleFunction", cast("object", kernel32.CloseHandle))
    close_handle.argtypes = (wintypes.HANDLE,)
    close_handle.restype = wintypes.BOOL
    return create_file, information, close_handle, FileInformation


def windows_handle_information(handle: int) -> FileInformation:
    """Query a borrowed handle without changing its ownership or file policy."""
    _create_file, get_information, _close_handle, information_type = windows_file_api()
    information = information_type()
    if not get_information(handle, ctypes.byref(information)):
        raise ctypes.WinError(ctypes.get_last_error())
    return information


def windows_extended_path(absolute: str) -> str:
    """Prefix an already-absolute Windows path without normalizing its components."""
    if absolute.startswith("\\\\?\\"):
        return absolute
    if absolute.startswith("\\\\"):
        return "\\\\?\\UNC\\" + absolute[2:]
    return "\\\\?\\" + absolute
