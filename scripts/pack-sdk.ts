import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils/fs-error";
import {
	CNB_RELEASE_ARCH,
	CNB_RELEASE_PLATFORMS,
	sdkArchiveName,
} from "../packages/coding-agent/src/cli/cnb-release-contract";
import { containsLegacyVersionSentinel, containsVersionStamp } from "../packages/natives/native/version-sentinel.js";
import { verifyHostAddonLoads } from "./bazel-natives";
import { detectHostMusl } from "./host-detect";

const root = path.resolve(import.meta.dir, "..");
const nativePath = "packages/natives/native";
const runtimeBenchPrompts = "packages/coding-agent/src/prompts/bench/";
const benchmarkWorkspace = "packages/typescript-edit-benchmark/";
const sdkInputs = [
	"LICENSE",
	"README.md",
	"bun.lock",
	"bunfig.toml",
	"package.json",
	"tsconfig*.json",
	"types",
	"patches",
	"packages",
	"docs",
	"python/robomp/web/package.json",
	"scripts/compile-sdk-host.ts",
	"scripts/host-detect.ts",
	"vendor/openspec",
];

async function git(...args: string[]): Promise<string> {
	const child = Bun.spawn(["git", ...args], { cwd: root, stdout: "pipe", stderr: "inherit" });
	const result = await child.stdout.text();
	if ((await child.exited) !== 0) throw new Error(`git ${args[0]} failed in ${root}`);
	return result;
}

