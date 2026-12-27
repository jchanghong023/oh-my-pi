#!/usr/bin/env bun

import * as path from "node:path";
import { $ } from "bun";
import { openTestLog, type TestLog } from "./test-log";

const RUST_AFFECTING_FILE_NAMES = [
	"Cargo.toml",
	"Cargo.lock",
	"build.rs",
	"rust-toolchain",
	"rust-toolchain.toml",
	"clippy.toml",
	".clippy.toml",
	"rustfmt.toml",
	".rustfmt.toml",
] as const satisfies readonly string[];
// Remote-tracking trunks the branch is diffed against (a local `main` can carry the commits being checked).
const TRUNKS = ["upstream/main", "origin/main"] as const satisfies readonly string[];
// Vendored path-patched crates are workspace members for Bazel hermeticity
// (path-patch rendering is machine-local), but cargo dev tasks keep their
// historical scope: the forks are not held to workspace format/lint/test gates.
//
// omp-builtins is NOT excluded. It is first-party, and although it opts out of
// the workspace's pedantic/nursery lints in its own manifest (most of it is
// ported third-party code), it is held to default clippy and to zero rustc
// warnings like everything else.
const VENDORED_FORK_EXCLUDES = [
	"--exclude",
	"candle-metal-kernels",
	"--exclude",
	"jaq-core",
	"--exclude",
	"jaq-json",
	"--exclude",
	"jaq-std",
	"--exclude",
	"napi",
] as const satisfies readonly string[];
// grep-searcher's upstream ripgrep code predates the workspace clippy policy, but
// the fork's own `search_push` (src/searcher/push.rs, see its README.md) carries
// tests, so it is exempt from the lint gates only and still runs under test:rs.
const LINT_EXEMPT_FORK_EXCLUDES = [
	...VENDORED_FORK_EXCLUDES,
	"--exclude",
	"grep-searcher",
] as const satisfies readonly string[];
const NEXTEST_WORKSPACE = ["cargo", "nextest", "run", "--workspace", ...VENDORED_FORK_EXCLUDES] as const;
const TASK_COMMANDS = {
	"check:rs": [
		["cargo", "fmt", "--all", "--", "--check"],
		["cargo", "clippy", "--workspace", ...LINT_EXEMPT_FORK_EXCLUDES, "--no-deps", "--", "-D", "warnings"],
	],
	"fix:rs": [
		["cargo", "fmt", "--all"],
		[
			"cargo",
			"clippy",
			"--workspace",
			...LINT_EXEMPT_FORK_EXCLUDES,
			"--fix",
			"--allow-dirty",
			"--no-deps",
			"--allow-staged",
			"--allow-no-vcs",
		],
	],
	"fmt:rs": [["cargo", "fmt", "--all"]],
	"lint:rs": [["cargo", "clippy", "--workspace", ...LINT_EXEMPT_FORK_EXCLUDES, "--no-deps", "--", "-D", "warnings"]],
	"test:rs": [
		[...NEXTEST_WORKSPACE, "--status-level=fail", "--final-status-level=fail"],
		// nextest cannot run doctests (no stable libtest-json interface for
		// them), so they need their own libtest pass. It runs every runnable
		// doctest in the workspace's lib crates; today that is tree-sitter-go's
		// one example, since omp-natives is a `cdylib`, which rustdoc refuses to
		// collect doctests from, and omp-builtins' 16 examples are `ignore`d
		// vendored uutils docs. `--doc` overrides a crate's own
		// `doctest = false`, so a vendored crate whose examples do not compile
		// (napi-rs's) has to be in VENDORED_FORK_EXCLUDES.
		["cargo", "test", "--doc", "--workspace", ...VENDORED_FORK_EXCLUDES],
	],
} as const satisfies Record<string, readonly (readonly string[])[]>;

type RustTaskName = keyof typeof TASK_COMMANDS;

const repoRoot = path.join(import.meta.dir, "..");
const taskName = process.argv[2];

if (!isRustTaskName(taskName)) {
	console.error(`Unknown Rust task: ${taskName ?? "(missing)"}`);
	process.exit(1);
}

