/**
 * Shell environment snapshot for preserving user aliases, functions, and options.
 *
 * Creates a snapshot file that captures the user's shell environment from their
 * .bashrc/.zshrc, which can be sourced before each command to provide a familiar
 * shell experience.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentCacheSubdir, getSafeProjectCwd, logger, postmortem } from "@oh-my-pi/pi-utils";
import { withCacheFallback } from "@oh-my-pi/pi-utils/cache-fallback";
import { assertOwnerPrivateDir } from "./owner-private-dir";
import { quotePosixArgument } from "./shell-quote";
import fnEnvHelper from "./shell-snapshot-fn-env.sh" with { type: "text" };

interface SnapshotFailure {
	/** rc file `mtime:size` when the attempt failed; a change re-arms creation. */
	rcStamp: string;
	/** Hash of the environment the rc ran with; a different environment re-arms creation. */
	envStamp: number | bigint;
	retryAt: number;
}

/** Snapshot path per shell; re-checked for existence on every hit. */
const cachedSnapshots = new Map<string, string>();
const inflightSnapshots = new Map<string, Promise<string | null>>();
const failedSnapshots = new Map<string, SnapshotFailure>();
const SNAPSHOT_TIMEOUT_MS = 2_000;
const MODULES_SNAPSHOT_FOOTER = "# End shell snapshot";
const MODULES_SNAPSHOT_END = Buffer.from(`${MODULES_SNAPSHOT_FOOTER}\n`);
/** A failed (slow or broken rc) snapshot is retried after this long unless the rc file or environment changes first. */
const SNAPSHOT_FAILURE_RETRY_MS = 60_000;

function sanitizeSnapshotEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
	const sanitized = { ...env };
	delete sanitized.BASH_ENV;
	delete sanitized.ENV;
	return sanitized;
}

/**
 * Get the user's shell config file path.
 *
 * Honours `env.HOME` when present so a caller can target a sandboxed/test
 * home, falling back to `os.homedir()` (which Bun resolves once at startup
 * and caches — `process.env.HOME` overrides don't affect it).
 */
function getShellConfigFile(shell: string, env: Record<string, string | undefined>): string {
	const home = env.HOME || os.homedir();
	if (shell.includes("zsh")) return path.join(home, ".zshrc");
	if (shell.includes("bash")) return path.join(home, ".bashrc");
	return path.join(home, ".profile");
}

/**
 * Generate the snapshot creation script.
 * This script sources the user's rc file and extracts functions, aliases, and options.
 * Matches Claude Code's snapshot generation logic.
 */