function isSdkInput(name: string): boolean {
	return (
		!!name &&
		// Keep the workspace manifest for frozen-lockfile installs, not its benchmark sources or fixtures.
		(!name.startsWith(benchmarkWorkspace) || name === `${benchmarkWorkspace}package.json`) &&
		// The CLI imports these templates at runtime; they are not repository benchmark fixtures.
		(name.startsWith(runtimeBenchPrompts) || !/(?:^|\/)(?:bench|test|examples)\//.test(name)) &&
		!/\.(?:test|bench|examples)\.[^/]+$/.test(name) &&
		!name.startsWith("packages/coding-agent/scripts/bench-") &&
		!name.startsWith("packages/snapcompact/research/") &&
		!name.startsWith("packages/metaharness/adapters/scope/tasks/") &&
		!(name.startsWith(`${nativePath}/pi_natives.`) && name.endsWith(".node"))
	);
}

async function verifySdkSource(commit: string): Promise<void> {
	const changed = await git(
		"status",
		"--porcelain=v1",
		"-z",
		"--untracked-files=no",
		"--no-renames",
		"--",
		...sdkInputs,
	);
	const dirty = changed.split("\0").find(entry => isSdkInput(entry.slice(3)));
	if (dirty || (await git("rev-parse", "HEAD")).trim() !== commit) {
		throw new Error(
			"SDK source has staged or unstaged changes, or HEAD changed; commit or restore SDK changes before packing.",
		);
	}
}

async function pack(output: string | undefined): Promise<void> {
	const { platform, arch } = process;
	if (
		(platform !== "win32" && platform !== "linux") ||
		arch !== CNB_RELEASE_ARCH ||
		(output !== undefined && !output.toLowerCase().endsWith(".zip"))
	) {
		throw new Error("Usage on Windows or Linux x64: bun run pack:sdk [output.zip]");
	}
	const { target, canonicalAddon, releaseAddon, localAddons } = CNB_RELEASE_PLATFORMS[platform];
	const commit = (await git("rev-parse", "HEAD")).trim();
	const [version, natives] = (await Promise.all([
		Bun.file(path.join(root, "packages/coding-agent/package.json")).json(),
		Bun.file(path.join(root, "packages/natives/package.json")).json(),
	])) as [{ version: string }, { version: string }];
	const out = path.resolve(output ?? path.join(root, "dist", sdkArchiveName(`${version.version}-${target}`)));
	const releaseNativeDir = process.env.OMP_RELEASE_NATIVE_DIR;
	const addonDir = path.resolve(root, releaseNativeDir || nativePath);
	const local = releaseNativeDir === undefined;
	const expected = local ? localAddons : [releaseAddon];
	const present = await fs.readdir(addonDir).catch(error => {
		if (!isEnoent(error)) throw error;
		return [];
	});
	let addonBytes: Uint8Array | undefined;
	let stamped = false;
	let mismatched: string | undefined;
	for (const name of expected) {
		if (!present.includes(name)) continue;
		const bytes = await Bun.file(path.join(addonDir, name)).bytes();
		stamped = containsVersionStamp(bytes, natives.version);
		if (stamped || containsLegacyVersionSentinel(bytes, natives.version)) {
			addonBytes = bytes;
			break;
		}
		mismatched ??= name;
	}
	if (!addonBytes) {
		if (mismatched) {
			throw new Error(
				`${mismatched} does not match pi-natives ${natives.version}; rebuild the addon before packing.`,
			);
		}
		const action = local
			? "Build the native addon before packing."
			: "Set OMP_RELEASE_NATIVE_DIR to the directory containing the release addon.";
		throw new Error(`No SDK native addon in ${addonDir}. Expected ${expected.join(" or ")}. ${action}`);
	}

	// The build graph includes workspace-relative imports (browser relay and virtual modules).
	await verifySdkSource(commit);
	const files = (await git("ls-files", "--cached", "-z", "--", ...sdkInputs)).split("\0").filter(isSdkInput);
	const stage = await fs.mkdtemp(path.join(os.tmpdir(), "omp-sdk-"));
	const temporary = path.join(path.dirname(out), `.omp-sdk-${randomUUID()}.zip`);
	try {
		await fs.mkdir(path.dirname(out), { recursive: true });
		await Promise.all(
			[...new Set([...files.map(name => path.dirname(name)), nativePath])].map(dir =>
				fs.mkdir(path.join(stage, dir), { recursive: true }),
			),
		);
		for (let index = 0; index < files.length; index += 64) {
			await Promise.all(
				files.slice(index, index + 64).map(name => fs.copyFile(path.join(root, name), path.join(stage, name))),
			);
		}
		await verifySdkSource(commit);
		// Verify the exact addon bytes that will ship, under the filename the SDK loader probes.
		const stagedAddon = path.join(stage, nativePath, canonicalAddon);
		await Bun.write(stagedAddon, addonBytes);
		await verifyHostAddonLoads(stagedAddon, undefined, stamped ? natives.version : undefined);
		const manifest = {
			format: 1,
			version: version.version,
			commit,
			bun: Bun.version,
			platform,
			arch,
			...(platform === "linux" ? { libc: detectHostMusl() ? "musl" : "glibc" } : {}),
			addons: [canonicalAddon],
		};
		await Bun.write(path.join(stage, "omp-sdk.json"), `${JSON.stringify(manifest, null, 2)}\n`);
		const command =
			platform === "win32"
				? [
						path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"),
						"--format=zip",
						"-cf",
						temporary,
						".",
					]
				: ["zip", "-qr", temporary, "."];
		const child = Bun.spawn(command, { cwd: stage, stdout: "inherit", stderr: "inherit" });
		if ((await child.exited) !== 0) throw new Error(`${command[0]} could not create the SDK ZIP`);
		const sha256 = createHash("sha256");
		for await (const bytes of Bun.file(temporary).stream()) sha256.update(bytes);
		await fs.rename(temporary, out);
		console.log(`${out}\nSHA-256: ${sha256.digest("hex")}`);
	} finally {
		await fs.rm(stage, { recursive: true, force: true });
		await fs.rm(temporary, { force: true });
	}
}

if (process.argv.length > 3) throw new Error("Usage: bun run pack:sdk [output.zip]");
await pack(process.argv[2]);
