"""WSL output decoding shared by the project gate and deployed skill."""


def decode_output(raw: bytes) -> str:
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        return raw.decode("utf-16", "replace").replace("\x00", "").lstrip("\ufeff")
    if b"\x00" in raw:
        return raw.decode("utf-16-le", "replace").replace("\x00", "").lstrip("\ufeff")
    return raw.decode("utf-8", "replace").lstrip("\ufeff")
