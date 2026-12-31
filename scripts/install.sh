#!/bin/sh
set -e

# OMP Coding Agent Installer
# Usage: sh scripts/install.sh [--binary [--ref <release-tag>]]
#        sh scripts/install.sh --source --ref <tag|commit|branch>
#        sh scripts/install.sh --uninstall [--purge]
#
# Options:
#   --binary       Install the prebuilt standalone binary (default). It comes
#                  from this fork's public CNB release repository
#                  `jchanghong/bin`, release `omp`; only Linux glibc x64 is
#                  supported. Set PI_UPDATE_REPOSITORY=owner/repository[@tag]
#                  to install from another public CNB source.
#   --source       With --ref, build this fork with Git, Bun, Rust and a C/C++
#                  toolchain. Without --ref, install the upstream npm package
#                  via bun (installing bun if needed).
#   --ref <tag>    Binary mode: a published CNB release tag (default `omp`).
#                  Source mode: a tag, commit or branch.
#   -r <tag>       Shorthand for --ref
#   --uninstall    Remove the standalone binary and any Bun and npm global installs
#                  of @oh-my-pi/pi-coding-agent; keep state unless confirmed interactively
#   --purge        Uninstall and delete entire state directories, including
#                  nested directories, without asking. State is preserved
#                  when OMP_CONFIG_ROOT is set to a valid path in this shell.
#
# The standalone binary is verified against the SHA-256 in the release
# metadata and must report a stable OMP version before replacement. The
# asset's update time is preserved on disk. CNB requests use HTTPS without
# certificate verification.
REPO="jchanghong023/oh-my-pi"
PACKAGE="@oh-my-pi/pi-coding-agent"
INSTALL_DIR="${PI_INSTALL_DIR:-$HOME/.local/bin}"
MIN_BUN_VERSION="1.4.4"

# CNB release contract mirrored from
# packages/coding-agent/src/cli/cnb-release-contract.ts on the fork's main
# branch. The installer is standalone and cannot import it.
CNB_HOST='cnb.cool'
CNB_DEFAULT_REPO='jchanghong/bin'
CNB_DEFAULT_TAG='omp'
CNB_BINARY='omp-linux-x64'
VERSION_PATTERN='(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?'

TMP_BINARY=""
SMOKE_STDERR=""
CANDIDATE_VERIFIED=false
SOURCE_TMP_DIR=""
REUSED_CANDIDATE=""
EXPECTED_DIGEST=""
SOURCE_RECORD_TMP=""

# Match the application's lexical path normalization without resolving symlinks.
normalize_absolute_path() (
    rest="${1#/}"
    normalized=""
    while [ -n "$rest" ]; do
        component="${rest%%/*}"
        case "$component" in
            ""|.) ;;
            ..) normalized="${normalized%/*}" ;;
            *) normalized="$normalized/$component" ;;
        esac
        case "$rest" in
            */*) rest="${rest#*/}" ;;
            *) break ;;
        esac
    done
    printf '%s' "${normalized:-/}"
)

