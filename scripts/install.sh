#!/bin/sh
set -e

# OMP Coding Agent Installer
# Usage: sh scripts/install.sh [--binary [--ref <release-tag>]]
#        sh scripts/install.sh --source [--ref <tag|commit|branch>]
#        sh scripts/install.sh --uninstall [--purge]
#
# Options:
#   --binary       Install the prebuilt standalone binary (default). It comes
#                  from this fork's public CNB release repository
#                  `jchanghong/bin`, release `omp`; only Linux glibc x64 is
#                  supported. Set PI_UPDATE_REPOSITORY=owner/repository[@tag]
#                  to install from another public CNB source.
#   --source       Install via bun (installs bun if needed)
#   --ref <tag>    Binary mode: a published CNB release tag (default `omp`).
#                  Source mode: a tag, commit or branch.
#   -r <tag>       Shorthand for --ref
#   --uninstall    Remove omp; keep state unless confirmed interactively
#   --purge        Uninstall and delete omp's state without asking
#                  State is preserved when OMP_CONFIG_ROOT names a directory.
#
# The standalone binary is verified against the SHA-256 in the release
# metadata and must report a stable OMP version before replacement. The
# asset's update time is preserved on disk. CNB requests use HTTPS without
# certificate verification.
# Installer progress is logged separately from omp's application logs.

REPO="can1357/oh-my-pi"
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
CNB_PLATFORM='linux-x64'
VERSION_PATTERN='(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?'

# Standalone bootstrap diagnostics: no Bun/omp dependency, no command output or
# untrusted release text. Fixed-size events bound each attempt; keep at most 20
# completed attempts within the same five-day window as application logs.
install_now_ms() {
    value="$(date +%s%3N 2>/dev/null)" || value=""
    case "$value" in
        ""|*[!0-9]*) value="$(date +%s 2>/dev/null)000" ;;
    esac
    case "$value" in ""|*[!0-9]*) value=0 ;; esac
    printf '%s\n' "$value"
}
INSTALL_STARTED_MS="$(install_now_ms)"
INSTALL_OPERATION_ID="install-${INSTALL_STARTED_MS}-$$"
INSTALL_STAGE=arguments
INSTALL_STAGE_MS="$INSTALL_STARTED_MS"
INSTALL_RESULT=success
INSTALL_PLATFORM=unknown
INSTALL_VERSION=unspecified
INSTALL_LOG=""
INSTALL_LOG_DIR=""
TMP_BINARY=""
CANDIDATE_VERIFIED=false
SOURCE_TMP_DIR=""
# Force-kill consent is remembered for the target install directory only for
# this invocation; generic retry answers never grant it.
INSTALL_FORCE_KILL_APPROVED=false
INSTALL_FORCE_KILL_TARGET=""

normalized_log_setting() (
    value="$1"
    value="${value#"${value%%[![:space:]]*}"}"
    value="${value%"${value##*[![:space:]]}"}"
    printf '%s' "$value" | LC_ALL=C tr '[:upper:]' '[:lower:]'
)

case "$(normalized_log_setting "${OMP_LOG_LEVEL:-}")" in
    error) INSTALL_LOG_THRESHOLD=0 ;;
    warn) INSTALL_LOG_THRESHOLD=1 ;;
    info) INSTALL_LOG_THRESHOLD=2 ;;
    *) INSTALL_LOG_THRESHOLD=3 ;;
esac

install_log_emit() (
    # A subshell prevents diagnostics from changing caller state or exit status.
    [ -n "$INSTALL_LOG" ] || exit 0
    now="$(install_now_ms)"
    timestamp="$(date -u '+%Y-%m-%dT%H:%M:%S.%3NZ' 2>/dev/null)" || timestamp=""
    case "$timestamp" in
        ""|*N*) timestamp="$(date -u '+%Y-%m-%dT%H:%M:%S.000Z' 2>/dev/null)" ;;
    esac
    elapsed=$((now - INSTALL_STAGE_MS))
    [ "$elapsed" -ge 0 ] || elapsed=0
    if ! { printf 'timestamp=%s level=%s pid=%s component=installer event=%s message=%s operation_id=%s stage=%s elapsed_ms=%s platform=%s target_version=%s %s\n' \
        "$timestamp" "$1" "$$" "$2" "$2" "$INSTALL_OPERATION_ID" "$INSTALL_STAGE" "$elapsed" \
        "$INSTALL_PLATFORM" "$INSTALL_VERSION" "${3:-}" >> "$INSTALL_LOG"; } 2>/dev/null; then
        exit 1
    fi
    exit 0
)

