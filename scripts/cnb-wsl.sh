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
lock="$cache/lock"
if ! mkdir "$lock" 2>/dev/null; then
  pid=$(cat "$lock/pid" 2>/dev/null || true)
  if [[ $pid =~ ^[1-9][0-9]*$ ]] && ! kill -0 "$pid" 2>/dev/null; then
    rm -rf "$lock"
    mkdir "$lock" 2>/dev/null || { echo 'CNB WSL worktree is locked' >&2; exit 1; }
  else
    if [[ -n $pid ]]; then echo "CNB WSL worktree is locked (PID $pid)" >&2; else echo 'CNB WSL worktree is locked' >&2; fi
    exit 1
  fi
fi
echo $$ > "$lock/pid" || { rm -f "$lock/pid"; rmdir "$lock" 2>/dev/null || true; exit 1; }
trap 'rm -f "$lock/pid"; rmdir "$lock" 2>/dev/null || true' EXIT
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/omp-cargo-target}"
bun scripts/cnb-build.ts "$stage" "$@"
