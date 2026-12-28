import * as path from "node:path";
import { test } from "../helpers/suite";
import { bun, rejected, succeeded, windows } from "./workspace";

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
		for (const [id] of matrix) await expectPlans([], id, [id]);
		await expectPlans(["--targets", "linux-arm64"], "win32-x64", ["linux-arm64"]);
		await expectPlans(["--targets", "linux-x64,linux-musl-arm64"], "", ["linux-x64", "linux-musl-arm64"]);
		await expectPlans(["--targets", "linux-x64", "--x64-variant", "baseline"], "linux-arm64,win32-arm64", [
			"linux-x64",
		]);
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
		for (const [args, diagnostic] of [
			[["--targets=linux-arm64,freebsd-x64"], /Unknown release target\(s\): freebsd-x64/],
			[["--targets", "linux-arm64", "--x64-variant", "modern"], /--x64-variant is not supported for linux-arm64/],
			[
				["--targets", "linux-x64,linux-musl-x64"],
				/linux-x64 and linux-musl-x64 share the same native addon filename/,
			],
			[
				["--targets", "linux-arm64,linux-musl-arm64"],
				/linux-arm64 and linux-musl-arm64 share the same native addon filename/,
			],
		] as const) {
			const result = await run([...args]);
			rejected(t, result, diagnostic);
			t.equal(plans(result.stdout), []);
		}
	}),
];