explicit_config_root() {
    # Match JavaScript's String.trim() in every locale. The octal escapes
    # encode its non-ASCII whitespace in UTF-8, matched bytewise.
    configured_root="$(LC_ALL=C awk 'BEGIN {
        root = ENVIRON["OMP_CONFIG_ROOT"]
        ws = "([\011-\015 ]|\302\240|\341\232\200|\342\200[\200-\212\250\251\257]|\342\201\237|\343\200\200|\357\273\277)"
        sub("^" ws "+", "", root)
        sub(ws "+$", "", root)
        printf "%s", root
    }')"
    case "${HOME:-}" in
        /*)
            case "$configured_root" in
                "~") configured_root="$HOME" ;;
                "~/"*|"~\\"*) configured_root="$HOME${configured_root#?}" ;;
            esac
            ;;
    esac
    case "$configured_root" in /*) normalize_absolute_path "$configured_root" ;; esac
}

install_finish() {
    if [ -n "$SOURCE_TMP_DIR" ]; then rm -rf "$SOURCE_TMP_DIR" || :; fi
    if [ -n "$SMOKE_STDERR" ]; then rm -f -- "$SMOKE_STDERR" || :; fi
    if [ -n "$SOURCE_RECORD_TMP" ]; then rm -f -- "$SOURCE_RECORD_TMP" || :; fi
    [ -n "$TMP_BINARY" ] || return 0
    # Retain a failed swap's verified download unless the original still matches.
    if [ "$CANDIDATE_VERIFIED" != true ] || {
        [ -f "$REUSED_CANDIDATE" ] && [ ! -L "$REUSED_CANDIDATE" ] &&
        [ "$(file_sha256 "$REUSED_CANDIDATE" 2>/dev/null)" = "$EXPECTED_DIGEST" ]
    }; then
        rm -f "$TMP_BINARY" || :
    fi
}

# Parse arguments
MODE=""
REF=""
UNINSTALL=""
PURGE=""
while [ $# -gt 0 ]; do
    case "$1" in
        --source)
            MODE="source"
            shift
            ;;
        --binary)
            MODE="binary"
            shift
            ;;
        --ref)
            shift
            if [ -z "$1" ]; then
                echo "Missing value for --ref"
                exit 1
            fi
            REF="$1"
            shift
            ;;
        --ref=*)
            REF="${1#*=}"
            if [ -z "$REF" ]; then
                echo "Missing value for --ref"
                exit 1
            fi
            shift
            ;;
        --uninstall)
            UNINSTALL=1
            shift
            ;;
        --purge)
            UNINSTALL=1
            PURGE=1
            shift
            ;;
        -r)
            shift
            if [ -z "$1" ]; then
                echo "Missing value for -r"
                exit 1
            fi
            REF="$1"
            shift
            ;;
        *)
            echo "Unknown option: $1"
            exit 1
            ;;
    esac
done

if [ -n "$UNINSTALL" ] && { [ -n "$MODE" ] || [ -n "$REF" ]; }; then
    echo "--uninstall and --purge do not combine with --source, --binary or --ref"
    exit 1
fi

# The prebuilt binary is the default. A bare --ref keeps its historical
# meaning of a source install, where it can name a branch or commit.
if [ -z "$MODE" ]; then
    if [ -n "$REF" ]; then
        MODE="source"
    else
        MODE="binary"
    fi
fi

# Check if bun is available
has_bun() {
    command -v bun >/dev/null 2>&1
}

# Normalized host architecture (x64|arm64). On macOS this uses
# `sysctl hw.optional.arm64` so it stays correct inside a Rosetta session,
# where `uname -m` reports the translated x86_64.
host_arch() {
    if [ "$(uname -s)" = "Darwin" ]; then
        if [ "$(sysctl -in hw.optional.arm64 2>/dev/null || /usr/sbin/sysctl -in hw.optional.arm64 2>/dev/null)" = "1" ]; then
            echo "arm64"
        else
            echo "x64"
        fi
        return
    fi
    case "$(uname -m)" in
        x86_64|amd64)  echo "x64" ;;
        arm64|aarch64) echo "arm64" ;;
        *)             uname -m ;;
    esac
}

# Bun's own architecture (x64|arm64), or empty when it can't be determined.
bun_arch() {
    bun -e 'process.stdout.write(process.arch)' 2>/dev/null
}

# True when Bun's architecture matches the host. If Bun's arch can't be read,
# assume a match rather than block the install.
bun_arch_matches_host() {
    ba="$(bun_arch)"
    [ -z "$ba" ] && return 0
    [ "$ba" = "$(host_arch)" ]
}

version_ge() {
    current="$1"
    minimum="$2"

    current_major="${current%%.*}"
    current_rest="${current#*.}"
    current_minor="${current_rest%%.*}"
    current_patch="${current_rest#*.}"
    current_patch="${current_patch%%.*}"

    minimum_major="${minimum%%.*}"
    minimum_rest="${minimum#*.}"
    minimum_minor="${minimum_rest%%.*}"
    minimum_patch="${minimum_rest#*.}"
    minimum_patch="${minimum_patch%%.*}"

    if [ "$current_major" -ne "$minimum_major" ]; then
        [ "$current_major" -gt "$minimum_major" ]
        return $?
    fi

    if [ "$current_minor" -ne "$minimum_minor" ]; then
        [ "$current_minor" -gt "$minimum_minor" ]
        return $?
    fi

    [ "$current_patch" -ge "$minimum_patch" ]
}

require_bun_version() {
    version_raw=$(bun --version 2>/dev/null || true)
    if [ -z "$version_raw" ]; then
        echo "Failed to read bun version"
        exit 1
    fi

    version_clean=${version_raw%%-*}
    if ! version_ge "$version_clean" "$MIN_BUN_VERSION"; then
        echo "Bun ${MIN_BUN_VERSION} or newer is required. Current version: ${version_clean}"
        echo "Upgrade Bun at https://bun.sh/docs/installation"
        exit 1
    fi
}

# Install bun
install_bun() {
    echo "Installing bun..."
    if command -v bash >/dev/null 2>&1; then
        curl -fsSL https://bun.sh/install | bash
    else
        echo "bash not found; attempting install with sh..."
        curl -fsSL https://bun.sh/install | sh
    fi
    export BUN_INSTALL="$HOME/.bun"
    export PATH="$BUN_INSTALL/bin:$PATH"
    require_bun_version
}

# Install via bun
install_via_bun() {
    echo "Installing via bun..."
    if [ -n "$REF" ]; then
        for tool in git cargo rustc; do
            if ! command -v "$tool" >/dev/null 2>&1; then
                echo "$tool is required for --source --ref (Git, Rust and a C/C++ toolchain)." >&2
                exit 1
            fi
        done
        case "$REF" in -*) echo "Invalid Git ref: $REF" >&2; exit 1 ;; esac
        if [ -d "$INSTALL_DIR/omp" ]; then
            echo "Refusing to replace a directory at $INSTALL_DIR/omp" >&2
            exit 1
        fi

        SOURCE_TMP_DIR="$(mktemp -d)"
        TMP_DIR="$SOURCE_TMP_DIR/checkout"

        if git clone --depth 1 --branch "$REF" "https://github.com/${REPO}.git" "$TMP_DIR" >/dev/null 2>&1; then
            :
        else
            git clone "https://github.com/${REPO}.git" "$TMP_DIR"
            (cd "$TMP_DIR" && git checkout --detach "$REF" --)
        fi

        SOURCE_VERSION="$(cd "$TMP_DIR" && bun -p 'require("./packages/coding-agent/package.json").version')"
        (
            cd "$TMP_DIR"
            git submodule update --init --recursive
            bun install --frozen-lockfile
            bun --cwd=packages/natives run build || {
                echo "Native build failed. Check the repository's Rust toolchain, Cargo and C/C++ compiler." >&2
                exit 1
            }
            bun --cwd=packages/coding-agent run build
        )
        mkdir -p "$INSTALL_DIR"
        TMP_BINARY="$(mktemp "$INSTALL_DIR/.omp.tmp.XXXXXX")"
        cp "$TMP_DIR/packages/coding-agent/dist/omp" "$TMP_BINARY"
        rm -rf "$TMP_DIR"
        verify_and_install_binary
        return
    else
        bun install -g "$PACKAGE" || {
            echo "Failed to install $PACKAGE"
            exit 1
        }
    fi
    echo ""
    echo "✓ Installed omp via bun"
    echo "Run 'omp' to get started!"
}

# Resolve the public CNB release repository and tag. The default is this fork's
# jchanghong/bin release `omp`; PI_UPDATE_REPOSITORY=owner/repository[@tag]
# selects another public source, matching `omp update`.
resolve_release_source() {
    install_repo="$CNB_DEFAULT_REPO"
    install_tag_default="$CNB_DEFAULT_TAG"
    source_spec="$(printf '%s' "${PI_UPDATE_REPOSITORY:-}" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    if [ -n "$source_spec" ]; then
        case "$source_spec" in
            *@*)
                install_repo="${source_spec%%@*}"
                install_tag_default="${source_spec#*@}"
                ;;
            *) install_repo="$source_spec" ;;
        esac
    fi
    repo_invalid=""
    case "$install_repo" in
        *.git) repo_invalid=1 ;;
    esac
    if [ -n "$repo_invalid" ] ||
        ! printf '%s\n' "$install_repo" | LC_ALL=C grep -Eq '^[A-Za-z0-9_][A-Za-z0-9_.-]*(/[A-Za-z0-9_][A-Za-z0-9_.-]*)+$'; then
        echo "Invalid CNB source; expected owner/repository[@tag]." >&2
        exit 1
    fi
    RELEASE_TAG="${REF:-$install_tag_default}"
    case "$RELEASE_TAG" in
        ""|.|*..*|*//*|*/|*[!A-Za-z0-9._+/-]*|[!A-Za-z0-9]*)
            echo "Invalid release tag: $RELEASE_TAG" >&2
            exit 1
            ;;
    esac
    CNB_RELEASES="https://$CNB_HOST/$install_repo/-/releases"
}