install_log() {
    case "$1" in
        ERROR) [ "$INSTALL_LOG_THRESHOLD" -ge 0 ] || return 0 ;;
        WARN) [ "$INSTALL_LOG_THRESHOLD" -ge 1 ] || return 0 ;;
        INFO) [ "$INSTALL_LOG_THRESHOLD" -ge 2 ] || return 0 ;;
        DEBUG) [ "$INSTALL_LOG_THRESHOLD" -ge 3 ] || return 0 ;;
    esac
    if ! install_log_emit "$@"; then
        INSTALL_LOG=""
        printf '%s\n' 'omp installer: diagnostic log writing unavailable; continuing without file logging.' >&2 || :
    fi
    return 0
}

install_log_name_valid() {
    log_candidate="${1##*/}"
    case "$log_candidate" in
        omp.install.[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9].*.log) ;;
        *) return 1 ;;
    esac
    log_fields="${log_candidate#omp.install.??????????.}"
    log_epoch="${log_fields%%.*}"
    log_pid="${log_fields#*.}"
    log_pid="${log_pid%.log}"
    case "$log_epoch" in ""|*[!0-9]*) return 1 ;; esac
    case "$log_pid" in ""|*[!0-9]*) return 1 ;; esac
}

# Count active attempts against the 20-file budget so a live current attempt
# reserves its completed slot, but only delete logs whose process is gone.
# Running the same pass after the terminal event closes the race between
# concurrent installers and guarantees the completed budget once they exit.
install_log_prune() (
    prune_dir="$1"
    announce="$2"
    case "$prune_dir" in /*) ;; *) exit 0 ;; esac
    retained=0
    for old in "$prune_dir"/omp.install.*.log; do
        [ -f "$old" ] || continue
        install_log_name_valid "$old" || continue
        old_pid="${old%.log}"; old_pid="${old_pid##*.}"
        case "$old_pid" in ""|*[!0-9]*) continue ;; esac
        retained=$((retained + 1))
    done
    removed=0
    # Glob order is oldest first, so the 20-file budget discards the furthest
    # history and keeps the newest completed attempts.
    for old in "$prune_dir"/omp.install.*.log; do
        [ -f "$old" ] || continue
        install_log_name_valid "$old" || continue
        old_pid="${old%.log}"; old_pid="${old_pid##*.}"
        case "$old_pid" in ""|*[!0-9]*) continue ;; esac
        kill -0 "$old_pid" 2>/dev/null && continue
        [ "$old" = "$INSTALL_LOG" ] && continue
        if [ "$retained" -gt 20 ] || [ -n "$(find "$old" -mtime +4 -print 2>/dev/null)" ]; then
            if rm -f "$old" 2>/dev/null; then
                retained=$((retained - 1))
                removed=$((removed + 1))
            fi
        fi
    done
    if [ "$announce" = startup ]; then
        install_log DEBUG log_retention_completed "result=success removed_count=$removed retained_count=$retained"
    fi
    exit 0
)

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
    configured_root="$(printf '%s' "${OMP_CONFIG_ROOT:-}" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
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

install_log_init() {
    log_root=""
    platform_root=""
    case "${HOME:-}" in
        /*)
            log_root="$HOME/${PI_CONFIG_DIR:-.omp}"
            platform_root="$HOME/.local/state/omp"
            ;;
    esac
    log_profile="$(printf '%s' "${OMP_PROFILE-${PI_PROFILE:-}}" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    # Invalid profile input must not make a bootstrap install fail.
    case "$log_profile" in
        ""|default) log_profile="" ;;
        *[!a-z0-9._-]*|[!a-z0-9]*|*.) log_profile="" ;;
    esac
    [ "${#log_profile}" -le 64 ] || log_profile=""
    profile_base="${log_profile%%.*}"
    case "$profile_base" in con|prn|aux|nul|com[0-9]|lpt[0-9]) log_profile="" ;; esac
    profile_suffix=""
    [ -z "$log_profile" ] || profile_suffix="/profiles/$log_profile"
    expanded_root="$(explicit_config_root)"
    case "$expanded_root" in
        /*) log_root="$expanded_root" ;;
        *)
            case "${XDG_STATE_HOME:-}" in
                /*)
                    xdg_root="$(normalize_absolute_path "$XDG_STATE_HOME/omp")"
                    # Logging must not create the directory that marks a profile as migrated.
                    if [ -d "$xdg_root$profile_suffix" ]; then log_root="$xdg_root"; fi
                    ;;
            esac
            ;;
    esac
    log_fallback=false
    log_name="omp.install.$(date -u +%Y-%m-%d 2>/dev/null).${INSTALL_STARTED_MS}.$$.log"
    for root in "$log_root" "$platform_root"; do
        case "$root" in /*) ;; *) continue ;; esac
        log_dir="$(normalize_absolute_path "$root$profile_suffix/logs")"
        log_path="$log_dir/$log_name"
        if mkdir -p "$log_dir" 2>/dev/null && (
            umask 077
            set -C
            [ ! -e "$log_path" ] && [ ! -L "$log_path" ] && : > "$log_path"
        ) 2>/dev/null; then
            INSTALL_LOG="$log_path"
            INSTALL_LOG_DIR="$log_dir"
            break
        fi
        log_fallback=true
    done
    if [ -z "$INSTALL_LOG" ]; then
        printf '%s\n' 'omp installer: diagnostic log directories unavailable; continuing without file logging.' >&2
        return 0
    fi
    # Only installer logs are eligible, never application logs or live attempts.
    install_log_prune "$INSTALL_LOG_DIR" startup || :
    if [ "$log_fallback" = true ]; then install_log WARN log_directory_fallback 'result=fallback'; fi
}

install_finish() {
    install_exit="$1"
    if [ -n "$SOURCE_TMP_DIR" ]; then
        if rm -rf "$SOURCE_TMP_DIR"; then
            install_log INFO cleanup_completed 'target=source_checkout result=removed'
        else
            install_log WARN cleanup_failed 'target=source_checkout result=retained'
        fi
        SOURCE_TMP_DIR=""
    fi
    if [ -n "$TMP_BINARY" ] && [ "$CANDIDATE_VERIFIED" != true ]; then
        if rm -f "$TMP_BINARY"; then
            install_log INFO cleanup_completed 'target=candidate result=removed'
        else
            install_log WARN cleanup_failed 'target=candidate result=retained'
        fi
    fi
    if [ "$install_exit" -ne 0 ] && [ "$INSTALL_RESULT" != cancelled ]; then
        install_log ERROR stage_failed "result=failed exit_code=$install_exit"
        INSTALL_RESULT=failed
    fi
    INSTALL_STAGE_MS="$INSTALL_STARTED_MS"
    if [ "$INSTALL_RESULT" = failed ]; then
        install_log ERROR install_failed "result=failed exit_code=$install_exit"
    elif [ "$INSTALL_RESULT" = cancelled ]; then
        install_log INFO install_cancelled "result=cancelled exit_code=$install_exit"
    else
        install_log INFO install_completed "result=$INSTALL_RESULT exit_code=$install_exit"
    fi
    install_log_prune "$INSTALL_LOG_DIR" || :
}

# Accept only a bounded release-version identifier in diagnostic fields.
install_log_version() {
    INSTALL_VERSION=redacted
    # grep anchors apply per line; reject control characters before matching.
    case "$1" in *[!v0-9.+fork]*) return 0 ;; esac
    if [ "${#1}" -le 64 ] && printf '%s\n' "$1" | LC_ALL=C grep -Eq '^v?[0-9]+\.[0-9]+\.[0-9]+(\+fork\.[0-9]+)?$'; then
        INSTALL_VERSION="$1"
    fi
    return 0
}

# curl codes classify HTTP/network failures without copying error/body text.
install_curl_failed() {
    case "$1" in
        22) kind=http ;;
        28) kind=timeout ;;
        6) kind=dns ;;
        7) kind=connect ;;
        35|60) kind=tls ;;
        *) kind=network ;;
    esac
    install_log ERROR http_request_failed "result=failed curl_exit=$1 error_type=$kind http_status=${3:-unavailable} endpoint=$2"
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

# Check if git is available
has_git() {
    command -v git >/dev/null 2>&1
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
        if ! has_git; then
            echo "git is required for --ref when installing from source"
            exit 1
        fi

        SOURCE_TMP_DIR="$(mktemp -d)"
        TMP_DIR="$SOURCE_TMP_DIR"

        if git clone --depth 1 --branch "$REF" "https://github.com/${REPO}.git" "$TMP_DIR" >/dev/null 2>&1; then
            :
        else
            git clone "https://github.com/${REPO}.git" "$TMP_DIR"
            (cd "$TMP_DIR" && git checkout "$REF")
        fi

        if [ ! -d "$TMP_DIR/packages/coding-agent" ]; then
            echo "Expected package at ${TMP_DIR}/packages/coding-agent"
            exit 1
        fi

        bun install -g "$TMP_DIR/packages/coding-agent" || {
            echo "Failed to install from source"
            exit 1
        }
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

# Detect sessions using the installed Linux binary before atomically replacing
# its directory entry. Terminate only confirmed processes from this install.
find_running_omp() {
    OMP_PROCESS_DETECTION_AVAILABLE=false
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
            install_log WARN executable_path_fallback 'target=installed result=directory_resolution'
            INSTALL_OMP="$(CDPATH= cd -- "$INSTALL_DIR" 2>/dev/null && pwd -P)/omp"
        else
            INSTALL_OMP="${INSTALL_DIR}/omp"
            install_log WARN executable_path_fallback 'target=installed result=literal_path'
        fi
    else
        INSTALL_OMP="${INSTALL_DIR}/omp"
    fi

    if [ -d /proc ]; then
        OMP_PROCESS_DETECTION_AVAILABLE=true
        for EXE in /proc/[0-9]*/exe; do
            [ -r "$EXE" ] || continue
            EXE_PATH="$(readlink -f "$EXE" 2>/dev/null)" || EXE_PATH="$(readlink "$EXE" 2>/dev/null)" || continue
            # A binary replaced by a previous install resolves to
            # "/path/omp (deleted)" for the process still holding the old inode.
            case "$EXE_PATH" in
                *" (deleted)") EXE_PATH="${EXE_PATH% (deleted)}" ;;
            esac
            [ "$EXE_PATH" = "$INSTALL_OMP" ] || continue
            PID="${EXE#/proc/}"
            PIDS="$PIDS ${PID%/exe}"
        done
    fi
}