process.exit(await runTask(taskName));

async function runTask(taskName: RustTaskName): Promise<number> {
	// Explicit nextest selectors run only the selected Rust tests, not the separate doctest pass.
	const testArgs = taskName === "test:rs" ? process.argv.slice(3) : [];
	const localFullTest =
		taskName === "test:rs" &&
		testArgs.length === 0 &&
		Bun.env.GITHUB_ACTIONS !== "true" &&
		Bun.env.OMP_TEST_CI !== "1";
	const decision = taskName === "fmt:rs" ? undefined : await decideWhetherToRun();
	const message = decision ? `${decision.run ? "Running" : "Skipping"} ${taskName}: ${decision.reason}` : undefined;
	if (message) console.log(message);
	if (decision?.run === false) return 0;

	const log = localFullTest ? openTestLog(repoRoot, "rs") : undefined;
	try {
		if (log && message) log.write(`${message}\n`);
		const cargoBinary = await resolveCargoBinary();
		if (log) return await runLocalTests(cargoBinary, log);

		const commands = testArgs.length > 0 ? [[...TASK_COMMANDS["test:rs"][0], ...testArgs]] : TASK_COMMANDS[taskName];
		for (const command of commands) {
			const exitCode = await runCommand(cargoBinary, command);
			if (exitCode !== 0) return exitCode ?? 1;
		}
		return 0;
	} finally {
		log?.close();
	}
}

async function runLocalTests(cargoBinary: string, log: TestLog): Promise<number> {
	const preflight = await runCommand(cargoBinary, ["cargo", "nextest", "--version"], log);
	// If cargo itself could not launch, neither phase can run.
	if (preflight === undefined) return 1;

	let nextest = preflight;
	if (preflight === 0) {
		nextest =
			(await runCommand(
				cargoBinary,
				[
					...NEXTEST_WORKSPACE,
					"--status-level=pass",
					"--final-status-level=fail",
					"--success-output=immediate",
					"--failure-output=immediate-final",
				],
				log,
			)) ?? 1;
	} else {
		reportTestBlock(
			log,
			`Skipping Nextest: cargo nextest --version failed with exit code ${preflight}; continuing with doctests`,
		);
	}

	const doctest = await runCommand(cargoBinary, TASK_COMMANDS["test:rs"][1], log);
	return nextest || (doctest ?? 1);
}

function reportTestBlock(log: TestLog, reason: string): void {
	const message = `test:rs: ${reason} (see .tmp/test-rs.log)`;
	console.error(message);
	log.write(`${message}\n`);
}

function isRustTaskName(value: string | undefined): value is RustTaskName {
	return value != null && value in TASK_COMMANDS;
}

interface RunDecision {
	run: boolean;
	/** Printed as one line, so a skipped Rust gate is never silent. */
	reason: string;
}

type GitResult = { ok: true; text: string } | { ok: false; error: string };

/**
 * Runs unless the branch provably changed nothing Rust builds from since its merge base with a trunk.
 * `CI` is not read: omp exports `CI=true` into every agent command. GitHub Actions and
 * `OMP_FORCE_RUST_TASKS=1` force a run.
 */
async function decideWhetherToRun(): Promise<RunDecision> {
	if (isEnabled(Bun.env.OMP_FORCE_RUST_TASKS)) return { run: true, reason: "OMP_FORCE_RUST_TASKS is set." };
	// A CI job on `main` has an empty branch diff by definition and must still check everything.
	if (Bun.env.GITHUB_ACTIONS === "true") return { run: true, reason: "running in GitHub Actions." };
	const changed = await changedPathsSinceTrunk();
	if (typeof changed === "string")
		return { run: true, reason: `cannot tell what this checkout changed (${changed}).` };
	const rust = changed.filter(isRustAffectingPath);
	if (rust.length === 0) {
		return {
			run: false,
			reason:
				"no Rust-affecting change since the merge base with main. Set OMP_FORCE_RUST_TASKS=1 to run it anyway.",
		};
	}
	return {
		run: true,
		reason: `${JSON.stringify(rust[0])}${rust.length > 1 ? ` and ${rust.length - 1} more` : ""} changed.`,
	};
}

