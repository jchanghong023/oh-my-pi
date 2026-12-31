#!/bin/sh
# Exercise the public installer using disposable shell-script attachments only.
set -eu
installer="$(dirname "$0")/../install.sh"
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
export HOME="$root" PI_INSTALL_DIR="$root/bin" PI_UPDATE_REPOSITORY='fixture/repo@stable'
export PATH="$root/bin:/usr/bin:/bin" installer
unset OMP_CONFIG_ROOT PI_CONFIG_DIR XDG_STATE_HOME XDG_DATA_HOME XDG_CACHE_HOME
export BUN_INSTALL="$root/bun" BUN_INSTALL_GLOBAL_DIR="$root/bun/global" BUN_INSTALL_BIN="$root/bun/bin"
mkdir -p "$PI_INSTALL_DIR" "$HOME/.omp" "$BUN_INSTALL_GLOBAL_DIR/node_modules/@oh-my-pi/pi-coding-agent"
for tool in npm bun brew; do
    printf '#!/bin/sh\nexit 1\n' >"$root/bin/$tool"
    chmod +x "$root/bin/$tool"
done
echo saved >"$HOME/.omp/session"
cat >"$root/bin/curl" <<'SH'
#!/bin/sh
set -eu
case "$*" in
    *tags/stable)
        printf '{"tag_name":"stable","assets":[{"name":"omp-linux-x64","updated_at":"2025-01-0%sT00:00:00Z","size":%s,"hash_algo":"sha256","hash_value":"%s"}]}\n200' \
            "$revision" "$(stat -c %s "$HOME/$revision")" "$(sha256sum "$HOME/$revision" | cut -d' ' -f1)" ;;
    *download/stable*) printf '302\nhttps://fixture.invalid/binary' ;;
    --version) echo 'curl 7.80.0' ;;
    *fixture.invalid*)
        # Let the second installation finish while the first download is outstanding.
        if [ "${overlap:-}" = yes ]; then
            # No record-lock helper is needed to publish into an empty directory.
            for tool in flock python python3; do cp "$HOME/bin/bun" "$HOME/bin/$tool"; done
            overlap=no revision=2 sh "$installer" --binary
            rm "$HOME/bin/flock" "$HOME/bin/python" "$HOME/bin/python3"
        fi
        while [ "$1" != -o ]; do shift; done
        cp "$HOME/$revision" "$2" ;;
    *) exit 1 ;;
esac
SH
chmod +x "$root/bin/curl"
for revision in 1 2 3; do
    printf '#!/bin/sh\necho omp/1.0.%s\n' "$revision" >"$root/$revision"
done
export revision=1
overlap=yes sh "$installer" --binary
cmp "$root/2" "$PI_INSTALL_DIR/omp"
# Simulate an update that replaced the inode but not the install source record.
cp "$root/3" "$root/updated"
chmod +x "$root/updated"
touch -d '2025-01-03T00:00:00Z' "$root/updated"
mv "$root/updated" "$PI_INSTALL_DIR/omp"
sh "$installer" --binary
cmp "$root/3" "$PI_INSTALL_DIR/omp"
# A concurrent updater must not be able to obtain a record lock at rename.
# Issue the conflicting request from a separate process, not the POSIX owner.
cat >"$root/bin/mv" <<'SH'
#!/bin/sh
set -eu
if [ "${4:-}" = "$PI_INSTALL_DIR/omp" ]; then
    python3 -I -c '
import errno, fcntl, os
with open(os.environ["PI_INSTALL_DIR"] + "/omp.lock", "r+") as lock:
    try:
        fcntl.lockf(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as error:
        if error.errno not in (errno.EACCES, errno.EAGAIN):
            raise
    else:
        raise SystemExit("unlocked replacement")
'
fi
exec /bin/mv "$@"
SH
chmod +x "$root/bin/mv"
sh "$installer" --binary --ref stable
cmp "$root/1" "$PI_INSTALL_DIR/omp"
python=$(command -v python3)
for tool in flock python python3; do cp "$HOME/bin/bun" "$HOME/bin/$tool"; done
if revision=2 sh "$installer" --binary </dev/null; then exit 1; fi
cmp "$root/1" "$PI_INSTALL_DIR/omp"
package='@oh-my-pi/pi-coding-agent'
mkdir -p "$root/npm/node_modules/$package"
cat >"$root/bin/bun" <<'SH'
#!/bin/sh
[ "$*" = 'remove -g @oh-my-pi/pi-coding-agent' ] || exit 1
rmdir "$BUN_INSTALL_GLOBAL_DIR/node_modules/$3"
SH
cat >"$root/bin/npm" <<'SH'
#!/bin/sh
case "$*" in
    'root -g') echo "$HOME/npm/node_modules" ;;
    'prefix -g') echo "$HOME/npm" ;;
    'uninstall -g @oh-my-pi/pi-coding-agent') rmdir "$HOME/npm/node_modules/$3" ;;
    *) exit 1 ;;
