#!/usr/bin/env bun

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { COMPILED_EXTERNAL_DEPENDENCIES, compileCodingAgent } from "../packages/coding-agent/scripts/compile-binary";
import type { NativeEmbedTarget } from "../packages/natives/scripts/embed-native";
import { detectHostMusl } from "./host-detect";

interface BinaryTarget extends NativeEmbedTarget {
	id: string;
	target: Bun.Build.CompileTarget;
	outfile: string;
}

const repoRoot = path.join(import.meta.dir, "..");
const binariesDir = path.join(repoRoot, "packages", "coding-agent", "binaries");
const entrypoint = path.join(repoRoot, "packages", "coding-agent", "src", "cli.ts");
// Worker threads re-enter the binary's single CLI host entry.
const { values: args } = parseArgs({
	options: {
		"dry-run": { type: "boolean" },
		"embed-export-viewer": { type: "boolean" },
		targets: { type: "string" },
		"x64-variant": { type: "string" },
	},
});
const isDryRun = args["dry-run"];
const targets: BinaryTarget[] = [
	{
		id: "darwin-arm64",
		platform: "darwin",
		arch: "arm64",
		target: "bun-darwin-arm64",
		outfile: "packages/coding-agent/binaries/omp-darwin-arm64",
	},
	{
		id: "darwin-x64",
		platform: "darwin",
		arch: "x64",
		target: "bun-darwin-x64",
		outfile: "packages/coding-agent/binaries/omp-darwin-x64",
	},
	{
		id: "linux-x64",
		platform: "linux",
		arch: "x64",
		target: "bun-linux-x64-baseline",
		outfile: "packages/coding-agent/binaries/omp-linux-x64",
	},
	{
		id: "linux-arm64",
		platform: "linux",
		arch: "arm64",
		target: "bun-linux-arm64",
		outfile: "packages/coding-agent/binaries/omp-linux-arm64",
	},
	{
		id: "linux-musl-x64",
		platform: "linux",
		arch: "x64",
		target: "bun-linux-x64-baseline-musl",
		outfile: "packages/coding-agent/binaries/omp-linux-musl-x64",
	},
	{
		id: "linux-musl-arm64",
		platform: "linux",
		arch: "arm64",
		target: "bun-linux-arm64-musl",
		outfile: "packages/coding-agent/binaries/omp-linux-musl-arm64",
	},
	{
		id: "win32-x64",
		platform: "win32",
		arch: "x64",
		target: "bun-windows-x64-baseline",
		outfile: "packages/coding-agent/binaries/omp-windows-x64.exe",
	},
	{
		id: "win32-arm64",
		platform: "win32",
		arch: "arm64",
		target: "bun-windows-arm64",
		outfile: "packages/coding-agent/binaries/omp-windows-arm64.exe",
	},
];

function parseRequestedTargets(): Set<string> | null {
	const flagValue = args.targets ?? Bun.env.RELEASE_TARGETS;

	if (!flagValue) {
		return null;
	}

	return new Set(
		flagValue
			.split(",")
			.map(value => value.trim())
			.filter(Boolean),
	);
}

function withX64Variant(target: BinaryTarget, x64Variant: "baseline" | "modern"): BinaryTarget {
	if (target.id !== "linux-x64" && target.id !== "win32-x64") {
		throw new Error(`--x64-variant is not supported for ${target.id}. Select linux-x64 or win32-x64.`);
	}
	const platform = target.id === "win32-x64" ? "windows" : "linux";
	return {
		...target,
		x64Variant,
		target: x64Variant === "baseline" ? target.target : `bun-${platform}-x64`,
	};
}

function shouldAdhocSignDarwinBinary(target: BinaryTarget): boolean {
	return target.platform === "darwin" && process.platform === "darwin";
}

async function runCommand(command: string[], cwd: string): Promise<void> {
	const proc = Bun.spawn(command, {
		cwd,
		stdout: "inherit",
		stderr: "inherit",
	});
	const exitCode = await proc.exited;
	if (exitCode !== 0) {
		throw new Error(`Command failed with exit code ${exitCode}: ${command.join(" ")}`);
	}
}

