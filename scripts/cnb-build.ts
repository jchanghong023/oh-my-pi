import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	CNB_ASSET_NAMES,
	CNB_RELEASE_ARCH,
	CNB_RELEASE_PLATFORMS,
	type CnbAssetName,
} from "../packages/coding-agent/src/cli/cnb-release-contract";

export type Source = { commit: string; openwiki: string };

type Build = {
	stage: string;
	source: Source;
	releaseVersion: string;
	updateRepository: string;
	assets: readonly CnbAssetName[];
};

const root = path.resolve(import.meta.dir, "..");
const linux = process.platform === "linux";
const host = linux ? "Linux" : "Windows";

export function cnbBinaryBuildArgs(platform: keyof typeof CNB_RELEASE_PLATFORMS): string[] {
	return [
		"scripts/ci-release-build-binaries.ts",
		"--targets",
		CNB_RELEASE_PLATFORMS[platform].target,
		"--x64-variant",
		platform === "linux" ? "baseline" : "modern",
	];
}

async function capture(command: string[], env: NodeJS.ProcessEnv): Promise<string> {
	const proc = Bun.spawn(command, { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
	if (code !== 0) throw new Error(`${host} ${path.basename(command[0]!)} failed (${code}).`);
	return (out || err).trim();
}

async function runBun(env: NodeJS.ProcessEnv, ...args: string[]): Promise<void> {
	const proc = Bun.spawn([process.execPath, ...args], {
		cwd: root,
		env,
		stdout: "inherit",
		stderr: "inherit",
		stdin: "ignore",
	});
	const code = await proc.exited;
	if (code !== 0) throw new Error(`${host} ${args[0]} failed (${code}).`);
}

async function verifySource(env: NodeJS.ProcessEnv, source: Source): Promise<void> {
	const [commit, openwiki] = (await capture(["git", "rev-parse", "HEAD", "HEAD:vendor/openwiki"], env)).split(/\r?\n/);
	const status = await capture(
		["git", "status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"],
		env,
	);
	if (commit !== source.commit || openwiki !== source.openwiki || status) {
		throw new Error(`${host} worktree or OpenWiki changed during the build; refusing to publish.`);
	}
}

async function buildCnbHost({ stage, source, releaseVersion, updateRepository, assets }: Build): Promise<void> {
	const platform = linux ? "linux" : "win32";
	const { binary, sdk } = CNB_RELEASE_PLATFORMS[platform];
	if (!assets.length || assets.some(name => name !== binary && name !== sdk)) {
		throw new Error(`Invalid ${host} asset selection.`);
	}
	const env: NodeJS.ProcessEnv = {
		...process.env,
		RELEASE_VERSION: releaseVersion,
		UPDATE_REPOSITORY: updateRepository,
	};
	delete env.CNB_TOKEN;
	env.OMP_RELEASE_NATIVE_DIR = path.join(root, "packages/natives/native");

	const started = performance.now();
	await runBun({ ...env, OMP_SKIP_OPENWIKI_POSTINSTALL: "1" }, "install", "--frozen-lockfile");
	await runBun(env, "scripts/build-release-native.ts");
	if (assets.includes(binary)) {
		await runBun(env, ...cnbBinaryBuildArgs(platform));
		await fs.copyFile(path.join(root, "packages/coding-agent/binaries", binary), path.join(stage, binary));
	}
	if (assets.includes(sdk)) await runBun(env, "scripts/pack-sdk.ts", path.join(stage, sdk));
	await verifySource(env, source);
	console.log(
		`${host} CNB build complete: ${assets.join(", ")} (${((performance.now() - started) / 1000).toFixed(1)}s)`,
	);
}

if (import.meta.main) {
	const [stage, commit, openwiki, bun, revision, releaseVersion, updateRepository, ...names] = process.argv.slice(2);
	if (
		(!linux && process.platform !== "win32") ||
		process.arch !== CNB_RELEASE_ARCH ||
		!stage ||
		!commit ||
		!openwiki ||
		!releaseVersion ||
		!updateRepository ||
		!names.every((name): name is CnbAssetName => CNB_ASSET_NAMES.some(asset => asset === name))
	) {
		throw new Error(`Invalid CNB ${host} build parameters.`);
	}
	if (bun !== "-" && (Bun.version !== bun || Bun.revision !== revision))
		throw new Error(`${host} Bun changed after preflight.`);
	await buildCnbHost({ stage, source: { commit, openwiki }, releaseVersion, updateRepository, assets: names });
}
