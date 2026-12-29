import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { bun, copySources, isolatedEnv, rejected, succeeded, windows } from "./workspace";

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
		GIT_TRACE: "1",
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
	const checkout =
		(cwd: string) =>
		(scenario: string, ...assets: string[]) =>
			t.run([...entry, ...target, ...assets.flatMap(asset => ["--asset", asset])], {
				cwd,
				env: { ...env, RELEASE_WORKSPACE: cwd, RELEASE_SCENARIO: scenario },
			});
	return {
		help: () => t.run([...entry, "--help"], { env }),
		run: checkout(t.cwd),
		secondCheckout: async () => {
			const cwd = path.join(t.dir, "other-checkout");
			await fs.cp(t.cwd, cwd, { recursive: true });
			return checkout(cwd);
		},
		events: async () =>
			(await journal.text())
				.trim()
				.split("\n")
				.filter(Boolean)
				.map(line => JSON.parse(line) as string[]),
		resume: () => Bun.write(path.join(t.dir, "resume"), "continue"),
	};
}

export default [
	test("CNB 帮助列明默认目标和四个附件；Windows 或 WSL 单选时只交付所选附件", async (t: Context) => {
		const p = await publisher(t);
		const help = succeeded(t, await p.help(), "CNB 帮助");
		for (const value of ["jchanghong/bin", "existing tag omp", "Ubuntu-26.04", win, winSdk, linux, linuxSdk])
			t.check(help.includes(value), `帮助列出 ${value}`, help);
		rejected(t, await p.run("ok", "not-a-release-attachment.exe"), /Unsupported CNB asset/);
		t.equal(await p.events(), []);
		for (const [host, selected] of [
			["windows", winSdk],
			["linux", linux],
		] as const) {
			const before = (await p.events()).length;
			const result = await p.run("ok", selected);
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
	test("CNB 脏工作树、子模块、跨主机身份或现有附件不符合要求时不构建也不上传", async t => {
		const p = await publisher(t);
		for (const [mode, assets, reason] of [
			["dirty", [win], /Windows working tree is dirty/],
			["dirty-submodule", [linux], /Linux working tree is dirty/],
			["git-mismatch", [win, linux], /Windows and WSL Git identities differ/],
			["bun-version-mismatch", [win, linux], /Windows and WSL Bun version and revision must match/],
			["bun-revision-mismatch", [win, linux], /Windows and WSL Bun version and revision must match/],
			["missing", [win], /Missing or ambiguous: omp-windows-x64\.exe/],
		] as const) {
			t.step(mode);
			const before = (await p.events()).length;
			rejected(t, await p.run(mode, ...assets), reason);
			const events = (await p.events()).slice(before);
			t.equal(
				events.filter(([event]) => event !== "wsl-bun" && event !== "lookup" && !event?.startsWith("pull-")),
				[],
			);
			t.equal(events.filter(([event]) => event === "lookup").length, mode === "missing" ? 1 : 0);
		}
	}),
	test("CNB 忽略 Git 跟踪诊断，但构建后工作树变脏或状态查询失败时不上传", async t => {
		const p = await publisher(t);
		for (const [mode, reason] of [
			["changed", /Windows worktree changed during the build/],
			["status-failed", /Windows git failed \(128\)/],
		] as const) {
			const before = (await p.events()).length;
			rejected(t, await p.run(mode, win), reason);
			t.equal((await p.events()).slice(before), [
				["pull-windows"],
				["lookup", "fixture-storage/isolated-omp", "e2e-release"],
				["build-windows-binary", win],
			]);
		}
	}),
	test("CNB 查询区分非成功状态、命令失败和无效响应，不泄露签名地址或继续构建", async (t: Context) => {
		const p = await publisher(t);
		for (const [mode, reason] of [
			["status-199", /CNB API returned an error status/],
			["status-300", /CNB API returned an error status/],
			["cli-failed", /CNB get-release-by-tag failed \(2\)/],
			["malformed", /unrecognized response/],
		] as const) {
			const before = (await p.events()).length;
			const result = await p.run(mode, win);
			rejected(t, result, reason);
			t.check(!(result.stdout + result.stderr).includes("e2e-fixture-signed-url-marker"), "不泄露签名", result);
			t.equal((await p.events()).slice(before), [
				["pull-windows"],
				["lookup", "fixture-storage/isolated-omp", "e2e-release"],
			]);
		}
	}),
	test("CNB 拒绝非 HTTPS 地址；部分确认失败分别列出附件且不泄露签名 URL 或令牌", async (t: Context) => {
		const p = await publisher(t);
		const unsafe = await p.run("unsafe-url", win);
		rejected(t, unsafe, /unsafe upload URLs for omp-windows-x64\.exe/);
		const before = (await p.events()).length;
		t.equal(
			(await p.events()).filter(([event]) => event === "upload" || event === "confirm"),
			[],
		);
		const partial = await p.run("partial", win, winSdk, linuxSdk);
		rejected(t, partial, /Unconfirmed CNB assets: omp-sdk-win32-x64\.zip\./);
		t.check(partial.stdout.includes(`Confirmed CNB assets: ${win}, ${linuxSdk}.`), "逐项报告已确认附件", partial);
		const events = (await p.events()).slice(before);
		t.equal(events.filter(([event]) => event?.startsWith("build-")).sort(), [
			["build-linux", linuxSdk],
			["build-windows-binary", win],
			["build-windows-sdk", winSdk],
		]);
		for (const operation of ["prepare", "upload", "confirm"]) {
			t.equal(
				events
					.filter(([event]) => event === operation)
					.map(([, asset]) => asset)
					.sort(),
				[win, winSdk, linuxSdk].sort(),
			);
		}
		for (const result of [unsafe, partial]) {
			t.check(
				!/e2e-fixture-(verify-token|signed-url-marker)|invalid\.example\.invalid/.test(
					result.stdout + result.stderr,
				),
				"标准输出和错误都不泄露上传凭据",
				result,
			);
		}
	}),
	test("CNB 不同 Windows 检出共用 WSL，上传确认结束前拒绝第二次 Linux 同步", async t => {
		const p = await publisher(t);
		const other = await p.secondCheckout();
		const owner = p.run("hold-confirm", linux);
		try {
			await t.wait(async () => (await p.events()).some(([event]) => event === "confirm"), "等待上传确认");
			const before = await p.events();
			rejected(t, await other("ok", linux), /CNB publication is already running for this worktree/);
			t.equal(await p.events(), before);
			succeeded(t, await other("ok", win), "独立的 Windows 发布不受影响");
		} finally {
			await p.resume();
			await owner;
		}
		succeeded(t, await owner, "首个 Linux 发布完成");
		succeeded(t, await other("ok", linux), "另一检出可再次发布 Linux 附件");
	}),
	test("CNB Windows 复核失败时等 WSL 复核结束再释放共享锁", async t => {
		const p = await publisher(t);
		const other = await p.secondCheckout();
		const owner = p.run("hold-verify", linux);
		try {
			await t.wait(
				async () => (await p.events()).filter(([event]) => event?.startsWith("verify-")).length === 2,
				"Windows 提交变更，WSL 仍在复核",
			);
			rejected(t, await other("ok", linux), /CNB publication is already running for this worktree/);
		} finally {
			await p.resume();
			await owner;
		}
		rejected(t, await owner, /Windows worktree changed during the build/);
		t.equal(
			(await p.events()).filter(([event]) => event === "upload" || event === "pull-linux"),
			[["pull-linux"]],
		);
		succeeded(t, await other("ok", linux), "复核失败并释放锁后可重新发布");
	}),
	test("CNB 同一工作树的第二次发布被拒；持锁进程结束后可再次发布", async (t: Context) => {
		const p = await publisher(t);
		const owner = p.run("hold", win);
		try {
			await t.wait(
				async () => (await p.events()).some(([event]) => event === "lookup"),
				"首个发布已到达外部查询并持有锁",
			);
			const competing = await p.run("ok", winSdk);
			rejected(t, competing, /CNB publication is already running for this worktree/);
			t.equal((await p.events()).filter(([event]) => event === "lookup").length, 1);
		} finally {
			await p.resume();
			await owner;
		}
		succeeded(t, await owner, "首个发布释放锁");
		const retry = succeeded(t, await p.run("ok", winSdk), "持锁进程退出后重新发布");
		t.check(retry.includes(`Confirmed CNB assets: ${winSdk}.`), "后续发布实际确认附件", retry);
	}),
];