async function buildBinary(target: BinaryTarget): Promise<void> {
	// Bun 1.5 can only generate AOT code for the running platform, architecture and libc.
	const aot =
		target.platform === process.platform &&
		target.arch === process.arch &&
		(target.platform !== "linux" || target.target.endsWith("-musl") === detectHostMusl());
	console.log(`Building ${target.outfile} (${aot ? "AOT" : "cross-compiled bytecode"})...`);
	if (isDryRun) {
		// Report the intended ISA; only an explicit override selects by filename suffix.
		const variant = target.x64Variant ?? (target.arch === "x64" ? "baseline" : "default");
		console.log(
			`DRY RUN Bun.build target=${target.target} outfile=${target.outfile} native=${target.platform}-${target.arch}:${variant} external=${COMPILED_EXTERNAL_DEPENDENCIES.join(",")} export-viewer=${args["embed-export-viewer"] ? "embedded" : "hosted"}`,
		);
		return;
	}

	await compileCodingAgent({
		repoRoot,
		entrypoint,
		outfile: path.join(repoRoot, target.outfile),
		native: target,
		target: target.target,
		aot,
		minifyIdentifiers: true,
		embedExportViewer: args["embed-export-viewer"],
		skipBuiltinCodesign: shouldAdhocSignDarwinBinary(target),
	});
	// Bun 1.3.12 emits a truncated Mach-O signature on darwin builds.
	if (shouldAdhocSignDarwinBinary(target)) {
		await runCommand(
			[
				"codesign",
				"--force",
				"--sign",
				"-",
				"--entitlements",
				path.join(repoRoot, "scripts", "macos-entitlements.plist"),
				path.join(repoRoot, target.outfile),
			],
			repoRoot,
		);
	}
}

async function generateBundle(): Promise<void> {
	if (isDryRun) {
		console.log("DRY RUN bun run gen:stats");
		console.log("DRY RUN bun --cwd=packages/collab-web run gen:export-viewer");
		return;
	}
	await runCommand(["bun", "run", "gen:stats"], repoRoot);
	await runCommand(["bun", "--cwd=packages/collab-web", "run", "gen:export-viewer"], repoRoot);
}

async function resetArtifacts(): Promise<void> {
	if (isDryRun) {
		console.log("DRY RUN bun run gen:stats:reset");
		return;
	}
	await runCommand(["bun", "run", "gen:stats:reset"], repoRoot);
}

async function main(): Promise<void> {
	const requestedTargets = parseRequestedTargets();
	const selectedTargets = requestedTargets ? targets.filter(target => requestedTargets.has(target.id)) : targets;

	if (requestedTargets) {
		const unknownTargets = [...requestedTargets].filter(
			requestedTarget => !targets.some(target => target.id === requestedTarget),
		);
		if (unknownTargets.length > 0) {
			throw new Error(`Unknown release target(s): ${unknownTargets.join(", ")}`);
		}
	}

	if (selectedTargets.length === 0) {
		throw new Error("No release targets selected.");
	}

	const variant = args["x64-variant"];
	if (variant !== undefined && variant !== "baseline" && variant !== "modern") {
		throw new Error(`Unknown x64 variant: ${variant}. Expected baseline or modern.`);
	}
	const buildTargets =
		variant === undefined ? selectedTargets : selectedTargets.map(target => withX64Variant(target, variant));

	// With no selection, a dry run lists the full matrix for discovery. A real
	// build cannot resolve two libc variants from one canonical addon filename.
	if (requestedTargets || !isDryRun) {
		for (const arch of ["x64", "arm64"]) {
			const gnu = `linux-${arch}`;
			const musl = `linux-musl-${arch}`;
			if (buildTargets.some(target => target.id === gnu) && buildTargets.some(target => target.id === musl)) {
				throw new Error(
					`Release targets ${gnu} and ${musl} share the same native addon filename. Stage and build them separately with --targets or RELEASE_TARGETS.`,
				);
			}
		}
	}

	if (!isDryRun) await fs.mkdir(binariesDir, { recursive: true });
	// Generate inside the try so resetArtifacts() always restores the empty
	// checked-in placeholders, even if a generate or build step throws.
	try {
		await generateBundle();
		for (const target of buildTargets) {
			await buildBinary(target);
		}
	} finally {
		await resetArtifacts();
	}
}

await main();
