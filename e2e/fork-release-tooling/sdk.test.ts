import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import {
	bun,
	canonicalAddon,
	copySources,
	isolatedEnv,
	loadableAddon,
	nativeScripts,
	rejected,
	releaseAddon,
	rootScripts,
	succeeded,
	utilsAliases,
	windows,
	windowsTar,
} from "./workspace";

const packageVersion = "3.4.5";
const releaseContract = "packages/coding-agent/src/cli/cnb-release-contract.ts";
const sdkSource = "packages/coding-agent/src/sdk-entry.ts";
const sdkContents = "export const answer = 42;\n";
const runtimePrompt = "packages/coding-agent/src/prompts/bench/template.md";
const developmentFiles = {
	"packages/snapcompact/research/bench_tool.py": "print('benchmark')\n",
	"packages/metaharness/adapters/scope/tasks/targeted-test/task.json": "{}",
	"packages/metaharness/adapters/scope/tasks/targeted-test/repo/src/slug.ts": "export {};\n",
};
const fixtureFiles = {
	...developmentFiles,
	[runtimePrompt]: "runtime prompt\n",
	"packages/coding-agent/package.json": '{"version":"18.2.0"}',
	"packages/natives/package.json": `{"version":"${packageVersion}"}`,
	[sdkSource]: sdkContents,
	"packages/coding-agent/test/private-fixture.txt": "tracked tests\n",
	"packages/coding-agent/bench/private-fixture.txt": "tracked benchmarks\n",
	"packages/coding-agent/examples/private-fixture.txt": "tracked examples\n",
	"packages/typescript-edit-benchmark/package.json": '{"name":"sdk-benchmark-fixture"}',
	"packages/typescript-edit-benchmark/fixtures.tar.gz": "benchmark inputs\n",
};

async function sdkWorkspace(t: Context) {
	windows(t);
	const releaseDir = path.join(t.dir, "release-native");
	const output = path.join(t.cwd, "output");
	await fs.mkdir(releaseDir);
	await fs.mkdir(output);
	const env = { ...(await isolatedEnv(t)), OMP_RELEASE_NATIVE_DIR: releaseDir };
	await copySources(t, ["scripts/pack-sdk.ts", "scripts/compile-sdk-host.ts", releaseContract, ...nativeScripts]);
	await rootScripts(t, ["pack:sdk"]);
	await utilsAliases(t);
	await Promise.all(Object.entries(fixtureFiles).map(([file, text]) => Bun.write(path.join(t.cwd, file), text)));
	const git = async (...args: string[]) => succeeded(t, await t.run(["git", ...args], { env }), `git ${args[0]}`);
	await git("init", "--quiet", "--template=");
	await git("add", "--", ...Object.keys(fixtureFiles), "package.json", "scripts/host-detect.ts", releaseContract);
	await git(
		"-c",
		"user.name=SDK fixture",
		"-c",
		"user.email=sdk@example.test",
		"commit",
		"--quiet",
		"-m",
		"SDK fixture",
	);
	const commit = await git("rev-parse", "HEAD");
	const zip = path.join(output, "sdk.zip");
	const pack = (target = zip) => t.run([bun, "run", "pack:sdk", target], { env });
	return { addon: path.join(releaseDir, releaseAddon), commit, git, pack, output, zip };
}

function invalidImage(version: string): string {
	return `PI_NATIVES_VERSION_STAMP:${version}`.padEnd(64, "\0");
}

