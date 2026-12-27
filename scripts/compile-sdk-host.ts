import * as path from "node:path";
import { detectHostMusl } from "./host-detect";

const root = path.resolve(import.meta.dir, "..");
const args = process.argv.slice(2);
const compile = args[0] === "--prepared";
const [entrypoint, outfile, extra] = compile ? args.slice(1) : args;
if (!entrypoint || !outfile || extra !== undefined) {
	throw new Error("Usage: bun scripts/compile-sdk-host.ts <entry.ts> <output>");
}
const sdk: { bun: string; platform: string; arch: string; libc?: "glibc" | "musl" } = await Bun.file(
	path.join(root, "omp-sdk.json"),
).json();
const libc = process.platform === "linux" ? (detectHostMusl() ? "musl" : "glibc") : undefined;
if (sdk.bun !== Bun.version || sdk.platform !== process.platform || sdk.arch !== process.arch || sdk.libc !== libc) {
	throw new Error(`OMP SDK requires Bun ${sdk.bun} on ${sdk.platform}-${sdk.arch}${sdk.libc ? ` (${sdk.libc})` : ""}`);
}

async function run(...args: string[]): Promise<void> {
	const child = Bun.spawn([process.execPath, ...args], { cwd: root, stdout: "inherit", stderr: "inherit" });
	if ((await child.exited) !== 0) throw new Error(`bun ${args.join(" ")} failed`);
}

if (compile) {
	const { compileCodingAgent } = await import("../packages/coding-agent/scripts/compile-binary");
	await compileCodingAgent({
		repoRoot: root,
		entrypoint: path.resolve(entrypoint),
		workerEntrypoint: path.join(root, "packages/coding-agent/src/eval/js/worker-entry.ts"),
		outfile: path.resolve(outfile),
		native: { platform: sdk.platform, arch: sdk.arch },
		target: libc === "musl" ? "bun-linux-x64-baseline-musl" : libc === "glibc" ? "bun-linux-x64-baseline" : undefined,
	});
} else {
	// Bun can cache missing module paths before installation, so compile in a fresh process.
	await run("install", "--frozen-lockfile", "--ignore-scripts");
	await run("--cwd=packages/stats", "run", "gen:stats");
	await run("--cwd=packages/collab-web", "run", "gen:export-viewer");
	await run(import.meta.path, "--prepared", path.resolve(entrypoint), path.resolve(outfile));
}