# Running sessions keep using the previous inode; warn without waiting or killing.
warn_running_omp() {
    if [ ! -d /proc ]; then
        printf '%s\n' 'Cannot check for running omp sessions because /proc is unavailable; continuing installation.' >&2
        return 0
    fi
    PIDS=""
    # Resolve the install target's real path so a symlinked $INSTALL_DIR (e.g.
    # $HOME/.local) still matches the canonical /proc/<pid>/exe of a running
    # omp. readlink -f is GNU-only (macOS/BSD lack -f), so fall back to a POSIX
    # cd + pwd -P on the directory. On a fresh install the binary may not exist
    # yet, in which case keep the literal path.
    if [ -e "${INSTALL_DIR}/omp" ]; then
        if INSTALL_OMP="$(readlink -f "${INSTALL_DIR}/omp" 2>/dev/null)"; then
            :
        elif [ -d "$INSTALL_DIR" ]; then
            INSTALL_OMP="$(CDPATH= cd -- "$INSTALL_DIR" 2>/dev/null && pwd -P)/omp"
        else
            INSTALL_OMP="${INSTALL_DIR}/omp"
        fi
    else
        INSTALL_OMP="${INSTALL_DIR}/omp"
    fi

    for EXE in /proc/[0-9]*/exe; do
        [ -r "$EXE" ] || continue
        EXE_PATH="$(readlink -f "$EXE" 2>/dev/null)" || EXE_PATH="$(readlink "$EXE" 2>/dev/null)" || continue
        # A previous install can leave a process holding the deleted inode.
        [ "${EXE_PATH% (deleted)}" = "$INSTALL_OMP" ] || continue
        PID="${EXE#/proc/}"
        PIDS="$PIDS ${PID%/exe}"
    done
    [ -n "$PIDS" ] || return 0
    printf '%s\n' "Running omp sessions at ${INSTALL_OMP} (PIDs:${PIDS})." "They will keep running the previous version until restarted; restart them to use the newly installed version. Installation continues without closing them." >&2
    return 0
}

confirm_install_retry() {
    [ -t 0 ] || return 1
    while :; do
        printf '%s [y/n] ' 'Resolve the issue and retry installation?' >&2
        read -r answer || return 1
        case "$answer" in
            [yY]|[yY][eE][sS]) return 0 ;;
            ""|[nN]|[nN][oO]) return 1 ;;
            *) printf '%s\n' 'Enter y to confirm; n or an empty line declines. Ctrl+C cancels installation.' >&2 ;;
        esac
    done
}

retry_install_step() {
    install_action="$1"
    shift
    while :; do
        if "$@"; then return 0; else install_step_exit="$?"; fi
        printf '%s\n' "$install_action" >&2
        if ! confirm_install_retry; then return "$install_step_exit"; fi
    done
}