confirm_install_action() {
    [ -t 0 ] || return 1
    while :; do
        printf '%s [y/n] ' "$1" >&2
        read -r answer || return 1
        case "$answer" in
            [yY]|[yY][eE][sS]) return 0 ;;
            ""|[nN]|[nN][oO]) return 1 ;;
            *) printf '%s\n' 'Enter y to confirm; n or an empty line declines. Ctrl+C cancels installation.' >&2 ;;
        esac
    done
}

confirm_install_retry() {
    confirm_install_action 'Resolve the issue and retry installation?'
}

wait_for_omp_exit() {
    while :; do
        find_running_omp
        if [ "$OMP_PROCESS_DETECTION_AVAILABLE" != true ]; then
            printf '%s\n' 'Cannot check for running omp sessions because /proc is unavailable.' >&2
            if ! confirm_install_retry; then return 1; fi
            continue
        fi
        [ -n "$PIDS" ] || return 0
        printf '%s\n' "Running omp sessions at ${INSTALL_OMP} (PIDs:${PIDS})." >&2
        if [ "$INSTALL_FORCE_KILL_APPROVED" = true ] && [ "$INSTALL_FORCE_KILL_TARGET" = "$INSTALL_OMP" ]; then
            install_log INFO force_kill_confirmation "result=reused target=$INSTALL_OMP"
        else
            if ! confirm_install_action 'Force close these sessions before continuing installation?'; then
                if [ -t 0 ]; then
                    printf '%s\n' "Installation stopped without closing omp. Close the running omp sessions at ${INSTALL_OMP} normally, then retry the installation." >&2
                fi
                return 1
            fi
            INSTALL_FORCE_KILL_APPROVED=true
            INSTALL_FORCE_KILL_TARGET="$INSTALL_OMP"
            install_log INFO force_kill_confirmation "result=approved target=$INSTALL_OMP"
        fi
        for install_pid in $PIDS; do
            install_process_image="$(readlink "/proc/$install_pid/exe" 2>/dev/null)" || continue
            case "$install_process_image" in
                "$INSTALL_OMP"|"$INSTALL_OMP (deleted)")
                    if ! kill -KILL "$install_pid"; then
                        printf '%s\n' "Could not close omp process $install_pid." >&2
                    fi
                    ;;
            esac
        done
        # Give signalled processes time to exit before the next check.
        sleep 0.2
    done
}

