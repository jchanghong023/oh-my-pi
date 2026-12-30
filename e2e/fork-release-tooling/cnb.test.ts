import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { bun, copySources, isolatedEnv, succeeded, windows } from "./workspace";

const win = "omp-windows-x64.exe";
const winSdk = "omp-sdk-win32-x64.zip";
const linux = "omp-linux-x64";
const linuxSdk = "omp-sdk-linux-x64.zip";

async function publisher(t: Context) {
	windows(t);
	const { scripts } = (await Bun.file(path.join(t.root, "package.json")).json()) as {
		scripts: Record<string, string>;
	};
	t.equal(scripts.cnb, "bun scripts/cnb.ts");
	await copySources(t, [
		"scripts/cnb.ts",
		"scripts/cnb-build.ts",
		"packages/coding-agent/src/cli/cnb-release-contract.ts",
	]);
	const env = {
		...(await isolatedEnv(t)),
		RELEASE_SANDBOX: t.dir,
		RELEASE_WORKSPACE: t.cwd,
		CNB_TOKEN: "e2e-only-fixture-auth-token",
	};
	for (const secret of [env.CNB_TOKEN, "e2e-fixture-verify-token", "e2e-fixture-signed-url-marker"]) t.secret(secret);
	await fs.mkdir(path.join(t.cwd, ".git"), { recursive: true });
	await Bun.write(
		path.join(t.dir, "bin/node_modules/@cnbcool/cnb-cli/bin/cnb.js"),
		"throw new Error('Fixture guard must not execute this file');\n",
	);
	const journal = Bun.file(path.join(t.dir, "events.jsonl"));
	await Bun.write(journal, "");
	// Resolve the package entry above, but preload an explicit fail-closed process
	// boundary before transferring control. No real cnb, curl, WSL, or git is reachable.
	const entry = [bun, "--no-install", "--preload", path.join(import.meta.dir, "cnb-guard.ts"), "scripts/cnb.ts"];
	const target = ["--repo", "fixture-storage/isolated-omp", "--tag", "e2e-release"];
	return {
		help: () => t.run([...entry, "--help"], { env }),
		run: (asset: string) => t.run([...entry, ...target, "--asset", asset], { env }),
		events: async () =>
			(await journal.text())
				.trim()
				.split("\n")
				.filter(Boolean)
				.map(line => JSON.parse(line) as string[]),
	};
}

export default [
	test("CNB 帮助列明默认目标和四个附件；Windows 或 WSL 单选时只交付所选附件", async (t: Context) => {
		const p = await publisher(t);
		const help = succeeded(t, await p.help(), "CNB 帮助");
		for (const value of ["jchanghong/bin", "existing tag omp", "Ubuntu-26.04", win, winSdk, linux, linuxSdk])
			t.check(help.includes(value), `帮助列出 ${value}`, help);
		t.equal(await p.events(), []);
		for (const [host, selected] of [
			["windows", winSdk],
			["linux", linux],
		] as const) {
			const before = (await p.events()).length;
			const result = await p.run(selected);
			const out = succeeded(t, result, `${host} 单选发布`);
			t.check(out.includes(`Confirmed CNB assets: ${selected}.`), "显示仅所选附件确认成功", result);
			t.equal((await p.events()).slice(before), [
				[`pull-${host}`],
				["lookup", "fixture-storage/isolated-omp", "e2e-release"],
				[host === "windows" ? "build-windows-sdk" : "build-linux", selected],
				["prepare", selected],
				["upload", selected],
				["confirm", selected],
			]);
		}
	}),
];
