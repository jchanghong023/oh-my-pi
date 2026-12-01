#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
unset CNB_TOKEN
cd -- "$(dirname -- "$0")/.."
if [ "$#" -eq 1 ] && [ "$1" = --bun-identity ]; then
  exec bun -e 'process.stdout.write(JSON.stringify({version: Bun.version, revision: Bun.revision}))'
fi
if [ "$#" -lt 8 ]; then echo 'Invalid CNB WSL build parameters' >&2; exit 1; fi

stage=$(wslpath -u "$1")
shift
cache="$HOME/.cache/omp-cnb"
mkdir -p "$cache"
exec {lock_fd}>>"$cache/build.lock"
flock --exclusive --nonblock --conflict-exit-code 75 "$lock_fd" || {
  status=$?
  if [ "$status" -eq 75 ]; then echo 'CNB WSL worktree is locked' >&2; fi
  exit "$status"
}
# Reserve the legacy mkdir path as a file. An older build already holding the
# directory prevents this open, and earlier scripts refuse the reserved path.
if ! exec {legacy_lock_fd}>>"$cache/lock"; then
  echo 'CNB WSL worktree is locked by the legacy build path' >&2
  exit 75
fi
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/omp-cargo-target}"
bun scripts/cnb-build.ts "$stage" "$@"