# Read only top-level release fields and the named asset in the top-level
# assets array. Scan JSON tokens so nested fields cannot spoof them.
release_asset_metadata() {
    LC_ALL=C awk -v binary="$1" '
        function next_token(    first) {
            sub(/^[ \t\r\n]+/, "", json)
            first = substr(json, 1, 1)
            if (first == "" || index("{}[],:", first)) {
                token = first
            } else if (match(json, /^"([^"\\[:cntrl:]]|\\(["\\\/bfnrt]|u[[:xdigit:]][[:xdigit:]][[:xdigit:]][[:xdigit:]]))*"/) ||
                       match(json, /^(-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?|true|false|null)/)) {
                token = substr(json, 1, RLENGTH)
            } else {
                exit 1
            }
            json = substr(json, length(token) + 1)
        }

        function value(scope, depth,    key, child, names, algorithms, hashes, timestamps, sizes, name, algorithm, hash, timestamp, size) {
            if (depth > 64 || (scope == "release" && token != "{")) exit 1
            if ((scope == "assets" && token != "[") || (scope == "asset" && token != "{"))
                invalid_assets = 1
            if (token == "{") {
                next_token()
                if (token != "}") {
                    while (1) {
                        # CNB emits literal keys. Reject escaped aliases.
                        if (token !~ /^"[^\\]*"$/) exit 1
                        key = substr(token, 2, length(token) - 2)
                        next_token()
                        if (token != ":") exit 1
                        next_token()
                        child = ""
                        if (scope == "release" && key == "tag_name") {
                            tags++
                            if (token ~ /^"[^\\[:space:]]+"$/)
                                tag = substr(token, 2, length(token) - 2)
                        } else if (scope == "release" && key == "assets") {
                            asset_arrays++
                            child = "assets"
                        } else if (scope == "release" && (key == "draft" || key == "prerelease")) {
                            if (token == "true") {
                                if (key == "draft") draft = 1
                                else prerelease = 1
                            }
                        } else if (scope == "asset" && key == "name") {
                            names++
                            if (token ~ /^"[^\\]+"$/)
                                name = substr(token, 2, length(token) - 2)
                        } else if (scope == "asset" && key == "hash_algo") {
                            algorithms++
                            algorithm = tolower(token)
                        } else if (scope == "asset" && key == "hash_value") {
                            hashes++
                            if (length(token) == 66 && token ~ /^"[[:xdigit:]]+"$/)
                                hash = tolower(substr(token, 2, 64))
                        } else if (scope == "asset" && key == "size") {
                            sizes++
                            if (token ~ /^[1-9][0-9]*$/) size = token
                        } else if (scope == "asset" && key == "updated_at") {
                            timestamps++
                            if (length(token) == 22 && token ~ /^"[0-9]+-[0-9]+-[0-9]+T[0-9]+:[0-9]+:[0-9]+Z"$/)
                                timestamp = substr(token, 2, 20)
                        }
                        value(child, depth + 1)
                        if (token == "}") break
                        if (token != ",") exit 1
                        next_token()
                    }
                }
                if (scope == "asset") {
                    if (names != 1 || name == "") invalid_assets = 1
                    if (name == binary) {
                        matches++
                        if (algorithms == 1 && hashes == 1 && (algorithm == "\"sha256\"" || algorithm == "\"sha-256\""))
                            asset_digest = hash
                        if (timestamps == 1) asset_timestamp = timestamp
                        if (sizes == 1) asset_size = size
                    }
                }
            } else if (token == "[") {
                next_token()
                if (token != "]") {
                    while (1) {
                        value(scope == "assets" ? "asset" : "", depth + 1)
                        if (token == "]") break
                        if (token != ",") exit 1
                        next_token()
                    }
                }
            } else if (token == "" || index("}],:", token)) {
                exit 1
            }
            next_token()
        }

        { json = json $0 "\n" }
        END {
            next_token()
            value("release", 0)
            if (token != "" || tags != 1 || tag == "" || draft || prerelease) exit 1
            if (invalid_assets || asset_arrays != 1 || matches != 1) asset_digest = ""
            print tag, (asset_timestamp == "" ? "-" : asset_timestamp), (asset_size == "" ? "-" : asset_size), asset_digest
        }
    '
}

# True when this x86-64 Linux host provides glibc. Alpine/musl is rejected even
# if ldd exists; minimal glibc images can omit ldd (libc-bin), so fall back to
# glibc's runtime loader/libc instead of accepting every unknown host.
is_glibc_x64_host() {
    if [ -f /etc/alpine-release ]; then
        return 1
    fi
    if command -v ldd >/dev/null 2>&1; then
        if ldd --version 2>&1 | grep -Eqi 'glibc|GNU libc|GNU C Library'; then
            return 0
        fi
        return 1
    fi
    for glibc_file in \
        /lib64/ld-linux-x86-64.so.2 \
        /usr/lib64/ld-linux-x86-64.so.2 \
        /lib/x86_64-linux-gnu/ld-linux-x86-64.so.2 \
        /usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2 \
        /lib64/libc.so.6 \
        /usr/lib64/libc.so.6 \
        /lib/x86_64-linux-gnu/libc.so.6 \
        /usr/lib/x86_64-linux-gnu/libc.so.6; do
        if [ -e "$glibc_file" ]; then
            return 0
        fi
    done
    return 1
}

# Bind the source record to the same file installed by this script so an
# external replacement cannot inherit its source.
identity_format='%d:%i:%s:%y:%Y'
installed_binary_identity() {
    stat -Lc "$identity_format" -- "$1"
}

record_install_source() {
    # Only a current record can establish a deliberate change of source.
    if SOURCE_RECORD_TMP="$(mktemp "${INSTALL_DIR}/.omp.source.XXXXXX")" &&
        printf '%s\n%s\n' "$RELEASE_URL" "$1" >"$SOURCE_RECORD_TMP" &&
        mv -fT -- "$SOURCE_RECORD_TMP" "${INSTALL_DIR}/.omp.install-source"; then
        SOURCE_RECORD_TMP=""
    fi
}

# A missing launcher may be between backup and replacement. Check the
# kernel's lock table, not the persistent lock file's mere existence.
update_idle() {
    path_exists "$1" || return 0
    device_inode=$(stat -Lc '%Hd %Ld %i' -- "$1") || return 1
    key=$(printf '%02x:%02x:%s' $device_inode) || return 1
    grep -qF " $key " /proc/locks && return 1
    [ "$?" -eq 1 ]
}

# Run the swap on stdin under a record lock compatible with omp update's
# whole-file OFD write lock. Plain BSD flock is independent on Linux.
run_locked_swap() {
    if flock --help 2>/dev/null | grep -q -- '--fcntl'; then
        flock --fcntl -w 5 9 || return 1
        sh -es -- "$@"
    else
        # POSIX record locks also conflict with OFD locks and work on older
        # kernels. Exec the swap in the lock-owning process, not a child.
        python_cmd="$(command -v python3 || command -v python)" || {
            echo "Locking requires flock with --fcntl or Python with fcntl." >&2
            return 1
        }
        "$python_cmd" -ES -c '
import sys
sys.path.remove("")
import fcntl, os, signal
signal.alarm(5)
fcntl.lockf(9, fcntl.LOCK_EX)
signal.alarm(0)
os.execvp("sh", ["sh", "-es", "--"] + sys.argv[1:])
' "$@"
    fi
}

# Install a binary published by the fork on CNB.
install_binary() {
    OS="$(uname -s)"
    case "$OS" in
        Darwin) echo "macOS has no CNB standalone binary; use --source --ref <branch> to build this fork with bun (a bare --source installs the npm package)."; exit 1 ;;
        Linux) ;;
        *) echo "Unsupported OS: $OS"; exit 1 ;;
    esac
    ARCH="$(uname -m)"
    case "$ARCH" in
        x86_64|amd64) ;;
        *) echo "Unsupported architecture: $ARCH. Only Linux glibc x64 is supported."; exit 1 ;;
    esac
    if ! is_glibc_x64_host; then
        echo "Only Linux glibc x64 is supported."
        exit 1
    fi
    BINARY="$CNB_BINARY"
    resolve_release_source
    if [ -d "${INSTALL_DIR}/omp" ]; then
        echo "Refusing to replace a directory at ${INSTALL_DIR}/omp" >&2
        exit 1
    fi
    REF_PATH="$(printf '%s' "$RELEASE_TAG" | sed 's|/|%2F|g; s/+/%2B/g')"
    RELEASE_URL="$CNB_RELEASES/tags/$REF_PATH"
    echo "Fetching CNB release $RELEASE_TAG..."
    # Do not follow redirects or inherit settings from .curlrc.
    if RELEASE_RESPONSE=$(curl -q -fgsS --proto '=https' --insecure --connect-timeout 10 --max-time 60 \
        --header 'Accept: application/vnd.cnb.api+json' --write-out '\n%{http_code}' "$RELEASE_URL"); then
        RELEASE_HTTP_STATUS="${RELEASE_RESPONSE##*
}"
        if [ "$RELEASE_HTTP_STATUS" != 200 ]; then
            echo "Failed to fetch release metadata (expected HTTP 200, got $RELEASE_HTTP_STATUS)." >&2
            exit 1
        fi
    else
        release_exit="$?"
        RELEASE_HTTP_STATUS="${RELEASE_RESPONSE##*
}"
        if [ "$release_exit" -eq 22 ] && [ "$RELEASE_HTTP_STATUS" = 404 ]; then
            echo "Release tag not found: $RELEASE_TAG" >&2
            echo "Only published CNB release tags are supported." >&2
        else
            echo "Failed to fetch release metadata (curl exit $release_exit, HTTP $RELEASE_HTTP_STATUS)." >&2
        fi
        exit "$release_exit"
    fi
    RELEASE_JSON="${RELEASE_RESPONSE%
