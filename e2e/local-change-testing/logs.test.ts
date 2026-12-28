import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test, type Context } from "../helpers/suite";

const entries = ["test", "test:ts", "test:rs"] as const;
type Entry = (typeof entries)[number];
type RustScenario = "test-failure" | "first-failure-134" | "no-cargo" | "no-nextest";

const previousTs = "prior TypeScript log: leave untouched unless invoked\n";
const previousRs = "prior Rust log: leave untouched unless invoked\n";
const tsPass = "fixture-ts-package-utils-pass";
const tsFail = "fixture-ts-package-omptype-fail";
const tsEarlyOut = "fixture-ts-before-cancel-stdout";
const tsEarlyErr = "fixture-ts-before-cancel-stderr";
const tsLate = "fixture-ts-after-release";
const rsPass = "fixture-rs-nextest-passed-test";
const rsBuild = "fixture-rs-nextest-build-diagnostic";
const rsFail = "fixture-rs-nextest-failed-test";
const rsDoc = "fixture-rs-doctest-passed-test";
const rsDocBuild = "fixture-rs-doctest-build-diagnostic";

async function put(file: string, text: string): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, text);
}

async function fixture(
	t: Context,
	options: {
		ts?: boolean;
		tsFailure?: boolean;
		tsRetry?: boolean;
		holdTs?: boolean;
		blockedTsLog?: boolean;
		rust?: RustScenario | "pass";
	},
) {
	if (process.platform !== "win32") t.block("此隔离样例需要 Windows 进程树取消和本地 .NET Framework 编译器");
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
		LOGS_FIXTURE_RUST: options.rust ?? "",
		// Keep the runner's own JUnit scratch space in the disposable project, even on cancellation.
		TEMP: t.cwd,
		TMP: t.cwd,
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
	if (options.blockedTsLog) await fs.mkdir(tsLog, { recursive: true });
	else await put(tsLog, previousTs);
	await put(rsLog, previousRs);
	const started = path.join(t.cwd, "first-ts-test-started");
	const release = path.join(t.cwd, "release-first-ts-test");

	if (options.ts) {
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
		const sample = (name: string, body = "", hold = false) => `import { expect, test } from "bun:test";
			${hold ? 'import { watch } from "node:fs";' : ""}
			test(${JSON.stringify(name)}, async () => { ${body} });`;
		if (options.tsRetry) {
			const firstPackage = path.join(t.cwd, "packages", "omptype");
			await put(path.join(firstPackage, "bunfig.toml"), '[test]\npreload = ["./force-first-exit.ts"]\n');
			await put(
				path.join(firstPackage, "force-first-exit.ts"),
				`
				import { existsSync, writeFileSync } from "node:fs";
				const attempted = ${JSON.stringify(path.join(firstPackage, "first-attempt"))};
				if (!existsSync(attempted)) {
					writeFileSync(attempted, "attempted");
					console.error("fixture-ts-output-before-retry");
					process.exit(134);
				}
			`,
			);
		}
		await Promise.all([
			...packages.map(pkg => {
				const first = pkg === "omptype";
				const body = first
					? `
					await Bun.write(${JSON.stringify(started)}, "started");
					${
						options.holdTs
							? `
						const { promise, resolve, reject } = Promise.withResolvers();
						const signal = AbortSignal.timeout(15_000);
						const expire = () => reject(new Error("fixture cancellation gate expired"));
						const watcher = watch(${JSON.stringify(t.cwd)}, (_event, name) => {
							if (name === "release-first-ts-test") resolve();
						});
						signal.addEventListener("abort", expire);
						try {
							console.log(${JSON.stringify(tsEarlyOut)});
							console.error(${JSON.stringify(tsEarlyErr)});
							if (!(await Bun.file(${JSON.stringify(release)}).exists())) await promise;
						} finally {
							watcher.close();
							signal.removeEventListener("abort", expire);
						}
						console.log(${JSON.stringify(tsLate)});
					`
							: ""
					}
					${options.tsFailure ? 'expect("fixture-ts-actual").toBe("fixture-ts-expected");' : ""}
				`
					: pkg === "utils"
						? 'console.log("fixture-ts-utils-stdout"); console.error("fixture-ts-utils-stderr");'
						: "";
				const outcome = first && options.tsFailure ? "fail" : "pass";
				return put(
					path.join(t.cwd, "packages", pkg, "fixture.test.ts"),
					sample(`fixture-ts-package-${pkg}-${outcome}`, body, first && options.holdTs),
				);
			}),
			...[
				".omp/tests/tui",
				"scripts/ci-release-build-binaries",
				"scripts/cnb",
				"packages/coding-agent/test/settings-fixture",
				"packages/coding-agent/test/interactive-mode-fixture",
				"packages/coding-agent/test/sdk-fixture",
				"packages/coding-agent/test/native-fixture",
			].map(file => put(path.join(t.cwd, `${file}.test.ts`), sample(`fixture-ts-${file}`))),
		]);
	}

	if (options.rust) {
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
		started,
		release,
		taskkill: path.join(system32, "taskkill.exe"),
		run: (entry: Entry, args: string[] = [], extraEnv: Record<string, string> = {}) =>
			t.run([process.execPath, "run", entry, ...args], { cwd: t.cwd, env: { ...env, ...extraEnv } }),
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
	test("组合测试分开记录两种语言，TypeScript 批次失败后仍执行独立批次和 Rust", async (t: Context) => {
		const f = await fixture(t, { ts: true, tsFailure: true, rust: "pass" });
		t.step("从隔离小项目调用 bun run test");
		const out = await f.run("test");
		t.check(out.code !== 0, "后续成功不能覆盖组合测试的失败退出状态", out);
		terminalPath(t, out, f.tsLog);
		terminalPath(t, out, f.rsLog);
		const [tsLog, rsLog] = await Promise.all([Bun.file(f.tsLog).text(), Bun.file(f.rsLog).text()]);
		contains(
			t,
			tsLog,
			`(fail) ${tsFail}`,
			"fixture-ts-expected",
			"fixture-ts-actual",
			`(pass) ${tsPass}`,
			"fixture-ts-utils-stdout",
			"fixture-ts-utils-stderr",
			"1 failed",
		);
		t.check(
			tsLog.indexOf(`(fail) ${tsFail}`) < tsLog.indexOf(`(pass) ${tsPass}`),
			"失败批次结束后下一批真实通过",
			tsLog,
		);
		t.equal(tsLog.split(`(fail) ${tsFail}`).length - 1, 1);
		contains(t, rsLog, rsPass, rsBuild, rsDoc, rsDocBuild);
		excludes(t, tsLog, previousTs.trim(), rsPass, rsDoc);
		excludes(t, rsLog, previousRs.trim(), tsFail, tsPass);
	}),

	test("TypeScript 批次报告 Bun 崩溃状态后，成功重试保留首轮诊断且组合运行返回零", async (t: Context) => {
		const f = await fixture(t, { ts: true, tsRetry: true, rust: "pass" });
		const out = await f.run("test");
		t.check(out.code === 0, "预载脚本制造的 Bun 崩溃状态重试成功后整次运行通过", out);
		const tsLog = await Bun.file(f.tsLog).text();
		contains(
			t,
			tsLog,
			"fixture-ts-output-before-retry",
			"retrying",
			"(pass) fixture-ts-package-omptype-pass",
			"0 failed",
		);
		t.check(
			tsLog.indexOf("fixture-ts-output-before-retry") < tsLog.indexOf("(pass) fixture-ts-package-omptype-pass"),
			"首轮输出未被成功重试覆盖",
			tsLog,
		);
		contains(t, await Bun.file(f.rsLog).text(), rsPass, rsDoc);
	}),

	test("取消单独运行的 TypeScript 时保留已经产生的两路输出，并且不碰 Rust 日志", async (t: Context) => {
		const f = await fixture(t, { ts: true, holdTs: true });
		t.step("启动真实 TypeScript 测试并等待输出出现在日志中");
		const proc = Bun.spawn([process.execPath, "run", "test:ts"], {
			cwd: t.cwd,
			env: { ...t.env, ...f.env },
			signal: t.signal,
			stdout: "pipe",
			stderr: "pipe",
		});
		const stdout = new Response(proc.stdout).text();
		const stderr = new Response(proc.stderr).text();
		t.defer(async () => {
			// Release the fixture even on a failed precondition or runner abort.
			await Bun.write(f.release, "cleanup");
			await proc.exited;
		});
		await t.wait(
			async () => {
				const text = await Bun.file(f.tsLog).text();
				return text.includes(tsEarlyOut) && text.includes(tsEarlyErr);
			},
			"尚未退出时日志中已有标准输出和标准错误",
			8_000,
		);
		t.check(proc.exitCode === null, "日志可读时用例仍在运行", proc.exitCode);
		t.step("只取消此临时项目的进程树，不释放测试闸门");
		const cancelled = await t.run([f.taskkill, "/PID", String(proc.pid), "/T", "/F"], { env: f.env });
		t.check(cancelled.code === 0, "成功取消本例拥有的进程树", cancelled);
		t.check((await proc.exited) !== 0, "取消后 TypeScript 入口非零退出", proc.exitCode);
		terminalPath(t, { stdout: await stdout, stderr: await stderr }, f.tsLog);
		const log = await Bun.file(f.tsLog).text();
		contains(t, log, tsEarlyOut, tsEarlyErr);
		excludes(t, log, previousTs.trim(), tsLate, tsPass);
		t.equal(await Bun.file(f.rsLog).text(), previousRs);
	}),

	test("Rust 普通测试失败仍运行文档测试，精确选择不扩大 Rust 范围", async (t: Context) => {
		const f = await fixture(t, { rust: "test-failure" });
		t.step("单独执行 Rust 普通测试，结束前即可读取标准输出和标准错误");
		t.defer(async () => {
			await Bun.write(f.release, "cleanup");
		});
		const running = f.run("test:rs", [], { LOGS_FIXTURE_RS_RELEASE: f.release });
		// The runner may abort while the test is waiting on the file instead of this command.
		void running.catch(() => {});
		await t.wait(
			async () => {
				const text = await Bun.file(f.rsLog).text();
				return text.includes(rsPass) && text.includes(rsBuild) && text.includes(rsFail);
			},
			"Nextest 尚未结束时已有普通用例和构建诊断",
			8_000,
		);
		excludes(t, await Bun.file(f.rsLog).text(), rsDoc);
		await Bun.write(f.release, "continue to doctests");
		const out = await running;
		t.check(out.code !== 0, "成功文档测试之后保留普通用例失败状态", out);
		terminalPath(t, out, f.rsLog);
		const log = await Bun.file(f.rsLog).text();
		contains(t, log, rsPass, rsBuild, rsFail, rsDoc, rsDocBuild, "Exit code: 100", "Exit code: 0");
		t.check(log.indexOf(rsFail) < log.indexOf(rsDoc), "普通用例失败之后确实运行文档测试", log);
		excludes(t, log, previousRs.trim());
		t.equal(await Bun.file(f.tsLog).text(), previousTs);

		t.step("显式选择 Rust 用例时只运行 Nextest，保留现有全量日志");
		const selected = await f.run("test:rs", ["-E", "test(fixture_selected)"], { LOGS_FIXTURE_RUST: "pass" });
		t.equal(selected.code, 0);
		contains(t, selected.stdout, "fixture-rs-selected-test");
		excludes(t, `${selected.stdout}\n${selected.stderr}`, rsDoc, "Test log:");
		t.equal(await Bun.file(f.rsLog).text(), log);

		t.step("CI 保留 Nextest 与文档测试范围，不重置本地日志");
		const ci = await f.run("test:rs", [], { GITHUB_ACTIONS: "true", LOGS_FIXTURE_RUST: "pass" });
		t.equal(ci.code, 0);
		contains(t, ci.stdout, rsPass, rsDoc);
		excludes(t, `${ci.stdout}\n${ci.stderr}`, "Test log:");
		t.equal(await Bun.file(f.rsLog).text(), log);
	}),

	test("组合测试只在 Rust 失败时仍返回非零，TypeScript 日志只汇总自己的批次", async (t: Context) => {
		const f = await fixture(t, { ts: true, rust: "test-failure" });
		const out = await f.run("test");
		t.check(out.code !== 0, "Rust 普通用例失败必须使组合入口非零退出", out);
		const tsLog = await Bun.file(f.tsLog).text();
		contains(t, tsLog, `(pass) ${tsPass}`, "0 failed");
		excludes(t, tsLog, rsFail);
		contains(t, await Bun.file(f.rsLog).text(), rsFail, rsDoc);
	}),

	test("Cargo 返回与 Bun 崩溃相同的退出码时不丢失原始 Rust 失败诊断", async (t: Context) => {
		const f = await fixture(t, { ts: true, rust: "first-failure-134" });
		const out = await f.run("test");
		contains(t, await Bun.file(f.rsLog).text(), "fixture-rs-first-failure-134", rsDoc);
		t.check(out.code !== 0, "Rust 工具的非零状态不能误作可恢复的 Bun 进程崩溃", out);
	}),

	test("缺少 Cargo 明确报启动阻断，缺少 Nextest 时保留诊断并继续文档测试", async (t: Context) => {
		const f = await fixture(t, { rust: "no-cargo" });
		const noCargo = await f.run("test:rs");
		t.check(noCargo.code !== 0, "Cargo 不存在时非零退出", noCargo);
		terminalPath(t, noCargo, f.rsLog);
		contains(t, noCargo.stderr, "failed to launch", "absent-cargo.exe");
		const noCargoLog = await Bun.file(f.rsLog).text();
		contains(t, noCargoLog, "failed to launch", "absent-cargo.exe");
		excludes(t, noCargoLog, rsPass, rsDoc);
		t.equal(await Bun.file(f.tsLog).text(), previousTs);

		const noNextest = await f.run("test:rs", [], { LOGS_FIXTURE_RUST: "no-nextest" });
		t.check(noNextest.code !== 0, "缺少 Nextest 不被文档测试成功掩盖", noNextest);
		contains(t, noNextest.stderr, "Skipping Nextest", "continuing with doctests");
		const log = await Bun.file(f.rsLog).text();
		contains(t, log, "fixture-rs-nextest-missing", rsDoc, rsDocBuild);
		excludes(t, log, "absent-cargo.exe", rsPass);
		t.equal(await Bun.file(f.tsLog).text(), previousTs);
	}),

	test("TypeScript 固定日志无法写入时只阻断它的批次，Rust 仍完成且组合退出非零", async (t: Context) => {
		const f = await fixture(t, { ts: true, blockedTsLog: true, rust: "pass" });
		const out = await f.run("test");
		t.check(out.code !== 0, "组合入口报告日志阻断，即使 Rust 成功也非零退出", out);
		contains(t, out.stderr, "Cannot open test log", "TypeScript");
		terminalPath(t, { stdout: "", stderr: out.stderr }, f.tsLog);
		t.equal(await Bun.file(f.started).exists(), false);
		terminalPath(t, out, f.rsLog);
		contains(t, await Bun.file(f.rsLog).text(), rsPass, rsDoc);
	}),
];