function generateSnapshotScript(
	shell: string,
	snapshotPath: string | undefined,
	rcFile: string,
	initFile?: string,
): string {
	const hasRcFile = fs.existsSync(rcFile);
	const isZsh = shell.includes("zsh");
	// Core tools whose user functions/aliases are dropped so the agent always runs
	// the real binaries. Bare alternation: each filter supplies its own anchors.
	const commonTools =
		"ls|dir|vdir|cat|head|tail|less|more|grep|egrep|fgrep|rg|find|fd|locate|sed|awk|perl|cp|mv|rm|mkdir|rmdir|touch|chmod|chown|ln|pwd|readlink|stat|cut|sort|uniq|xargs|tee|tr|basename|dirname";
	const commonFunctionRegex = `^(${commonTools})$`;
	// bash's `alias` prints `alias NAME=...`; zsh's prints `NAME=...`.
	const commonAliasRegex = `^(alias )?(${commonTools})=`;

	const append = snapshotPath === undefined ? "" : ' >> "$SNAPSHOT_FILE"';

	// Function extraction differs between bash and zsh. Each form prints function bodies on stdout so
	// we can both persist them AND scan their bodies for referenced env vars (issue #3470).
	// Seeds are the user's own (non-`_`) functions; the worklist then pulls in every defined function a
	// kept body names, so `cd() { __zsh_like_cd cd "$@"; }` (mise/zoxide) keeps its helper. Core tools
	// stay excluded even when referenced, and utilities are `command`-qualified against rc overrides.
	const listFunctionNames = isZsh ? "typeset +f" : "declare -F | cut -d' ' -f3";
	const printFunction = isZsh ? "typeset -f" : "declare -f";
	const functionExtractor = `# Force autoload all functions first
${printFunction} > /dev/null 2>&1
__omp_all=$(${listFunctionNames} 2>/dev/null | command sort -u)
__omp_next=$(printf '%s\\n' "$__omp_all" | grep -vE '^(_|__)' | grep -vE '${commonFunctionRegex}')
__omp_kept=$(mktemp)
while [ -n "$__omp_next" ]; do
   printf '%s\\n' "$__omp_next" >> "$__omp_kept"
   __omp_next=$(printf '%s\\n' "$__omp_next" | while IFS= read -r __omp_f; do ${printFunction} "$__omp_f" 2>/dev/null; done \\
      | grep -oE '[A-Za-z_][A-Za-z0-9_.-]*' | command sort -u | grep -xF -f <(printf '%s\\n' "$__omp_all") \\
      | grep -vE '${commonFunctionRegex}' | grep -vxF -f "$__omp_kept")
done
while IFS= read -r __omp_f; do ${printFunction} "$__omp_f" 2>/dev/null; done < "$__omp_kept"
rm -f "$__omp_kept"`;

	// Shell options extraction
	const optionsScript = isZsh
		? `
echo "# Shell Options"${append}
setopt 2>/dev/null | sed 's/^/setopt /' | head -n 1000${append}
`
		: `
echo "# Shell Options"${append}
shopt -p 2>/dev/null | head -n 1000${append}
set -o 2>/dev/null | awk '$2 == "on" && $1 !~ /^(onecmd|monitor|restricted)$/ {print "set -o " $1}' | head -n 1000${append}
echo "shopt -s expand_aliases"${append}
`;

	return `
${snapshotPath === undefined ? "" : `SNAPSHOT_FILE=${quotePosixArgument(snapshotPath)}`}

# Snapshot may inline env-var values referenced by captured functions (#3470).
# Defence in depth: (a) JS caller pre-creates the file at 0600 so the shell's
# \`>|\`/\`>>\` redirections truncate/append without changing the inode mode,
# (b) we \`umask 077\` before AND after sourcing the rc so any other file the
# script creates is private even when the rc resets umask to 022, (c) JS
# caller chmods file + dir after the script exits.
umask 077

# Source user's rc file if it exists
${hasRcFile ? `source "${rcFile}" < /dev/null 2>/dev/null${snapshotPath === undefined ? " >/dev/null" : ""}` : "# No user config file to source"}

# Re-tighten umask in case the rc reset it (common \`.bashrc\`/\`.zshrc\` set
# \`umask 022\` for the interactive shell).
umask 077

# Create/clear the snapshot file
echo "# Shell snapshot - generated by omp agent"${snapshotPath === undefined ? "" : ' >| "$SNAPSHOT_FILE"'}

# Unalias everything first to avoid conflicts when sourced
echo "unalias -a 2>/dev/null || true"${append}

# Capture function definitions into a variable so we can both persist them
# and scan their bodies for env-var references (issue #3470).
__omp_funcs=$(
${functionExtractor}
)
${fnEnvHelper}
${initFile ? `printf 'export PATH=%s\\n' "$(__omp_sq_quote "\${PATH-}")"` : `echo "export PATH='$PATH'"`}${append}

echo "# Functions"${append}
printf '%s\\n' "$__omp_funcs"${append}

# Re-export uppercase identifiers referenced by snapshotted functions whose
# value is set in the rc-sourced shell. Without this, activation idioms like
# mise's \`mise()\` -> \`command "$__MISE_EXE" "$@"\` blow up because the helper
# var is lost (issue #3470). Helper definitions are POSIX-shell so the same
# block works for both bash and zsh.
echo "# Captured function environment"${append}
printf '%s\\n' "$__omp_funcs" | __omp_emit_referenced_exports${append}
unset -f __omp_sq_quote __omp_emit_export_for __omp_emit_referenced_exports 2>/dev/null
unset __omp_funcs __omp_qbuf __omp_qout __omp_sq __omp_xv __omp_name 2>/dev/null

${initFile ? `printf '%s\\n' ${quotePosixArgument(initializerApplyBlock(initFile))}` : ""}

${optionsScript}

# Export aliases (limit to 1000)
echo "# Aliases"${append}
# Filter out winpty aliases on Windows to avoid "stdin is not a tty" errors
if [[ "$OSTYPE" == "msys" ]] || [[ "$OSTYPE" == "cygwin" ]]; then
   alias 2>/dev/null | grep -v "='winpty " | grep -vE '${commonAliasRegex}' | sed 's/^alias //g' | sed 's/^/alias -- /' | head -n 1000${append}
else
   alias 2>/dev/null | grep -vE '${commonAliasRegex}' | sed 's/^alias //g' | sed 's/^/alias -- /' | head -n 1000${append}
fi

${
	snapshotPath === undefined
		? `printf '%s\\n' '${MODULES_SNAPSHOT_FOOTER}'`
		: `if [ ! -f "$SNAPSHOT_FILE" ]; then
   echo "Error: Snapshot file was not created" >&2
   exit 1
fi`
}
`.trim();
}