function isEnabled(value: string | undefined): boolean {
	if (!value) return false;
	const normalized = value.trim().toLowerCase();
	return normalized !== "" && normalized !== "0" && normalized !== "false";
}

/**
 * Paths changed since the merge base with each fetched trunk (three-dot, so the trunk's newer commits
 * do not count), plus uncommitted and untracked files; a string says why that cannot be known.
 */
async function changedPathsSinceTrunk(): Promise<string[] | string> {
	const shallow = await git("rev-parse", "--is-shallow-repository");
	if (!shallow.ok) return shallow.error;
	// A shallow clone can report a stale merge base.
	if (shallow.text.trim() === "true") return "shallow clone; run git fetch --unshallow";
	// `--untracked-files=all` lists a new crate's files instead of one `crates/new/` entry.
	const status = await git("status", "--porcelain", "-z", "--untracked-files=all");
	if (!status.ok) return status.error;
	const paths = getChangedPathsFromPorcelain(status.text);
	let diffed = false;
	for (const trunk of TRUNKS) {
		const base = await git("merge-base", "HEAD", `refs/remotes/${trunk}`);
		if (!base.ok) continue;
		diffed = true;
		// `--no-renames` reports both sides, so moving a file out of a crate still counts.
		const committed = await git("diff", "--no-renames", "--name-only", "-z", base.text.trim(), "HEAD");
		if (!committed.ok) return committed.error;
		paths.push(...committed.text.split("\0").filter(Boolean));
	}
	return diffed ? paths : `no fetched ${TRUNKS.join(" or ")}`;
}

async function git(...args: string[]): Promise<GitResult> {
	const result = await $`git ${args}`.cwd(repoRoot).quiet().nothrow();
	if (result.exitCode === 0) return { ok: true, text: result.text() };
	const firstLine = result.stderr.toString().trim().split("\n")[0];
	return { ok: false, error: `git ${args[0]}: ${firstLine || `exit ${result.exitCode}`}` };
}

function getChangedPathsFromPorcelain(porcelain: string): string[] {
	const entries = porcelain.split("\0").filter(Boolean);
	const changedPaths: string[] = [];

	for (let index = 0; index < entries.length; index += 1) {
		const entry = entries[index];
		if (entry.length < 4) continue;

		const status = entry.slice(0, 2);
		const changedPath = entry.slice(3);
		if (changedPath !== "") {
			changedPaths.push(changedPath);
		}

		if (status.includes("R") || status.includes("C")) {
			const renamedPath = entries[index + 1];
			if (renamedPath) {
				changedPaths.push(renamedPath);
				index += 1;
			}
		}
	}

	return changedPaths;
}

function isRustAffectingPath(changedPath: string): boolean {
	const normalized = changedPath.replace(/\\/g, "/");
	const fileName = normalized.slice(normalized.lastIndexOf("/") + 1);
	return (
		normalized.endsWith(".rs") ||
		// Everything under crates/ feeds a crate: fixtures, include_bytes! data, grammars build.rs compiles.
		normalized.startsWith("crates/") ||
		normalized.startsWith(".cargo/") ||
		// `test:rs` is `cargo nextest run`, which reads its filters and scheduling from here.
		normalized === ".config/nextest.toml" ||
		isOneOf(fileName, RUST_AFFECTING_FILE_NAMES)
	);
}

function isOneOf<T extends string>(value: string, values: readonly T[]): value is T {
	return values.some(entry => entry === value);
}