retry_install_step() {
    install_action="$1"
    shift
    while :; do
        if "$@"; then return 0; else install_step_exit="$?"; fi
        install_log WARN install_step_failed "result=failed exit_code=$install_step_exit"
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

        function value(scope, depth,    key, child, names, algorithms, hashes, timestamps, name, algorithm, hash, timestamp) {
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
            print tag, (asset_timestamp == "" ? "-" : asset_timestamp), asset_digest
        }
    '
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
            echo "To delete it as well, re-run with --purge."
            return 0
        fi
    fi

    for state_dir in "$@"; do
        remove_path "$state_dir"
    done
    echo "✓ Deleted omp's state"
}

# Remove what this script installs (the binary in INSTALL_DIR or the bun global
# package), an npm global install, and, when confirmed, omp's state. Homebrew
# installs are left to brew.
uninstall_omp() {
    removed=""
    brewed=""
    if [ -f "${INSTALL_DIR}/omp" ] || [ -L "${INSTALL_DIR}/omp" ]; then
        echo "Removing ${INSTALL_DIR}/omp"
        rm -f -- "${INSTALL_DIR}/omp"
        removed=1
    fi
    remove_update_leftovers "${INSTALL_DIR}/omp"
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

# Install a binary published by the fork on CNB.
install_binary() {
    INSTALL_STAGE=platform
    INSTALL_STAGE_MS="$(install_now_ms)"

    OS="$(uname -s)"
    case "$OS" in
        Darwin) echo "macOS has no CNB standalone binary; use --source to install with bun."; exit 1 ;;
        Linux) ;;
        *) echo "Unsupported OS: $OS"; exit 1 ;;
    esac
    INSTALL_PLATFORM="linux-$(host_arch)"
    ARCH="$(uname -m)"
    case "$ARCH" in
        x86_64|amd64) ;;
        *) echo "Unsupported architecture: $ARCH. Only Linux glibc x64 is supported."; exit 1 ;;
    esac
    if [ -f /etc/alpine-release ] || ! ldd --version 2>&1 | grep -Eqi 'glibc|GNU libc|GNU C Library'; then
        echo "Only Linux glibc x64 is supported."
        exit 1
    fi
    INSTALL_PLATFORM="$CNB_PLATFORM"
    install_log INFO platform_selected 'result=selected'

    BINARY="$CNB_BINARY"
    resolve_release_source
    INSTALL_STAGE=release_metadata
    INSTALL_STAGE_MS="$(install_now_ms)"
    if [ -d "${INSTALL_DIR}/omp" ]; then
        echo "Refusing to replace a directory at ${INSTALL_DIR}/omp" >&2
        exit 1
    fi
    REF_PATH="$(printf '%s' "$RELEASE_TAG" | sed 's|/|%2F|g; s/+/%2B/g')"
    RELEASE_URL="$CNB_RELEASES/tags/$REF_PATH"
    RELEASE_ENDPOINT=release_tag
    echo "Fetching CNB release $RELEASE_TAG..."
    install_log INFO http_request_started "method=GET host=$CNB_HOST endpoint=$RELEASE_ENDPOINT timeout_ms=60000 attempt=1"
    # Do not follow redirects or inherit settings from .curlrc.
    if RELEASE_RESPONSE=$(curl -q -fgsS --proto '=https' --insecure --connect-timeout 10 --max-time 60 \
        --header 'Accept: application/vnd.cnb.api+json' --write-out '\n%{http_code}' "$RELEASE_URL"); then
        RELEASE_HTTP_STATUS="${RELEASE_RESPONSE##*
}"
        if [ "$RELEASE_HTTP_STATUS" != 200 ]; then
            install_log ERROR http_request_failed "result=failed error_type=http http_status=$RELEASE_HTTP_STATUS endpoint=$RELEASE_ENDPOINT"
            echo "Failed to fetch release metadata (expected HTTP 200, got $RELEASE_HTTP_STATUS)." >&2
            exit 1
        fi
        install_log INFO http_request_completed "result=success host=$CNB_HOST endpoint=$RELEASE_ENDPOINT http_status=$RELEASE_HTTP_STATUS"
    else
        release_exit="$?"
        RELEASE_HTTP_STATUS="${RELEASE_RESPONSE##*
}"
        install_curl_failed "$release_exit" "$RELEASE_ENDPOINT" "$RELEASE_HTTP_STATUS"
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
        install_log ERROR release_metadata_invalid 'result=invalid_tag_or_json'
        echo "Failed to read CNB release metadata." >&2
        exit 1
    fi
    METADATA_TAG="${RELEASE_META%% *}"
    TIME_AND_DIGEST="${RELEASE_META#* }"
    UPDATED_AT="${TIME_AND_DIGEST%% *}"
    EXPECTED_DIGEST="${TIME_AND_DIGEST#* }"

    if [ "$METADATA_TAG" != "$RELEASE_TAG" ]; then
        install_log ERROR release_metadata_invalid 'result=unexpected_tag'
        echo "CNB metadata did not match the requested release tag." >&2
        exit 1
    fi
    if [ -z "$EXPECTED_DIGEST" ]; then
        install_log ERROR release_metadata_invalid 'result=invalid_asset_digest'
        echo "Missing, invalid, or ambiguous SHA-256 digest for ${BINARY} in CNB release metadata." >&2
        exit 1
    fi
    if ! UPDATED_EPOCH=$(LC_ALL=C date -u -d "$UPDATED_AT" '+%s' 2>/dev/null) ||
        [ "$(LC_ALL=C date -u -d "@$UPDATED_EPOCH" '+%Y-%m-%dT%H:%M:%SZ')" != "$UPDATED_AT" ]; then
        install_log ERROR release_metadata_invalid 'result=invalid_asset_time'
        echo "Missing or invalid update time for ${BINARY} in CNB release metadata." >&2
        exit 1
    fi
    BEIJING_TIME=$(LC_ALL=C TZ=UTC-8 date -d "@$UPDATED_EPOCH" '+%Y-%m-%dT%H:%M:%S')
    echo "Published binary time: ${BEIJING_TIME%T*} ${BEIJING_TIME#*T} (Beijing time, UTC+08:00)"
    install_log INFO release_selected "result=selected asset_updated_at=$UPDATED_AT asset_updated_at_beijing=$BEIJING_TIME+08:00"
    already_installed=false
    if [ -z "$REF" ]; then
        INSTALL_STAGE=installed_time
        INSTALL_STAGE_MS="$(install_now_ms)"
        if [ -f "${INSTALL_DIR}/omp" ] && [ -x "${INSTALL_DIR}/omp" ]; then
            INSTALLED_EPOCH=$(stat -Lc '%Y' -- "${INSTALL_DIR}/omp")
            if [ "$UPDATED_EPOCH" -le "$INSTALLED_EPOCH" ]; then
                already_installed=true
            fi
        fi
    fi
    if [ "$already_installed" != true ]; then
        INSTALL_STAGE=prepare_candidate
        INSTALL_STAGE_MS="$(install_now_ms)"
        if command -v sha256sum >/dev/null 2>&1; then
            set -- sha256sum
        elif command -v shasum >/dev/null 2>&1; then
            set -- shasum -a 256
        else
            echo "sha256sum or shasum is required to verify the downloaded omp binary." >&2
            exit 1
        fi
        if [ -n "$REF" ] && [ -f "${INSTALL_DIR}/omp" ] && [ -x "${INSTALL_DIR}/omp" ]; then
            INSTALL_STAGE=installed_sha256
            INSTALL_STAGE_MS="$(install_now_ms)"
            if CHECKSUM="$("$@" 2>/dev/null < "${INSTALL_DIR}/omp")" && [ "${CHECKSUM%% *}" = "$EXPECTED_DIGEST" ]; then
                already_installed=true
            fi
        fi
    fi
    if [ "$already_installed" = true ]; then
        INSTALL_RESULT=already_installed
        echo "omp is already up to date at ${INSTALL_DIR}/omp"
        report_path_hint
        return
    fi

    # Resolve CNB's signed download separately to validate its HTTPS URL.
    INSTALL_STAGE=download_url
    INSTALL_STAGE_MS="$(install_now_ms)"
    install_log INFO http_request_started "method=GET host=$CNB_HOST endpoint=release_asset_url timeout_ms=60000 attempt=1"
    if ASSET_RESPONSE=$(curl -q -fgsS --proto '=https' --insecure --connect-timeout 10 --max-time 60 \
        --output /dev/null --write-out '%{http_code}\n%{redirect_url}' "$CNB_RELEASES/download/$REF_PATH/$BINARY"); then
        ASSET_HTTP_STATUS="${ASSET_RESPONSE%%[!0-9]*}"
        BINARY_URL="${ASSET_RESPONSE#*
}"
    else
        asset_exit="$?"
        install_curl_failed "$asset_exit" release_asset_url "${ASSET_RESPONSE%%[!0-9]*}"
        echo "Failed to resolve the CNB binary download (curl exit $asset_exit, HTTP ${ASSET_RESPONSE%%[!0-9]*})." >&2
        exit "$asset_exit"
    fi
    ASSET_AUTHORITY="${BINARY_URL#https://}"
    case "$BINARY_URL" in *[[:space:][:cntrl:]\\]*) BINARY_URL="" ;; esac
    case "${ASSET_AUTHORITY%%[/?#]*}" in ""|*@*) BINARY_URL="" ;; esac
    case "$ASSET_HTTP_STATUS:$BINARY_URL" in
        302:https://?*) ;;
        *)
            install_log ERROR http_request_failed "result=invalid_redirect endpoint=release_asset_url http_status=${ASSET_HTTP_STATUS:-unavailable}"
            echo "CNB did not return a valid HTTPS binary download redirect." >&2
            exit 1
            ;;
    esac
    install_log INFO http_request_completed "result=success host=$CNB_HOST endpoint=release_asset_url http_status=302"

    # --ssl-no-revoke requires curl 7.44 or newer and only applies to Schannel.
    CURL_INFO="$(curl --version 2>/dev/null)" || CURL_INFO=""
    CURL_VERSION="$(printf '%s\n' "$CURL_INFO" | awk 'NR==1 {print $2}')"
    CURL_VERSION="${CURL_VERSION%%-*}"
    CURL_SSL_NO_REVOKE=""
    case "$CURL_INFO" in
        *Schannel*)
            if [ -n "$CURL_VERSION" ] && version_ge "$CURL_VERSION" "7.44.0"; then
                CURL_SSL_NO_REVOKE="--ssl-no-revoke"
            fi
            ;;
    esac

    # Fresh installs may not have the target directory yet; create it before
    # writing the temporary download or the final binary.
    mkdir -p "$INSTALL_DIR"

    # Download to a same-directory temp file first so a failed download keeps
    # the old install working. rename(2) atomically replaces the directory entry
    # while any running Linux process safely retains the old inode.
    TMP_BINARY="$(mktemp "${INSTALL_DIR}/.omp.tmp.XXXXXX")"
    install_log INFO candidate_created 'result=created'
    # Download binary. --progress-bar shows a live bar with speed on a TTY;
    # without -s, curl also prints the concrete failure reason (HTTP status or
    # network error) itself, which we augment with URL and target below.
    #
    # Prefer --fail-with-body (curl >= 7.76) so an HTTP error keeps the server's
    # response body; --fail discards it. Fall back to --fail when the version
    # cannot be probed.
    if [ -n "$CURL_VERSION" ] && version_ge "$CURL_VERSION" "7.76.0"; then
        CURL_FAIL_FLAG="--fail-with-body"
    else
        CURL_FAIL_FLAG="-f"
    fi
    echo "Downloading ${BINARY}..."
    INSTALL_STAGE=download
    INSTALL_STAGE_MS="$(install_now_ms)"
    install_log INFO http_request_started 'method=GET endpoint=release_asset connect_timeout_ms=10000 low_speed_timeout_ms=30000 attempt=1'
    if curl -q -g "$CURL_FAIL_FLAG" --proto '=https' --insecure $CURL_SSL_NO_REVOKE --connect-timeout 10 --speed-limit 1024 --speed-time 30 --progress-bar "$BINARY_URL" -o "$TMP_BINARY"; then
        install_log INFO http_request_completed 'result=success endpoint=release_asset http_status=success'
    else
        install_curl_failed "$?" release_asset
        echo ""
        echo "✗ Download failed" >&2
        echo "  Target: ${INSTALL_DIR}/omp" >&2
        exit 1
    fi
    INSTALL_STAGE=verify_candidate
    INSTALL_STAGE_MS="$(install_now_ms)"
    if ! CHECKSUM="$("$@" < "$TMP_BINARY")" || [ "${CHECKSUM%% *}" != "$EXPECTED_DIGEST" ]; then
        install_log ERROR candidate_digest_failed 'result=failed'
        echo "SHA-256 verification failed for ${BINARY}; the existing installation was not changed." >&2
        exit 1
    fi
    install_log INFO candidate_digest_verified 'result=matches'
    INSTALL_STAGE=prepare_executable
    INSTALL_STAGE_MS="$(install_now_ms)"
    retry_install_step "Could not make $TMP_BINARY executable." chmod +rx "$TMP_BINARY"
    install_log INFO executable_prepared 'result=success'
    INSTALL_STAGE=candidate_startup
    INSTALL_STAGE_MS="$(install_now_ms)"
    install_log INFO binary_probe_started 'target=candidate argument=version'

    # Verify the downloaded binary can actually start before replacing the
    # installed one.
    if SMOKE_OUTPUT="$("$TMP_BINARY" --version)"; then
        install_log INFO binary_probe_completed 'target=candidate result=started exit_code=0'
    else
        install_log ERROR binary_probe_failed "target=candidate result=failed exit_code=$?"
        echo ""
        echo "✗ The downloaded omp binary cannot start:"
        echo "$SMOKE_OUTPUT" | sed 's/^/    /'
        exit 1
    fi
    INSTALL_STAGE=candidate_version
    INSTALL_STAGE_MS="$(install_now_ms)"
    if [ "${SMOKE_OUTPUT#*'
'}" != "$SMOKE_OUTPUT" ] || ! printf '%s\n' "$SMOKE_OUTPUT" | grep -Exq "omp/($VERSION_PATTERN)"; then
        install_log ERROR binary_version_failed 'target=candidate result=invalid'
        echo "The downloaded binary did not report a stable OMP version." >&2
        exit 1
    fi
    install_log_version "${SMOKE_OUTPUT#omp/}"
    CANDIDATE_VERIFIED=true
    retry_install_step "Could not set the release timestamp on $TMP_BINARY." touch -m -d "@$UPDATED_EPOCH" -- "$TMP_BINARY"
    install_log INFO binary_version_completed 'target=candidate result=matches'
    INSTALL_STAGE=atomic_replace
    INSTALL_STAGE_MS="$(install_now_ms)"
    install_log INFO atomic_replace_started 'target=installed strategy=rename result=started'

    # Treat omp as the exact destination, never as a directory to move into.
    while :; do
        wait_for_omp_exit
        if mv -fT -- "$TMP_BINARY" "${INSTALL_DIR}/omp"; then
            TMP_BINARY=""
            break
        else
            replace_exit="$?"
        fi
        install_log ERROR atomic_replace_failed "result=failed exit_code=$replace_exit"
        printf '%s\n' "Failed to replace ${INSTALL_DIR}/omp." "Verified download retained: $TMP_BINARY" >&2
        if ! confirm_install_retry; then
            install_log WARN recovery_files_retained 'result=retained candidate=true'
            exit "$replace_exit"
        fi
    done
    install_log INFO atomic_replace_completed 'target=installed result=success'
    wait_for_omp_exit

    echo ""
    echo "✓ Installed omp to ${INSTALL_DIR}/omp"
    report_path_hint
}

# Main logic
if [ -n "$UNINSTALL" ]; then
    uninstall_omp
    exit 0
fi

install_log_init || :
trap 'install_finish "$?"' EXIT
trap 'INSTALL_RESULT=cancelled; exit 130' INT
trap 'INSTALL_RESULT=cancelled; exit 143' TERM
INSTALL_STAGE=mode
INSTALL_STAGE_MS="$(install_now_ms)"
install_log INFO install_started "result=started mode=$MODE version_selection=pending"
install_log_version "${REF:-}"

case "$MODE" in
    source)
        case "$(uname -s)" in
            Linux) INSTALL_PLATFORM="linux-$(host_arch)" ;;
            Darwin) INSTALL_PLATFORM="macos-$(host_arch)" ;;
            *) INSTALL_PLATFORM="unknown-$(host_arch)" ;;
        esac
        install_log INFO platform_selected 'result=selected'
        INSTALL_STAGE=source
        INSTALL_STAGE_MS="$(install_now_ms)"
        if ! has_bun; then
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