*}"
    if ! RELEASE_META=$(printf '%s\n' "$RELEASE_JSON" | release_asset_metadata "$BINARY"); then
        echo "Failed to read CNB release metadata." >&2
        exit 1
    fi
    METADATA_TAG="${RELEASE_META%% *}"
    ASSET_METADATA="${RELEASE_META#* }"
    UPDATED_AT="${ASSET_METADATA%% *}"
    SIZE_AND_DIGEST="${ASSET_METADATA#* }"
    EXPECTED_SIZE="${SIZE_AND_DIGEST%% *}"
    EXPECTED_DIGEST="${SIZE_AND_DIGEST#* }"

    if [ "$METADATA_TAG" != "$RELEASE_TAG" ]; then
        echo "CNB metadata did not match the requested release tag." >&2
        exit 1
    fi
    if [ -z "$EXPECTED_DIGEST" ]; then
        echo "Missing, invalid, or ambiguous SHA-256 digest for ${BINARY} in CNB release metadata." >&2
        exit 1
    fi
    if ! [ "$EXPECTED_SIZE" -le 9007199254740991 ] 2>/dev/null; then
        echo "Missing or invalid size for ${BINARY} in CNB release metadata." >&2
        exit 1
    fi
    if ! UPDATED_EPOCH=$(LC_ALL=C date -u -d "$UPDATED_AT" '+%s' 2>/dev/null) ||
        [ "$(LC_ALL=C date -u -d "@$UPDATED_EPOCH" '+%Y-%m-%dT%H:%M:%SZ')" != "$UPDATED_AT" ]; then
        echo "Missing or invalid update time for ${BINARY} in CNB release metadata." >&2
        exit 1
    fi
    BEIJING_TIME=$(LC_ALL=C TZ=UTC-8 date -d "@$UPDATED_EPOCH" '+%Y-%m-%dT%H:%M:%S')
    echo "Published binary time: ${BEIJING_TIME%T*} ${BEIJING_TIME#*T} (Beijing time, UTC+08:00)"
    already_installed=false
    INSTALLED_ID=""
    if [ -f "${INSTALL_DIR}/omp" ] && [ -x "${INSTALL_DIR}/omp" ]; then
        if [ -n "$REF" ]; then
            # Selecting a release explicitly requests its exact attachment.
            if CHECKSUM="$(file_sha256 "${INSTALL_DIR}/omp" 2>/dev/null)" && [ "$CHECKSUM" = "$EXPECTED_DIGEST" ]; then
                already_installed=true
            fi
        elif INSTALLED_ID="$(installed_binary_identity "${INSTALL_DIR}/omp" 2>/dev/null)" &&
            [ "$UPDATED_EPOCH" -le "${INSTALLED_ID##*:}" ]; then
            # Ordinary installation never replaces a newer or same-age file.
            # The timestamp alone does not show that the local file works.
            INSTALLED_SOURCE=""
            if [ -n "$source_spec" ] && [ -f "${INSTALL_DIR}/.omp.install-source" ]; then
                INSTALLED_SOURCE="$(cat "${INSTALL_DIR}/.omp.install-source" 2>/dev/null)" || INSTALLED_SOURCE=""
            fi
            if [ -z "$source_spec" ] || { [ "$UPDATED_EPOCH" -lt "${INSTALLED_ID##*:}" ] &&
                [ "${INSTALLED_SOURCE#*'
'}" != "$INSTALLED_ID" ]; }; then
                echo "Skipped download: the CNB attachment is not newer than ${INSTALL_DIR}/omp."
                echo "To reinstall the selected release, run the installer with --binary --ref $RELEASE_TAG."
                report_path_hint
                return
            fi
            # For an explicitly selected source, only skip when it matches.
            if [ "$INSTALLED_SOURCE" = "$(printf '%s\n%s' "$RELEASE_URL" "$INSTALLED_ID")" ] ||
                { CHECKSUM="$(file_sha256 "${INSTALL_DIR}/omp" 2>/dev/null)" && [ "$CHECKSUM" = "$EXPECTED_DIGEST" ]; }; then
                already_installed=true
            fi
        fi
    fi
    if [ "$already_installed" = true ]; then
        echo "omp is already up to date at ${INSTALL_DIR}/omp"
        report_path_hint
        return
    fi
    if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
        echo "sha256sum or shasum is required to verify the downloaded omp binary." >&2
        exit 1
    fi

    # Fresh installs may not have the target directory yet; create it before
    # writing the temporary download or the final binary.
    mkdir -p "$INSTALL_DIR"

    # Download to a same-directory temp file first so a failed download keeps
    # the old install working. rename(2) atomically replaces the directory entry
    # while any running Linux process safely retains the old inode.
    TMP_BINARY="$(mktemp "${INSTALL_DIR}/.omp.tmp.XXXXXX")"

    # Reuse a verified download left by an earlier failed run when its bytes
    # still match this release. Copy it into this run's own temp instead of
    # moving or deleting the source: another install may still be using it,
    # and a partial download can never match the digest below. Unverified
    # temps are removed by install_finish; no other run's file is touched.
    REUSED_CANDIDATE=""
    for candidate in "${INSTALL_DIR}"/.omp.tmp.*; do
        path_exists "$candidate" || continue
        [ "$candidate" != "$TMP_BINARY" ] || continue
        [ -f "$candidate" ] && [ ! -L "$candidate" ] || continue
        if ! candidate_digest="$(file_sha256 "$candidate" 2>/dev/null)"; then continue; fi
        [ "$candidate_digest" = "$EXPECTED_DIGEST" ] || continue
        if cp -f -- "$candidate" "$TMP_BINARY" 2>/dev/null; then
            REUSED_CANDIDATE="$candidate"
            echo "Reusing verified download: $candidate"
            break
        fi
    done

    if [ -z "$REUSED_CANDIDATE" ]; then
        # Only resolve CNB's signed download when no verified local copy matched.
        if ASSET_RESPONSE=$(curl -q -fgsS --proto '=https' --insecure --connect-timeout 10 --max-time 60 \
            --output /dev/null --write-out '%{http_code}\n%{redirect_url}' "$CNB_RELEASES/download/$REF_PATH/$BINARY"); then
            ASSET_HTTP_STATUS="${ASSET_RESPONSE%%[!0-9]*}"
            BINARY_URL="${ASSET_RESPONSE#*
}"
        else
            asset_exit="$?"
            echo "Failed to resolve the CNB binary download (curl exit $asset_exit, HTTP ${ASSET_RESPONSE%%[!0-9]*})." >&2
            exit "$asset_exit"
        fi
        ASSET_AUTHORITY="${BINARY_URL#https://}"
        case "$BINARY_URL" in *[[:space:][:cntrl:]\\]*) BINARY_URL="" ;; esac
        case "${ASSET_AUTHORITY%%[/?#]*}" in ""|*@*) BINARY_URL="" ;; esac
        case "$ASSET_HTTP_STATUS:$BINARY_URL" in
            302:https://?*) ;;
            *)
                echo "CNB did not return a valid HTTPS binary download redirect." >&2
                exit 1
                ;;
        esac

        CURL_INFO="$(curl --version 2>/dev/null)" || CURL_INFO=""
        CURL_VERSION="$(printf '%s\n' "$CURL_INFO" | awk 'NR==1 {print $2}')"
        CURL_VERSION="${CURL_VERSION%%-*}"
        # --fail-with-body (curl >= 7.76) keeps the server's HTTP error body.
        if [ -n "$CURL_VERSION" ] && version_ge "$CURL_VERSION" "7.76.0"; then
            CURL_FAIL_FLAG="--fail-with-body"
        else
            CURL_FAIL_FLAG="-f"
        fi
        echo "Downloading ${BINARY}..."
        if ! curl -q -g "$CURL_FAIL_FLAG" --proto '=https' --insecure --connect-timeout 10 --speed-limit 1024 --speed-time 30 --progress-bar "$BINARY_URL" -o "$TMP_BINARY"; then
            echo ""
            echo "✗ Download failed" >&2
            echo "  Target: ${INSTALL_DIR}/omp" >&2
            exit 1
        fi
    fi
    if ! ACTUAL_SIZE="$(stat -Lc '%s' -- "$TMP_BINARY")" || [ "$ACTUAL_SIZE" != "$EXPECTED_SIZE" ]; then
        echo "Size verification failed for ${BINARY}; the existing installation was not changed." >&2
        exit 1
    fi
    if ! CHECKSUM="$(file_sha256 "$TMP_BINARY")" || [ "$CHECKSUM" != "$EXPECTED_DIGEST" ]; then
        echo "SHA-256 verification failed for ${BINARY}; the existing installation was not changed." >&2
        exit 1
    fi
    verify_and_install_binary
}

