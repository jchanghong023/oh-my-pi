import * as path from "node:path";
import { test } from "../helpers/suite";
import { bun, loadableAddon, succeeded, windows } from "./workspace";

const matrix = [
	["darwin-arm64", "bun-darwin-arm64", "omp-darwin-arm64", "darwin-arm64:default"],
	["darwin-x64", "bun-darwin-x64", "omp-darwin-x64", "darwin-x64:baseline"],
	["linux-x64", "bun-linux-x64-baseline", "omp-linux-x64", "linux-x64:baseline"],
	["linux-arm64", "bun-linux-arm64", "omp-linux-arm64", "linux-arm64:default"],
	["linux-musl-x64", "bun-linux-x64-baseline-musl", "omp-linux-musl-x64", "linux-x64:baseline"],
	["linux-musl-arm64", "bun-linux-arm64-musl", "omp-linux-musl-arm64", "linux-arm64:default"],
	["win32-x64", "bun-windows-x64-baseline", "omp-windows-x64.exe", "win32-x64:baseline"],
	["win32-arm64", "bun-windows-arm64", "omp-windows-arm64.exe", "win32-arm64:default"],
] as const;

function plans(stdout: string): string[][] {
	return Array.from(
		stdout.matchAll(
			/^DRY RUN Bun\.build target=(\S+) outfile=packages\/coding-agent\/binaries\/(\S+) native=(\S+) /gm,
		),
		match => match.slice(1),
	);
}

export default [
	test(
		"Windows AOT 独立版构建后可查询版本",
		async t => {
			windows(t);
			await loadableAddon(t);
			const outfile = path.join(t.cwd, "omp.exe");
			const manifest = await Bun.file(path.join(t.root, "packages/coding-agent/package.json")).json();
			t.step("使用本机原生模块将当前 CLI 编译到临时目录");
			const build = await t.run([bun, path.join(import.meta.dir, "build-windows.ts"), outfile]);
			succeeded(t, build, "生成 Windows AOT 独立版");
			t.equal(succeeded(t, await t.run([outfile, "--version"]), "查询独立版版本"), `omp/${manifest.version}`);
		},
		{ timeoutMs: 120_000 },
	),
	test("Windows 上通用构建入口列出原发行矩阵，指定目标可覆盖环境选择且未执行跨平台构建", async t => {
		windows(t);
		const builder = path.join(t.root, "scripts/ci-release-build-binaries.ts");
		const guard = path.join(import.meta.dir, "build-plan-guard.ts");
		const run = (args: string[], targets = "") =>
			t.run([bun, "--no-install", "--preload", guard, builder, "--dry-run", ...args], {
				env: { RELEASE_TARGETS: targets },
			});
		const expectPlans = async (args: string[], targets: string, ids: readonly string[]) => {
			const result = await run(args, targets);
			t.equal(
				plans(succeeded(t, result, `生成计划 ${args.join(" ") || targets || "默认矩阵"}`)),
				matrix.filter(([name]) => ids.includes(name)).map(entry => entry.slice(1)),
			);
		};
		await expectPlans(
			[],
			"",
			matrix.map(([id]) => id),
		);
		await expectPlans(["--targets", "linux-arm64"], "win32-x64", ["linux-arm64"]);
		await expectPlans(["--targets", "linux-x64,linux-musl-arm64"], "", ["linux-x64", "linux-musl-arm64"]);
		t.equal(
			plans(
				succeeded(
					t,
					await run(["--targets", "win32-x64", "--x64-variant", "modern"], "linux-arm64,win32-arm64"),
					"生成 Windows modern 计划",
				),
			),
			[["bun-windows-x64", "omp-windows-x64.exe", "win32-x64:modern"]],
		);
	}),
];