esac
SH
sh "$installer" --uninstall </dev/null >"$root/uninstall"
cat "$root/uninstall"
test ! -e "$PI_INSTALL_DIR/omp"
test -f "$HOME/.omp/session"
test ! -e "$BUN_INSTALL_GLOBAL_DIR/node_modules/$package"
test ! -e "$root/npm/node_modules/$package"
"$python" -I -c '
import fcntl, os, subprocess
with open(os.environ["PI_INSTALL_DIR"] + "/omp.lock", "r+") as lock:
    fcntl.lockf(lock, fcntl.LOCK_EX)
    assert subprocess.call(["sh", os.environ["installer"], "--binary"], stdin=subprocess.DEVNULL)
'
test ! -e "$PI_INSTALL_DIR/omp"
sh "$installer" --binary
cmp "$root/1" "$PI_INSTALL_DIR/omp"

# Exercise real ref selection against a local repository. Stand in only for
# the build tools; the generated executable must survive checkout removal.
rm "$root/bin/flock" "$root/bin/python" "$root/bin/python3"
export TMPDIR="$root/tmp" GIT_CONFIG_GLOBAL="$root/gitconfig" GIT_CONFIG_NOSYSTEM=1
mkdir "$TMPDIR" "$root/repo"
git init -q "$root/repo"
git config --global url."file://$root/repo".insteadOf https://github.com/jchanghong023/oh-my-pi.git
mkdir -p "$root/repo/packages/coding-agent"
manifest=packages/coding-agent/package.json
echo '{"version":"19.4.11-canary.1"}' >"$root/repo/$manifest"
git -C "$root/repo" add "$manifest"
git -C "$root/repo" -c user.name=test -c user.email=test@example.invalid commit -qm initial
commit=$(git -C "$root/repo" rev-parse HEAD)
echo '{"version":"2.2.0"}' >"$root/repo/$manifest"
git -C "$root/repo" -c user.name=test -c user.email=test@example.invalid commit -qam latest
git -C "$root/repo" tag latest
cat >"$root/bin/bun" <<'SH'
#!/bin/sh
set -eu
case "$1" in
    --version) echo 1.4.4 ;;
    -e) exit 0 ;;
    -p) python3 -I -c 'import json; print(json.load(open("packages/coding-agent/package.json"))["version"])' ;;
    install) mkdir -p packages/natives packages/coding-agent/dist ;;
    --cwd=packages/natives)
        [ -z "${fail_native:-}" ] || exit 1
        bun -p version >packages/natives/built ;;
    --cwd=packages/coding-agent)
        version=$(cat packages/natives/built)
        {
            printf '#!/bin/sh\nset -eu\ntest ! -d "%s"\nversion=%s\n' "$PWD" "${wrong_version:-$version}"
            cat <<'CLI'
case "$1" in
    --version) echo "omp/$version" ;;
    grep)
        case "$OMP_CONFIG_ROOT:$PI_NATIVES_DIR" in "$TMPDIR"/*:"$TMPDIR"/*) ;; *) exit 1 ;; esac
        case "${fail_probe:-}" in error) exit 1 ;; empty) echo "$2"; exit 0 ;; esac
        grep "$2" "$3" ;;
    *) exit 1 ;;
esac
CLI
        } >packages/coding-agent/dist/omp ;;
    *) exit 1 ;;
esac
SH
for tool in cargo rustc; do ln -s /bin/true "$root/bin/$tool"; done
# Earlier download scenarios may have retained a verified candidate for retry.
retained=$(find "$PI_INSTALL_DIR" -name '.omp.tmp.*' | sort)
sh "$installer" --source --ref "$commit"
test "$(cd "$root" && omp --version)" = omp/19.4.11-canary.1
cp "$PI_INSTALL_DIR/omp" "$root/previous"
assert_preserved() {
    cmp "$root/previous" "$PI_INSTALL_DIR/omp"
    test -z "$(ls -A "$TMPDIR")"
    test "$(find "$PI_INSTALL_DIR" -name '.omp.tmp.*' | sort)" = "$retained"
}
if fail_native=1 sh "$installer" --source --ref latest >"$root/build-error" 2>&1; then exit 1; fi
grep -q Cargo "$root/build-error"
assert_preserved
if wrong_version=19.4.11 sh "$installer" --source --ref "$commit"; then exit 1; fi
assert_preserved
for failure in error empty; do
    if fail_probe="$failure" sh "$installer" --source --ref latest; then exit 1; fi
    assert_preserved
done
sh "$installer" --source --ref latest
test "$(cd "$root" && omp --version)" = omp/2.2.0
test -z "$(ls -A "$TMPDIR")"
