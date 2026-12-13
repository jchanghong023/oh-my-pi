# Maintaining the OpenWiki source patch

[`vendor/openwiki/SOURCE.json`](../vendor/openwiki/SOURCE.json) records the upstream repository, pinned commit, and selected sources. The patch is relative to the upstream root (`src/...`), not the OMP root. From a clean checkout of the pinned upstream commit, run `git apply --index /path/to/oh-my-pi/patches/openwiki-omp.patch` to apply it. This does not select files for vendoring, copy viewer assets, or make the patched sources a standalone OpenWiki installation.

For a quick offline check from the OMP root, run:

```sh
git apply --reverse --check --index --directory=vendor/openwiki patches/openwiki-omp.patch
```

That only checks whether the existing hunks can be reversed. Use the full check below to catch vendored edits that never made it into the patch, including edits to files the old patch did not touch. It fetches only the pinned commit into a temporary Git repository and compares the result of applying the patch to the result of overlaying OMP's tracked `vendor/openwiki/src/` files. The manifest, package metadata, licenses, and viewer assets are not part of the source patch.

Run from the OMP root in Bash (Git Bash on Windows). For regeneration, set `mode=regenerate`. Stage any new vendored source paths first so Git lists them; existing source files are copied from the working tree. If the source selection changes, update `SOURCE.json` too. Removing a file from the vendored subset does not delete it from upstream.

```bash
(
  set -euo pipefail
  mode=check # change to regenerate to replace the patch
  omp=$(git rev-parse --show-toplevel)
  patch="$omp/patches/openwiki-omp.patch"
  upstream=$(sed -n 's/^  "upstream": "\([^"]*\)".*/\1/p' "$omp/vendor/openwiki/SOURCE.json")
  commit=$(sed -n 's/^  "commit": "\([^"]*\)".*/\1/p' "$omp/vendor/openwiki/SOURCE.json")
  scratch=$(mktemp -d)
  trap 'rm -rf "$scratch"' EXIT

  git init -q "$scratch"
  git -C "$scratch" config core.autocrlf false
  git -C "$scratch" fetch -q --depth=1 --no-tags "https://github.com/$upstream.git" "$commit"
  git -C "$scratch" checkout -q --detach FETCH_HEAD

  git -C "$omp" ls-files -z -- vendor/openwiki/src/ | while IFS= read -r -d '' vendored; do
    path=${vendored#vendor/openwiki/}
    mkdir -p "$scratch/${path%/*}"
    cp -- "$omp/$vendored" "$scratch/$path"
  done
  git -C "$scratch" add -A -- src
  vendored_tree=$(git -C "$scratch" write-tree)

  candidate=$patch
  if [ "$mode" = regenerate ]; then
    candidate="$scratch/openwiki.patch"
    git -C "$scratch" diff --no-ext-diff --no-color --no-renames --binary --cached -- src > "$candidate"
  fi

  git -C "$scratch" read-tree HEAD
  git -C "$scratch" apply --cached "$candidate"
  patched_tree=$(git -C "$scratch" write-tree)
  if [ "$patched_tree" != "$vendored_tree" ]; then
    git -C "$scratch" diff --name-status "$patched_tree" "$vendored_tree"
    printf '%s\n' 'OpenWiki patch does not reproduce the vendored sources.' >&2
    exit 1
  fi
  if [ "$mode" = regenerate ]; then
    cp -- "$candidate" "$patch"
  fi
)
```
