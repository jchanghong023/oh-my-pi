"""Git byte-output decoding without command, timeout, or path-validation policy."""


def decode_utf8_nul_fields(data: bytes) -> list[str]:
    """Decode nonempty NUL-separated fields, replacing invalid UTF-8 bytes."""
    return [
        field.decode("utf-8", errors="replace") for field in data.split(b"\0") if field
    ]