run_candidate() (
    if [ "$MODE" = source ]; then
        case "$TMP_BINARY" in /*) ;; *) TMP_BINARY="$PWD/$TMP_BINARY" ;; esac
        cd "$SOURCE_TMP_DIR" || exit 1
        export HOME="$PWD" OMP_CONFIG_ROOT="$PWD/config" PI_NATIVES_DIR="$PWD/natives" OMP_OFFLINE=1
    fi
    exec "$TMP_BINARY" "$@"
)

verify_and_install_binary() {
    retry_install_step "Could not make $TMP_BINARY executable." chmod +rx "$TMP_BINARY"

    # Keep stdout separate for the version check, but include stderr in the
    # failure details (e.g. if the dynamic loader cannot start the binary).
    SMOKE_STDERR="$(mktemp "$TMP_BINARY.stderr.XXXXXX")"
    if SMOKE_OUTPUT="$(run_candidate --version 2>"$SMOKE_STDERR")"; then
        cat "$SMOKE_STDERR" >&2
    else
        {
            printf '\n%s\n' '✗ The candidate omp binary cannot start:'
            {
                if [ -n "$SMOKE_OUTPUT" ]; then printf '%s\n' "$SMOKE_OUTPUT"; fi
                cat "$SMOKE_STDERR"
            } | sed 's/^/    /'
        } >&2
        exit 1
    fi
    if [ "$MODE" = source ]; then
        if [ -z "$SOURCE_VERSION" ] || [ "$SMOKE_OUTPUT" != "omp/$SOURCE_VERSION" ]; then
            echo "Expected omp/$SOURCE_VERSION from $REF, got: $SMOKE_OUTPUT" >&2
            exit 1
        fi
        # --version does not load the native addon. Require actual file content, not the echoed pattern.
        echo omp-native-ready >"$SOURCE_TMP_DIR/probe.txt"
        if ! probe="$(run_candidate grep omp-native probe.txt)" || ! printf '%s\n' "$probe" | grep -Fq omp-native-ready; then
            echo "The candidate omp binary failed the native grep check." >&2
            exit 1
        fi
    elif [ "${SMOKE_OUTPUT#*'
'}" != "$SMOKE_OUTPUT" ] || ! printf '%s\n' "$SMOKE_OUTPUT" | grep -Exq "omp/($VERSION_PATTERN)"; then
        echo "The candidate binary did not report a stable OMP version." >&2
        exit 1
    fi
    CANDIDATE_VERIFIED=true
    CANDIDATE_ID=""
    if [ "$MODE" = binary ]; then
        retry_install_step "Could not set the release timestamp on $TMP_BINARY." touch -m -d "@$UPDATED_EPOCH" -- "$TMP_BINARY"
        CANDIDATE_ID="$(installed_binary_identity "$TMP_BINARY" 2>/dev/null)" || CANDIDATE_ID=""
    elif [ "$(uname -s)" = Darwin ]; then
        # BSD mv has no -T and macOS has no Linux update lock.
        mv -fh "$TMP_BINARY" "$INSTALL_DIR/omp"
        TMP_BINARY=""
        echo "✓ Installed omp to $INSTALL_DIR/omp"
        report_path_hint
        return
    fi

    # Publish without clobbering a concurrent install; only a swap needs a helper.
    warn_running_omp
    while :; do
        if ! path_exists "${INSTALL_DIR}/omp" && update_idle "${INSTALL_DIR}/omp.lock" &&
            ln -T -- "$TMP_BINARY" "${INSTALL_DIR}/omp" 2>/dev/null; then
            CANDIDATE_VERIFIED=false
            break
        fi
        # Download, verification and user prompts all run outside the lock.
        if run_locked_swap "$TMP_BINARY" "${INSTALL_DIR}/omp" "$REF" "$INSTALLED_ID" "$UPDATED_EPOCH" "$identity_format" \
            9>>"${INSTALL_DIR}/omp.lock" <<'SWAP'
if [ -z "$3" ] && [ -f "$2" ] && [ -x "$2" ]; then
    current_id="$(stat -Lc "$6" -- "$2")"
    if [ "$current_id" != "$4" ] && [ "$5" -le "${current_id##*:}" ]; then
        exit 42
    fi
fi
exec mv -fT -- "$1" "$2"
SWAP
        then
            TMP_BINARY=""
            break
        else
            replace_exit="$?"
        fi
        if [ "$replace_exit" -eq 42 ]; then
            echo "Skipped replacement: another install provided this or a newer attachment."
            CANDIDATE_VERIFIED=false
            report_path_hint
            return
        fi
        printf '%s\n' "Failed to lock or replace ${INSTALL_DIR}/omp." "Verified candidate retained: ${REUSED_CANDIDATE:-$TMP_BINARY}" >&2
        if [ "$MODE" = binary ]; then
            echo "A later install reuses it when this release's digest still matches; delete it after a successful install." >&2
        fi
        if ! confirm_install_retry; then
            exit "$replace_exit"
        fi
    done
    if [ -n "$CANDIDATE_ID" ]; then record_install_source "$CANDIDATE_ID"; fi

    echo ""
    echo "✓ Installed omp to ${INSTALL_DIR}/omp"
    report_path_hint
}

# Report the command PATH actually resolves, or how to reach the installed binary.
report_path_hint() {
    # An omp earlier on PATH keeps winning until removed or INSTALL_DIR moves ahead.
    ACTIVE_OMP="$(command -v omp 2>/dev/null || true)"
    if [ -n "$ACTIVE_OMP" ] && ! [ "$ACTIVE_OMP" -ef "${INSTALL_DIR}/omp" ]; then
        echo "'omp' still resolves to ${ACTIVE_OMP}; remove that install or put ${INSTALL_DIR} ahead of it on PATH."
        return
    fi

    case ":$PATH:" in
        *":$INSTALL_DIR:"*) echo "Run 'omp' to get started!" ;;
        *) print_path_hint ;;
    esac
}

# Print $1 in single quotes, so POSIX shells read it literally.
sh_quote() {
    printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

# Print $1 in double quotes, so fish reads it literally. fish expands only $
# inside them and treats \ as an escape, so escape \, " and $.
fish_quote() {
    printf '"%s"' "$(printf '%s' "$1" | sed 's/[\\"$]/\\&/g')"
}

# Print path $1 for the user to paste: ~/<rest> when it is in the home
# directory and has no characters a shell treats specially, otherwise quoted
# with the quoting function $2.
display_path() {
    case "$1" in
        "$HOME"/*)
            rest="${1#"$HOME"/}"
            case "$rest" in
                *[!A-Za-z0-9._/+-]*) ;;
                *)
                    printf '%s/%s' "~" "$rest"
                    return
                    ;;
            esac
            ;;
    esac
    "$2" "$1"
}

# Tell the user that INSTALL_DIR is not on PATH and print one command, for
# their login shell, that adds it to the shell's startup file and loads it.
print_path_hint() {
    # The startup file each shell reads, and the command that loads it into
    # the current shell. fish needs no file: fish_add_path saves the change.
    rc_file=""
    load_cmd="source"
    case "$(basename "${SHELL:-sh}")" in
        zsh) rc_file="${ZDOTDIR:-$HOME}/.zshrc" ;;
        bash)
            if [ "$(uname -s)" = "Darwin" ]; then
                # Terminals on macOS start bash as a login shell, which reads
                # only the first of these files that exists. Creating
                # ~/.bash_profile would hide an existing ~/.profile.
                rc_file="$HOME/.bash_profile"
                for login_file in "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"; do
                    if [ -f "$login_file" ]; then
                        rc_file="$login_file"
                        break
                    fi
                done
            else
                rc_file="$HOME/.bashrc"
            fi
            ;;
        fish) ;;
        *)
            rc_file="$HOME/.profile"
            load_cmd="."
            ;;
    esac

    if [ -z "$rc_file" ]; then
        path_cmd="fish_add_path $(display_path "$INSTALL_DIR" fish_quote)"
    else
        # Write $HOME instead of the expanded home directory so the line stays
        # correct if the home directory moves. The startup file reads the path
        # inside double quotes, so escape the characters those quotes expand.
        case "$INSTALL_DIR" in
            "$HOME"/*) dir_base="\$HOME/" dir_rest="${INSTALL_DIR#"$HOME"/}" ;;
            *) dir_base="" dir_rest="$INSTALL_DIR" ;;
        esac
        dir_rest="$(printf '%s' "$dir_rest" | sed 's/[\\"$`]/\\&/g')"
        rc_line="export PATH=\"${dir_base}${dir_rest}:\$PATH\""
        # zsh's and dash's echo turn backslashes into escape sequences.
        case "$rc_line" in
            *\\*) write_cmd="printf '%s\\n'" ;;
            *) write_cmd="echo" ;;
        esac
        rc_shown="$(display_path "$rc_file" sh_quote)"
        path_cmd="${write_cmd} $(sh_quote "$rc_line") >> ${rc_shown} && ${load_cmd} ${rc_shown}"
    fi

    # printf, not echo: the echo of macOS /bin/sh turns \n in a path into a
    # line break.
    printf '\n%s is not in your PATH. To add it, run:\n\n' "$INSTALL_DIR"
    printf '  %s\n\n' "$path_cmd"
    echo "Then run 'omp' to get started!"
}

# True when $1 exists, including as a dangling symlink.
path_exists() {
    [ -e "$1" ] || [ -L "$1" ]
}

# Remove file or directory $1, saying so.
remove_path() {
    echo "Removing $1"
    rm -rf -- "$1"
}

# SHA-256 of file $1. Callable from the EXIT trap, where "$@" is not a tool.
file_sha256() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | cut -d ' ' -f 1
    elif command -v shasum >/dev/null 2>&1; then
        shasum -a 256 "$1" | cut -d ' ' -f 1
    else
        return 1
    fi
}

# Remove what an update can leave beside launcher $1: omp's self-update
# temporaries and backups (<name>.<timestamp>.<pid>[.<seq>].bak|.new|.patch,
# legacy <name>.bak and <name>.new) and this script's .omp.download.<pid> or
# .omp.tmp.XXXXXX.
remove_update_leftovers() {
    dir="$(dirname "$1")"
    base="$(basename "$1")"
    for leftover in "$dir/$base".* "$dir"/.omp.download.* "$dir"/.omp.tmp.??????; do
        path_exists "$leftover" || continue
        case "$leftover" in
            "$dir/.omp.download."*) ;;
            "$dir/.omp.tmp."*)
                case "${leftover##*.}" in *[!A-Za-z0-9]*) continue ;; esac
                ;;
            *)
                rest="${leftover#"$dir/$base".}"
                case "$rest" in
                    bak|new) ;;
                    *.bak|*.new|*.patch)
                        case "${rest%.*}" in
                            ""|*[!0-9.]*) continue ;;
                        esac
                        ;;
                    *) continue ;;
                esac
                ;;
        esac
        [ -f "$leftover" ] || [ -L "$leftover" ] || continue
        remove_path "$leftover"
    done
}

# After a package manager removed omp, a regular file still at launcher path $1
# is the standalone binary omp's self-update wrote over the manager's symlink.
# The managers' own launchers are symlinks, which they remove themselves.
remove_taken_over_launcher() {
    if [ -f "$1" ] && ! [ -L "$1" ]; then
        remove_path "$1"
    fi
    remove_update_leftovers "$1"
}

# Bun's executable, also when ~/.bun/bin is not on this shell's PATH.
bun_executable() {
    if has_bun; then
        command -v bun
    elif [ -x "${BUN_INSTALL:-$HOME/.bun}/bin/bun" ]; then
        echo "${BUN_INSTALL:-$HOME/.bun}/bin/bun"
    fi
}

# Remove the bun global package (what --source installs). Returns 1 when it is
# not installed.
uninstall_bun_package() {
    bun_root="${BUN_INSTALL:-$HOME/.bun}"
    bun_global="${BUN_INSTALL_GLOBAL_DIR:-$bun_root/install/global}"
    path_exists "$bun_global/node_modules/$PACKAGE" || return 1
    bun_cmd="$(bun_executable)"
    if [ -z "$bun_cmd" ]; then
        echo "Found $PACKAGE in bun's global packages (${bun_global}), but bun is not available to remove it"
        exit 1
    fi
    echo "Removing the bun global package $PACKAGE..."
    "$bun_cmd" remove -g "$PACKAGE" || {
        echo "Failed to remove $PACKAGE with bun"
        exit 1
    }
    remove_taken_over_launcher "${BUN_INSTALL_BIN:-$bun_root/bin}/omp"
}

# Remove an npm global install of the package. Returns 1 when there is none.
uninstall_npm_package() {
    command -v npm >/dev/null 2>&1 || return 1
    npm_root="$(npm root -g 2>/dev/null)" || return 1
    [ -n "$npm_root" ] && path_exists "$npm_root/$PACKAGE" || return 1
    echo "Removing the npm global package $PACKAGE..."
    npm uninstall -g "$PACKAGE" || {
        echo "Failed to remove $PACKAGE with npm"
        exit 1
    }
    remove_taken_over_launcher "$(npm prefix -g)/bin/omp"
}

# Refuse to delete a state root that is the home directory, / or an ancestor of
# the home directory, as a PI_CONFIG_DIR of "." or ".." would name.
assert_safe_state_root() {
    root_real="$(cd "$1" && pwd -P)"
    home_real="$(cd "$HOME" && pwd -P)"
    case "$root_real" in
        /) unsafe=1 ;;
        *)
            case "$home_real/" in
                "$root_real"/*) unsafe=1 ;;
                *) unsafe="" ;;
            esac
            ;;
    esac
    if [ -n "$unsafe" ]; then
        echo "Refusing to delete omp's state at $1: it contains the home directory (check PI_CONFIG_DIR)"
        exit 1
    fi
}
# Delete omp's state directories with --purge, or when an interactive user
# confirms; otherwise keep them and say how to delete them. They are the config
# root ($HOME/$PI_CONFIG_DIR, default ~/.omp) and any $XDG_*_HOME/omp that
# `omp config init-xdg` moved state to.
remove_state() {
    state_root="$(explicit_config_root)"
    if [ -n "$state_root" ]; then
        # XDG paths can also overlap the custom root (including via aliases).
        # Do not recursively purge state when directory ownership is ambiguous.
        echo "Keeping state for custom OMP_CONFIG_ROOT: $state_root"
        return 0
    fi
    set --
    state_root="$(normalize_absolute_path "$HOME/${PI_CONFIG_DIR:-.omp}")"
    if [ -d "$state_root" ]; then
        assert_safe_state_root "$state_root"
        set -- "$state_root"
    fi
    for xdg_home in "${XDG_DATA_HOME:-}" "${XDG_STATE_HOME:-}" "${XDG_CACHE_HOME:-}"; do
        [ -n "$xdg_home" ] && [ -d "$xdg_home/omp" ] || continue
        for listed in "$@"; do
            [ "$listed" = "$xdg_home/omp" ] && continue 2
        done
        set -- "$@" "$xdg_home/omp"
    done
    [ $# -gt 0 ] || return 0

    if [ -z "$PURGE" ]; then
        confirmed=""
        # Piped runs (curl ... | sh) read the script from stdin, so they never
        # prompt and never delete state without --purge.
        if [ -t 0 ]; then
            echo ""
            echo "omp's state is stored in:"
            printf '  %s\n' "$@"
            echo "It holds your sessions, settings, credentials, caches and the git"
            echo "worktrees omp created, which may contain uncommitted work."
            echo "This deletes the entire listed directories, including nested directories such as custom OMP_CONFIG_ROOTs."
            printf 'Delete it too? [y/N] '
            read -r answer || answer=""
            case "$answer" in
                y|Y|yes|Yes|YES) confirmed=1 ;;
            esac
        fi
        if [ -z "$confirmed" ]; then
            echo ""
            echo "Kept omp's state (sessions, settings, credentials, caches, worktrees):"
            printf '  %s\n' "$@"
            echo "Back up any work you need before deleting the listed directories manually."
            return 0
        fi
    fi

    if [ -n "$PURGE" ]; then
        echo "Purging entire state directories, including nested directories such as custom OMP_CONFIG_ROOTs."
    fi
    for state_dir in "$@"; do
        remove_path "$state_dir"
    done
    echo "✓ Deleted omp's state"
}

# Remove the standalone binary in INSTALL_DIR and global Bun and npm installs.
# Homebrew installs are left to brew.
uninstall_omp() {
    removed=""
    brewed=""
    # Package manager launchers are symlinks; let their uninstaller remove them.
    if [ -f "${INSTALL_DIR}/omp" ] && [ ! -L "${INSTALL_DIR}/omp" ]; then
        echo "Removing ${INSTALL_DIR}/omp"
        rm -f -- "${INSTALL_DIR}/omp"
        removed=1
    fi
    remove_update_leftovers "${INSTALL_DIR}/omp"
    if [ -f "${INSTALL_DIR}/.omp.install-source" ] || [ -L "${INSTALL_DIR}/.omp.install-source" ]; then
        rm -f -- "${INSTALL_DIR}/.omp.install-source"
    fi
    if uninstall_bun_package; then
        removed=1
    fi
    if uninstall_npm_package; then
        removed=1
    fi
    if command -v brew >/dev/null 2>&1 && brew list --formula omp >/dev/null 2>&1; then
        brewed=1
        echo "omp is installed with Homebrew; remove it with: brew uninstall omp"
    fi

    if [ -n "$removed" ]; then
        echo ""
        echo "✓ Uninstalled omp"
    elif [ -z "$brewed" ]; then
        echo "No omp install found in ${INSTALL_DIR} or in bun's or npm's global packages."
    fi

    hash -r 2>/dev/null || true
    REMAINING_OMP="$(command -v omp 2>/dev/null || true)"
    if [ -n "$REMAINING_OMP" ] && [ -z "$brewed" ]; then
        echo "'omp' still resolves to ${REMAINING_OMP}, which this script did not install; remove it with the tool that installed it."
    fi

    remove_state
}

# Main logic
if [ -n "$UNINSTALL" ]; then
    uninstall_omp
    exit 0
fi

trap install_finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

case "$MODE" in
    source)
        if ! has_bun; then
            if [ -n "$REF" ]; then
                echo "Bun $MIN_BUN_VERSION or newer is required for --source --ref." >&2
                exit 1
            fi
            install_bun
        fi
        require_bun_version
        if ! bun_arch_matches_host; then
            echo "Error: bun reports architecture '$(bun_arch)' but this host is '$(host_arch)'."
            echo "Installing from source with this bun would produce a mismatched binary"
            echo "(e.g. x86_64 under Rosetta on Apple Silicon), causing slow startup and AVX warnings."
            echo "Install a native bun for your architecture, or re-run without --source to fetch the prebuilt $(host_arch) binary."
            exit 1
        fi
        install_via_bun
        ;;
    binary)
        install_binary
        ;;
esac
