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