async function resolveCargoBinary(): Promise<string> {
	// On macOS runners, Homebrew's `rustup-init` binary is on PATH before the
	// rustup proxies in `$CARGO_HOME/bin`, and invoking it as `cargo` falls
	// through to its installer mode ("unexpected argument 'nextest' found").
	// Ask rustup directly for the cargo binary of the repository's toolchain.
	// rustup lets RUSTUP_TOOLCHAIN override `rust-toolchain.toml`, and a
	// caller's shell can carry one (mise exports its global rust pin into every
	// shell it starts), so it is left out here: the gates are the pinned
	// toolchain's, whatever toolchain the caller's shell names.
	const env: Record<string, string | undefined> = { ...process.env };
	delete env.RUSTUP_TOOLCHAIN;
	const result = await $`rustup which cargo`.cwd(repoRoot).env(env).quiet().nothrow();
	if (result.exitCode === 0) {
		const resolved = result.stdout.toString().trim();
		if (resolved !== "") return resolved;
	}
	return "cargo";
}

/**
 * The rustup toolchain a resolved cargo belongs to, read from its path
 * (`<RUSTUP_HOME>/toolchains/<toolchain>/bin/cargo`), or `undefined` when the
 * cargo is not a rustup toolchain's own binary.
 */
function toolchainOfCargo(cargo: string): string | undefined {
	const bin = path.dirname(cargo);
	const toolchainDir = path.dirname(bin);
	if (path.basename(bin) !== "bin" || path.basename(path.dirname(toolchainDir)) !== "toolchains") return undefined;
	return path.basename(toolchainDir);
}

async function runCommand(cargoBinary: string, command: readonly string[], log?: TestLog): Promise<number | undefined> {
	const [head, ...rest] = command;
	const isCargo = head === "cargo";
	const argv = isCargo ? [cargoBinary, ...rest] : [head, ...rest];
	const env: Record<string, string> = { ...(process.env as Record<string, string>) };
	if (isCargo) {
		// Cargo subprocesses (notably `rustc -vV` from `cargo metadata`) resolve
		// via PATH; ensure the active toolchain bin dir wins over Homebrew's
		// rustup-init shadow on macOS runners.
		const toolchainBin = path.dirname(cargoBinary);
		const pathSep = process.platform === "win32" ? ";" : ":";
		const currentPath = env.PATH ?? env.Path ?? "";
		env.PATH = currentPath === "" ? toolchainBin : `${toolchainBin}${pathSep}${currentPath}`;
		// cargo looks for its `fmt` and `clippy` subcommands in `$CARGO_HOME/bin`
		// before PATH when PATH does not name that directory, and the rustup
		// proxies there take their toolchain from RUSTUP_TOOLCHAIN when it is
		// set. A caller's RUSTUP_TOOLCHAIN (mise exports its global rust pin into
		// every shell it starts) then runs another toolchain's rustfmt and clippy
		// than the cargo resolved above. Name that cargo's own toolchain, so one
		// toolchain runs the whole task.
		const toolchain = toolchainOfCargo(cargoBinary);
		if (toolchain !== undefined) env.RUSTUP_TOOLCHAIN = toolchain;
	}
	if (log && isCargo && rest[0] === "test") {
		// Use rustdoc's own flag so it doesn't discard successful doctest subprocess output.
		const encoded = env.CARGO_ENCODED_RUSTDOCFLAGS;
		if (encoded !== undefined) {
			env.CARGO_ENCODED_RUSTDOCFLAGS = `${encoded ? `${encoded}\x1f` : ""}-Zunstable-options\x1f--no-capture`;
		} else {
			env.RUSTDOCFLAGS = `${env.RUSTDOCFLAGS ?? ""} -Zunstable-options --no-capture`.trimStart();
		}
	}
	const commandLine = log && argv.join(" ");
	if (log) log.write(`\n$ ${commandLine}\n`);
	let exitCode: number;
	try {
		const proc = Bun.spawn(argv, {
			cwd: repoRoot,
			env,
			stdin: "inherit",
			stdout: log?.fd ?? "inherit",
			stderr: log?.fd ?? "inherit",
		});
		exitCode = await proc.exited;
	} catch (error) {
		if (!log) throw error;
		reportTestBlock(log, `failed to launch ${commandLine}: ${error}`);
		return undefined;
	}
	log?.write(`\nExit code: ${exitCode}\n`);
	return exitCode;
}