/**
 * Snapshot lines that apply the initializer atomically: only a load that exits
 * 0 has its changed exports and functions replayed, so a load that fails
 * part-way leaves the command environment untouched instead of half-configured.
 */
function initializerApplyBlock(initFile: string): string {
	return `__omp_init_pre=$(export -p)
__omp_init_env=$(
  source ${quotePosixArgument(initFile)} >/dev/null 2>&1 || exit 0
  export -p
  declare -f
)
if [ -n "$__omp_init_env" ]; then
  eval "$(
    while IFS= read -r __omp_init_line; do
      case $'\\n'"$__omp_init_pre"$'\\n' in
      *$'\\n'"$__omp_init_line"$'\\n'*) continue ;;
      esac
      case $__omp_init_line in
      "declare -x SHLVL="* | "declare -x _="* | "declare -x PWD="* | "declare -x OLDPWD="*) continue ;;
      esac
      printf '%s\\n' "$__omp_init_line"
    done <<< "$__omp_init_env"
  )"
fi
unset __omp_init_pre __omp_init_env`;
}

async function createModulesSnapshotFile(name: string, contents: string | Uint8Array): Promise<string> {
	const target = path.join(getAgentCacheSubdir("shell-snapshots"), name);
	return withCacheFallback(target, async file => {
		const dir = path.dirname(file);
		await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
		if (process.platform !== "win32") assertOwnerPrivateDir(dir, "Modules snapshot directory");
		const opened = await fs.promises.open(file, "wx", 0o600);
		try {
			await using handle = opened;
			await handle.writeFile(contents);
			return file;
		} catch (error) {
			await fs.promises.rm(file, { force: true }).catch(() => {});
			throw error;
		}
	});
}

/** Replay Modules without depending on a successful user rc snapshot. */
export async function getOrCreateInitializerSnapshot(initFile: string): Promise<string | null> {
	const cacheKey = `\0${initFile}`;
	const cached = cachedSnapshots.get(cacheKey);
	if (cached) {
		if (fs.existsSync(cached)) return cached;
		cachedSnapshots.delete(cacheKey);
	}
	const inflight = inflightSnapshots.get(cacheKey);
	if (inflight) return inflight;
	const creation = (async () => {
		try {
			const snapshot = await createModulesSnapshotFile(
				`init-${crypto.randomUUID()}.sh`,
				`${initializerApplyBlock(initFile)}\n`,
			);
			cachedSnapshots.set(cacheKey, snapshot);
			return snapshot;
		} catch {
			return null;
		}
	})();
	inflightSnapshots.set(cacheKey, creation);
	try {
		return await creation;
	} finally {
		inflightSnapshots.delete(cacheKey);
	}
}

function rcFileStamp(rcFile: string): string {
	try {
		const stat = fs.statSync(rcFile);
		return `${stat.mtimeMs}:${stat.size}`;
	} catch {
		return "missing";
	}
}

/**
 * Create a shell snapshot, caching the result.
 * Returns the path to the snapshot file, or null if creation failed.
 *
 * Concurrent callers share one in-flight creation. A failure is remembered
 * for {@link SNAPSHOT_FAILURE_RETRY_MS} (or until the rc file or the
 * environment changes), so a slow or broken rc costs one spawn instead of one
 * per bash call.
 *
 * `timeoutMs` is configurable so callers exercising failure handling do not
 * have to wait out the production startup budget.
 * `initFile`, if provided, is sourced on snapshot replay after restoring the
 * user's captured environment and before restoring shell options and aliases.
 */
export async function getOrCreateSnapshot(
	shell: string,
	env: Record<string, string | undefined>,
	timeoutMs = SNAPSHOT_TIMEOUT_MS,
	initFile?: string,
): Promise<string | null> {
	// Skip on Windows (no .bashrc in standard location)
	if (process.platform === "win32") {
		return null;
	}

	const cacheKey = initFile === undefined ? shell : `${shell}\0${initFile}`;
	const cached = cachedSnapshots.get(cacheKey);
	if (cached) {
		// A cleaned-up snapshot must be recreated, never handed to the shell.
		if (fs.existsSync(cached)) return cached;
		cachedSnapshots.delete(cacheKey);
	}

	const inflight = inflightSnapshots.get(cacheKey);
	if (inflight) return inflight;

	const rcFile = getShellConfigFile(shell, env);
	const failure = failedSnapshots.get(cacheKey);
	if (failure) {
		if (
			performance.now() < failure.retryAt &&
			rcFileStamp(rcFile) === failure.rcStamp &&
			Bun.hash(JSON.stringify(env)) === failure.envStamp
		) {
			return null;
		}
		failedSnapshots.delete(cacheKey);
	}

	// Snapshot creation is best-effort: an unexpected throw counts as a failure.
	const attempt = createSnapshot(shell, env, rcFile, timeoutMs, initFile).catch(() => null);
	const creation = attempt.then(snapshotPath => {
		inflightSnapshots.delete(cacheKey);
		if (snapshotPath) {
			cachedSnapshots.set(cacheKey, snapshotPath);
		} else {
			failedSnapshots.set(cacheKey, {
				rcStamp: rcFileStamp(rcFile),
				envStamp: Bun.hash(JSON.stringify(env)),
				retryAt: performance.now() + SNAPSHOT_FAILURE_RETRY_MS,
			});
		}
		return snapshotPath;
	});
	inflightSnapshots.set(cacheKey, creation);
	return creation;
}

