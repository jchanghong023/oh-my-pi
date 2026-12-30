import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test, type Context } from "../helpers/suite";

const entries = ["test", "test:ts", "test:rs"] as const;
type Entry = (typeof entries)[number];

const previousTs = "prior TypeScript log: leave untouched unless invoked\n";
const previousRs = "prior Rust log: leave untouched unless invoked\n";
const tsPass = "fixture-ts-package-utils-pass";
const rsPass = "fixture-rs-nextest-passed-test";
const rsBuild = "fixture-rs-nextest-build-diagnostic";
const rsDoc = "fixture-rs-doctest-passed-test";
const rsDocBuild = "fixture-rs-doctest-build-diagnostic";

async function put(file: string, text: string): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, text);
}

async function fixture(t: Context) {
	if (process.platform !== "win32") t.block("此隔离样例需要 Windows 本地 .NET Framework 编译器");
	const systemRoot = process.env.SystemRoot;
	if (!systemRoot) t.block("无法定位 Windows 系统目录（SystemRoot 未设置）");
	const system32 = path.join(systemRoot, "System32");
	const bin = path.join(t.cwd, "fixture-bin");
	await fs.mkdir(bin);
	const env = {
		PATH: [bin, path.dirname(process.execPath), system32].join(path.delimiter),
		GITHUB_ACTIONS: "",
		OMP_FORCE_RUST_TASKS: "1",
		OMP_TEST_CI: "",
		OMP_TEST_CONCURRENCY: "1",
		OMP_TEST_SHARD: "",
		OMP_TEST_TIMEOUT: "20",
	};
	const { scripts } = (await Bun.file(path.join(t.root, "package.json")).json()) as { scripts: Record<Entry, string> };
	await put(
		path.join(t.cwd, "package.json"),
		JSON.stringify({
			name: "omp-local-logs-fixture",
			private: true,
			type: "module",
			scripts: Object.fromEntries(entries.map(entry => [entry, scripts[entry]])),
		}),
	);
	// These scripts resolve their roots from import.meta.dir. Copy the actual entries rather than
	// executing the originals with an alternate cwd, which would still write to the repository.
	await fs.mkdir(path.join(t.cwd, "scripts"));
	await Promise.all(
		["ci-test-ts.ts", "run-rs-task.ts", "test-log.ts"].map(file =>
			fs.copyFile(path.join(t.root, "scripts", file), path.join(t.cwd, "scripts", file)),
		),
	);
	const tsLog = path.join(t.cwd, ".tmp", "test-ts.log");
	const rsLog = path.join(t.cwd, ".tmp", "test-rs.log");
	await put(tsLog, previousTs);
	await put(rsLog, previousRs);

	{
		await fs.mkdir(path.join(t.cwd, "node_modules", ".cache"), { recursive: true });
		const utils = path.join(t.cwd, "node_modules", "@oh-my-pi", "pi-utils");
		await put(
			path.join(utils, "package.json"),
			JSON.stringify({
				name: "@oh-my-pi/pi-utils",
				exports: { "./fs-error": "./fs-error.ts" },
			}),
		);
		await fs.copyFile(path.join(t.root, "packages", "utils", "src", "fs-error.ts"), path.join(utils, "fs-error.ts"));

		// The original runner invokes fixed workspace/bucket paths. Only these tiny tests exist here;
		// no workspace, dependency installation or link to repository tests is created.
		const packages = [
			"omptype",
			"utils",
			"catalog",
			"ai",
			"snapcompact",
			"agent",
			"mnemopi",
			"natives",
			"tui",
			"collab-web",
			"typescript-edit-benchmark",
		];
		const sample = (name: string, body = "") => `import { test } from "bun:test";
			test(${JSON.stringify(name)}, () => { ${body} });`;
		await Promise.all([
			...packages.map(pkg =>
				put(
					path.join(t.cwd, "packages", pkg, "fixture.test.ts"),
					sample(
						`fixture-ts-package-${pkg}-pass`,
						pkg === "utils"
							? 'console.log("fixture-ts-utils-stdout"); console.error("fixture-ts-utils-stderr");'
							: "",
					),
				),
			),
			...[
				".omp/tests/tui",
				"scripts/ci-release-build-binaries",
				"packages/coding-agent/test/settings-fixture",
				"packages/coding-agent/test/interactive-mode-fixture",
				"packages/coding-agent/test/sdk-fixture",
				"packages/coding-agent/test/native-fixture",
			].map(file => put(path.join(t.cwd, `${file}.test.ts`), sample(`fixture-ts-${file}`))),
		]);
	}

	{
		let compiler: string | undefined;
		for (const family of ["Framework64", "Framework"]) {
			const candidate = path.join(systemRoot, "Microsoft.NET", family, "v4.0.30319", "csc.exe");
			if (await Bun.file(candidate).exists()) {
				compiler = candidate;
				break;
			}
		}
		if (!compiler) t.block("未找到 Windows 自带的 .NET Framework csc.exe，无法建立隔离的 Cargo/Rustup 工具替身");
		const rustup = path.join(bin, "rustup.exe");
		const output = await t.run([compiler, "/nologo", `/out:${rustup}`, path.join(import.meta.dir, "logs-cargo.cs")], {
			env,
		});
		t.check(output.code === 0, "编译隔离的 Cargo/Rustup 工具替身", output);
		await fs.copyFile(rustup, path.join(bin, "cargo.exe"));
	}

	return {
		env,
		tsLog,
		rsLog,
		run: (entry: Entry, args: string[] = []) => t.run([process.execPath, "run", entry, ...args], { cwd: t.cwd, env }),
	};
}

function contains(t: Context, actual: string, ...markers: string[]): void {
	for (const marker of markers) t.check(actual.includes(marker), `输出包含 ${marker}`, actual);
}

function excludes(t: Context, actual: string, ...markers: string[]): void {
	for (const marker of markers) t.check(!actual.includes(marker), `输出不包含 ${marker}`, actual);
}

function terminalPath(t: Context, output: { stdout: string; stderr: string }, file: string): void {
	contains(t, `${output.stdout}\n${output.stderr}`.replaceAll("\\", "/"), file.replaceAll("\\", "/"));
}

export default [
	test("组合运行分开保存两种语言的日志，随后单选 Rust 用例保留全量日志", async (t: Context) => {
		const f = await fixture(t);
		t.step("从隔离小项目调用 bun run test");
		const out = await f.run("test");
		t.check(out.code === 0, "两种语言的测试均通过", out);
		terminalPath(t, out, f.tsLog);
		terminalPath(t, out, f.rsLog);
		const [tsLog, rsLog] = await Promise.all([Bun.file(f.tsLog).text(), Bun.file(f.rsLog).text()]);
		contains(t, tsLog, `(pass) ${tsPass}`, "fixture-ts-utils-stdout", "fixture-ts-utils-stderr", "0 failed");
		contains(t, rsLog, rsPass, rsBuild, rsDoc, rsDocBuild);
		excludes(t, tsLog, previousTs.trim(), rsPass, rsDoc);
		excludes(t, rsLog, previousRs.trim(), tsPass);

		t.step("单选 Rust 用例，不运行文档测试或重置全量日志");
		const selected = await f.run("test:rs", ["-E", "test(fixture_selected)"]);
		t.equal(selected.code, 0);
		contains(t, selected.stdout, "fixture-rs-selected-test");
		excludes(t, `${selected.stdout}\n${selected.stderr}`, rsDoc, "Test log:");
		t.equal(await Bun.file(f.rsLog).text(), rsLog);
		t.equal(await Bun.file(f.tsLog).text(), tsLog);
	}),
];
