import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { cnbBinaryBuildArgs } from "./cnb-build";

const root = path.resolve(import.meta.dir, "..");
const builder = "scripts/ci-release-build-binaries.ts";

async function dryRun(args: string[], releaseTargets = "") {
	const child = Bun.spawn([process.execPath, ...args, "--dry-run"], {
		cwd: root,
		env: { ...process.env, RELEASE_TARGETS: releaseTargets },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
	const plans = Array.from(stdout.matchAll(/^DRY RUN Bun\.build target=(\S+) outfile=(\S+) native=(\S+) /gm), match =>
		match.slice(1),
	);
	return { exitCode, plans, stderr };
}

const matrix = [
	["darwin-arm64", "bun-darwin-arm64", "omp-darwin-arm64", "darwin-arm64:default"],
	["darwin-x64", "bun-darwin-x64", "omp-darwin-x64", "darwin-x64:baseline"],
	["linux-x64", "bun-linux-x64-baseline", "omp-linux-x64", "linux-x64:baseline"],
	["linux-arm64", "bun-linux-arm64", "omp-linux-arm64", "linux-arm64:default"],
	["linux-musl-x64", "bun-linux-x64-baseline-musl", "omp-linux-musl-x64", "linux-x64:baseline"],
	["linux-musl-arm64", "bun-linux-arm64-musl", "omp-linux-musl-arm64", "linux-arm64:default"],
	["win32-x64", "bun-windows-x64-baseline", "omp-windows-x64.exe", "win32-x64:baseline"],
	["win32-arm64", "bun-windows-arm64", "omp-windows-arm64.exe", "win32-arm64:default"],
];

it.each(matrix)("plans the GitHub matrix target %s from RELEASE_TARGETS", async (id, target, binary, native) => {
	expect(await dryRun([builder], id)).toMatchObject({
		exitCode: 0,
		plans: [[target, `packages/coding-agent/binaries/${binary}`, native]],
	});
});

it("plans the Metaharness ARM64 guest from the explicit target list", async () => {
	expect(await dryRun([builder, "--targets", "linux-arm64"], "win32-x64")).toMatchObject({
		exitCode: 0,
		plans: [["bun-linux-arm64", "packages/coding-agent/binaries/omp-linux-arm64", "linux-arm64:default"]],
	});
});

for (const [platform, target, binary, native] of [
	["linux", "bun-linux-x64-baseline", "omp-linux-x64", "linux-x64:baseline"],
	["win32", "bun-windows-x64", "omp-windows-x64.exe", "win32-x64:modern"],
] as const) {
	it(`plans only the CNB ${platform} binary with its release addon ISA`, async () => {
		expect(await dryRun(cnbBinaryBuildArgs(platform), "linux-arm64,win32-arm64")).toMatchObject({
			exitCode: 0,
			plans: [[target, `packages/coding-agent/binaries/${binary}`, native]],
		});
	});
}

it("rejects an unsupported target instead of partially building the request", async () => {
	const result = await dryRun([builder, "--targets=linux-arm64,freebsd-x64"]);
	expect(result.exitCode).not.toBe(0);
	expect(result.stderr).toContain("Unknown release target(s): freebsd-x64");
	expect(result.plans).toEqual([]);
});

it("rejects an x64 variant override for an ARM64 target", async () => {
	const result = await dryRun([builder, "--targets", "linux-arm64", "--x64-variant", "modern"]);
	expect(result.exitCode).not.toBe(0);
	expect(result.stderr).toContain("--x64-variant is not supported for linux-arm64");
	expect(result.plans).toEqual([]);
});

it("lists every matrix target in an untargeted dry run", async () => {
	expect(await dryRun([builder])).toMatchObject({
		exitCode: 0,
		plans: matrix.map(([, target, binary, native]) => [target, `packages/coding-agent/binaries/${binary}`, native]),
	});
});

it.each([
	["linux-x64", "linux-musl-x64"],
	["linux-arm64", "linux-musl-arm64"],
])("rejects %s and %s before planning either binary", async (gnu, musl) => {
	const result = await dryRun([builder, "--targets", `${gnu},${musl}`]);
	expect(result.exitCode).not.toBe(0);
	expect(result.stderr).toContain(`Release targets ${gnu} and ${musl} share the same native addon filename`);
	expect(result.plans).toEqual([]);
});

it("plans GNU and musl together when they use different addon filenames", async () => {
	expect(await dryRun([builder, "--targets", "linux-x64,linux-musl-arm64"])).toMatchObject({
		exitCode: 0,
		plans: [
			["bun-linux-x64-baseline", "packages/coding-agent/binaries/omp-linux-x64", "linux-x64:baseline"],
			["bun-linux-arm64-musl", "packages/coding-agent/binaries/omp-linux-musl-arm64", "linux-arm64:default"],
		],
	});
});

const supportsSdk = (process.platform === "win32" || process.platform === "linux") && process.arch === "x64";

for (const [label, wrongVersion, diagnostic] of [
	["missing", false, /No SDK native addon/],
	["version-mismatched", true, /does not match pi-natives/],
] as const) {
	it.skipIf(!supportsSdk)(`does not leave an SDK ZIP when the release addon is ${label}`, async () => {
		const work = await fs.mkdtemp(path.join(os.tmpdir(), "omp-pack-sdk-test-"));
		try {
			const native = path.join(work, "native");
			const output = path.join(work, "output");
			await Promise.all([fs.mkdir(native), fs.mkdir(output)]);
			if (wrongVersion) {
				const manifest = await Bun.file(path.join(root, "packages/natives/package.json")).json();
				const stale = manifest.version === "0.0.0" ? "0.0.1" : "0.0.0";
				const variant = process.platform === "win32" ? "modern" : "baseline";
				await fs.writeFile(
					path.join(native, `pi_natives.${process.platform}-x64-${variant}.node`),
					`PI_NATIVES_VERSION_STAMP:${stale}`.padEnd(64, "\0"),
				);
			}
			const pack = path.join(import.meta.dir, "pack-sdk.ts");
			const child = Bun.spawn([process.execPath, "--no-install", pack, path.join(output, "sdk.zip")], {
				cwd: work,
				env: { ...process.env, OMP_RELEASE_NATIVE_DIR: native },
				stdout: "pipe",
				stderr: "pipe",
			});
			const [exitCode, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
			expect(exitCode).not.toBe(0);
			expect(stderr).toMatch(diagnostic);
			expect(stdout).not.toContain("SHA-256:");
			expect(await fs.readdir(output)).toEqual([]);
		} finally {
			await fs.rm(work, { recursive: true, force: true });
		}
	});
}