async function createSnapshot(
	shell: string,
	env: Record<string, string | undefined>,
	rcFile: string,
	timeoutMs: number,
	initFile?: string,
): Promise<string | null> {
	const shellName = shell.includes("zsh") ? "zsh" : shell.includes("bash") ? "bash" : "sh";
	const name = `snapshot-${shellName}-${crypto.randomUUID()}.sh`;
	let snapshotPath: string | undefined;

	if (initFile === undefined) {
		// Keep ordinary snapshots per-uid in the temp directory: the file may
		// contain captured environment values (#3470).
		const uid = process.getuid?.();
		const snapshotDir = path.join(
			os.tmpdir(),
			uid === undefined ? "omp-shell-snapshots" : `omp-shell-snapshots-${uid}`,
		);
		snapshotPath = path.join(snapshotDir, name);
		try {
			fs.mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
			// `mode` only applies to a fresh mkdir; an existing dir keeps its mode, so
			// chmod it defensively. Ignore EPERM (dir owned by another account).
			try {
				fs.chmodSync(snapshotDir, 0o700);
			} catch {
				// best-effort
			}
			// Pre-create at 0600 so shell redirections preserve the private mode,
			// even if the user's rc file changed the umask.
			fs.writeFileSync(snapshotPath, "", { mode: 0o600 });
		} catch (err) {
			logger.debug("shell-snapshot: snapshot dir unusable", { dir: snapshotDir, err: String(err) });
			return null;
		}
	}

	// Generate and execute snapshot script
	const script = generateSnapshotScript(shell, snapshotPath, rcFile, initFile);

	let succeeded = false;
	try {
		const snapshotEnv = sanitizeSnapshotEnv(env);
		const spawnEnv: Record<string, string> = {};
		for (const [key, value] of Object.entries(snapshotEnv)) {
			if (value !== undefined) {
				spawnEnv[key] = value;
			}
		}
		const child = Bun.spawn([shell, "-c", script], {
			cwd: getSafeProjectCwd(),
			env: spawnEnv,
			stdin: "ignore",
			stdout: snapshotPath === undefined ? "pipe" : "ignore",
			stderr: "ignore",
			timeout: timeoutMs,
			killSignal: "SIGKILL",
		});

		if (snapshotPath === undefined) {
			// Capture once; a failed cache write must never source the user's rc again.
			const [exitCode, bytes] = await Promise.all([child.exited, new Response(child.stdout).arrayBuffer()]);
			const contents = Buffer.from(bytes);
			if (exitCode !== 0 || !contents.subarray(-MODULES_SNAPSHOT_END.length).equals(MODULES_SNAPSHOT_END)) {
				return null;
			}
			return await createModulesSnapshotFile(name, contents);
		}
		await child.exited;
		if (child.exitCode === 0 && fs.existsSync(snapshotPath)) {
			// Defence-in-depth: the script's `umask 077` already locks the file at
			// first write, but chmod again in case the umask didn't take (exotic
			// shells) or a postmortem-restored file ended up looser.
			try {
				fs.chmodSync(snapshotPath, 0o600);
			} catch {
				// best-effort
			}
			succeeded = true;
			return snapshotPath;
		}
	} catch {
		// Snapshot creation failed, proceed without it
	} finally {
		if (!succeeded && snapshotPath !== undefined) {
			try {
				fs.rmSync(snapshotPath, { force: true });
			} catch {
				// best-effort cleanup; force: true ignores ENOENT
			}
		}
	}

	return null;
}

postmortem.register("shell-snapshot", () => {
	for (const snapshotPath of cachedSnapshots.values()) {
		fs.rmSync(snapshotPath, { force: true });
	}
	cachedSnapshots.clear();
});
