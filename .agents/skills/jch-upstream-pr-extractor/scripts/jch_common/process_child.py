"""Wait for job assignment before starting a Windows workflow command."""

import subprocess
import sys

if __name__ == "__main__":
    if sys.stdin.buffer.read(1) != b"1":
        raise SystemExit(2)
    result = subprocess.run(  # noqa: S603 - parent resolves the executable, no shell
        sys.argv[1:],
        stdin=subprocess.DEVNULL,
        check=False,
    )
    code = result.returncode
    # Windows subprocess exit codes must fit the signed argument to sys.exit.
    signed_maximum = 2147483647
    if code > signed_maximum:
        code -= 4294967296
    raise SystemExit(code)