export default [
	test("SDK 缺少、版本不匹配或无法加载的原生模块均不得留下压缩包", async (t: Context) => {
		const { addon, pack, output } = await sdkWorkspace(t);
		for (const [image, reason] of [
			[null, /No SDK native addon/],
			[invalidImage("0.0.1"), /does not match pi-natives 3\.4\.5/],
			[invalidImage(packageVersion), /cannot be loaded on this host/],
		] as const) {
			t.step(String(reason));
			if (image !== null) await Bun.write(addon, image);
			const result = await pack();
			rejected(t, result, reason);
			t.check(!result.stdout.includes("SHA-256:"), "失败时不输出成功校验和", result.stdout);
			t.equal(await fs.readdir(output), []);
		}
		rejected(t, await pack(path.join(output, "sdk.txt")), /Usage on Windows or Linux x64/);
		t.equal(await fs.readdir(output), []);
	}),
	test("SDK 有已暂存或未暂存的交付源码改动时不打包", async t => {
		const { addon, git, pack, output } = await sdkWorkspace(t);
		await Bun.write(addon, invalidImage(packageVersion));
		await Bun.write(path.join(t.cwd, sdkSource), "export const answer = 99;\n");
		rejected(t, await pack(), /SDK source has staged or unstaged changes/);
		t.equal(await fs.readdir(output), []);
		await git("add", "--", sdkSource);
		rejected(t, await pack(), /SDK source has staged or unstaged changes/);
		t.equal(await fs.readdir(output), []);
	}),
	test("Windows SDK 可解包，清单、跟踪文件、原生模块和 SHA-256 都可独立核对", async (t: Context) => {
		const hostAddon = await loadableAddon(t);
		const { addon, commit, pack, zip } = await sdkWorkspace(t);
		const untracked = "packages/coding-agent/src/untracked.ts";
		await Bun.write(path.join(t.cwd, untracked), "must not be shipped\n");
		await fs.copyFile(hostAddon, addon);
		succeeded(
			t,
			await t.run([bun, "scripts/stamp-native-version.ts", addon, "--version", packageVersion]),
			"准备本机模块的测试版本",
		);
		const out = succeeded(t, await pack(), "SDK 打包");
		const sha = new Bun.CryptoHasher("sha256");
		for await (const chunk of Bun.file(zip).stream()) sha.update(chunk);
		t.equal(out.split(/\r?\n/).at(-1), `SHA-256: ${sha.digest("hex")}`);
		const unpacked = path.join(t.dir, "unpacked");
		await fs.mkdir(unpacked);
		succeeded(t, await t.run([windowsTar(t), "-xf", zip, "-C", unpacked]), "解包 SDK");
		t.equal(await Bun.file(path.join(unpacked, "omp-sdk.json")).json(), {
			format: 1,
			version: "18.2.0",
			commit,
			bun: Bun.version,
			platform: "win32",
			arch: "x64",
			addons: [canonicalAddon],
		});
		t.equal(await Bun.file(path.join(unpacked, sdkSource)).text(), sdkContents);
		t.equal(await Bun.file(path.join(unpacked, runtimePrompt)).text(), fixtureFiles[runtimePrompt]);
		t.equal(
			await Bun.file(path.join(unpacked, "packages/typescript-edit-benchmark/package.json")).text(),
			fixtureFiles["packages/typescript-edit-benchmark/package.json"],
		);
		for (const excluded of [
			untracked,
			"scripts/compile-sdk-host.ts",
			...Object.keys(developmentFiles),
			...Object.keys(fixtureFiles).filter(
				file => file !== runtimePrompt && /\/(test|bench|examples)\/|fixtures\.tar\.gz$/.test(file),
			),
		]) {
			t.check(!(await Bun.file(path.join(unpacked, excluded)).exists()), `${excluded} 不在 SDK`, excluded);
		}
		const installed = path.join(unpacked, "packages/natives/native", canonicalAddon);
		t.equal(
			(await fs.readdir(path.dirname(installed))).filter(file => file.endsWith(".node")),
			[canonicalAddon],
		);
		t.equal(
			succeeded(
				t,
				await t.run([
					bun,
					"-e",
					"const m={exports:{}};process.dlopen(m,process.argv[1]);console.log(m.exports.__piNativesBuildVersion())",
					installed,
				]),
				"加载 SDK 内原生模块",
			),
			packageVersion,
		);
	}),
];
