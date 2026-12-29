import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth/sqlite-credential-store";
import { Database } from "bun:sqlite";
import { type Context, test } from "../helpers/suite";

const support = String.raw`
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export { existsSync, join, readFileSync, writeFileSync };
export { test } from "../e2e/helpers/suite";
export const path = name => join(import.meta.dir, name);
export const note = (name, value = true) => {
	const file = path(name);
	const pending = file + "." + process.pid + ".new";
	writeFileSync(pending, JSON.stringify(value));
	renameSync(pending, file);
};
export const seen = name => existsSync(path(name));
export const read = name => JSON.parse(readFileSync(path(name), "utf8"));
export const until = (t, name) => t.wait(() => seen(name), name);
export const pass = name => async t => {
	const input = path(name + ".input");
	writeFileSync(input, name);
	t.equal(readFileSync(input, "utf8"), name);
	note(name + ".invoked");
};
`;

async function put(root: string, file: string, contents = "") {
	const path = nodePath.join(root, file);
	await fs.mkdir(nodePath.dirname(path), { recursive: true });
	await fs.writeFile(path, contents);
}

async function fixture(t: Context) {
	const root = t.cwd;
	await fs.mkdir(nodePath.join(root, "e2e"), { recursive: true });
	await fs.cp(nodePath.join(t.root, "e2e", "run.ts"), nodePath.join(root, "e2e", "run.ts"));
	await fs.cp(nodePath.join(t.root, "e2e", "helpers"), nodePath.join(root, "e2e", "helpers"), { recursive: true });
	// Keep discovery and imports inside this project, except for dependencies.
	const modules = nodePath.join(root, "node_modules");
	await fs.symlink(nodePath.join(t.root, "node_modules"), modules, process.platform === "win32" ? "junction" : "dir");
	t.defer(() => fs.unlink(modules));
	await put(
		root,
		"package.json",
		JSON.stringify({ private: true, type: "module", scripts: { e2e: "bun e2e/run.ts" } }),
	);
	await put(root, "fixture/support.ts", support);
	await fs.mkdir(nodePath.join(root, "config"));
	return root;
}

async function spec(root: string, id: string) {
	await put(root, `openspec/specs/${id}/spec.md`, `# ${id}\n`);
}

async function suite(root: string, file: string, body: string) {
	const relative = "../".repeat(file.split("/").length);
	await put(
		root,
		`e2e/${file}.test.ts`,
		`import { existsSync, join, note, pass, path, read, readFileSync, seen, test, until, writeFileSync } from "${relative}fixture/support";\n${body}`,
	);
}

interface Result {
	code: number;
	stdout: string;
	stderr: string;
}

function start(t: Context, args: string[], ipc = false) {
	const proc = Bun.spawn([process.execPath, "run", ipc ? "e2e/run.ts" : "e2e", ...args], {
		cwd: t.cwd,
		env: { ...t.env, OMP_CONFIG_ROOT: nodePath.join(t.cwd, "config") },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		signal: t.signal,
		...(ipc ? { ipc: () => {} } : {}),
	});
	t.defer(async () => {
		if (proc.exitCode === null) proc.kill();
		await proc.exited;
	});
	let stderr = "";
	const readStderr = async () => {
		const decoder = new TextDecoder();
		const reader = proc.stderr.getReader();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			stderr += decoder.decode(value, { stream: true });
		}
		stderr += decoder.decode();
		return stderr;
	};
	const result: Promise<Result> = Promise.all([proc.exited, new Response(proc.stdout).text(), readStderr()]).then(
		([code, stdout, stderr]) => ({ code, stdout, stderr }),
	);
	return { proc, result, stderr: () => stderr };
}

const has = (root: string, name: string) => Bun.file(nodePath.join(root, name)).exists();
const marker = <T>(root: string, name: string): Promise<T> => Bun.file(nodePath.join(root, "fixture", name)).json();
const marked = (root: string, name: string) => has(root, nodePath.join("fixture", name));

function status(t: Context, stdout: string, outcome: string, id: string, name: string, profile = /\bdebug[12]\b/) {
	const row = stdout
		.split(/\r?\n/)
		.find(line => line.startsWith(`${outcome} `) && line.includes(id) && line.includes(name));
	t.check(
		row && profile.test(row) && /\d+(?:\.\d+)?\s*ms\b/.test(row),
		`${outcome} ${id} ${name}：Profile 和毫秒耗时`,
		stdout,
	);
}

function summary(t: Context, stdout: string, id: string, pass: number, fail: number, skip: number, blocked: number) {
	const counts = { pass, fail, skip, blocked };
	const row = stdout.split(/\r?\n/).find(line => line.startsWith(`${id} `) && /\bpass=/.test(line));
	t.check(
		row &&
			/\d+(?:\.\d+)?\s*ms\b/.test(row) &&
			Object.entries(counts).every(([key, value]) => new RegExp(`\\b${key}=${value}\\b`).test(row)),
		`${id} 汇总包含 ${JSON.stringify(counts)} 和毫秒耗时`,
		stdout,
	);
}

interface Diagnostic {
	spec: string;
	name: string;
	step: string;
	profile: string;
	model?: string;
	elapsedMs: number;
	timeoutMs: number;
	status: string;
	expected: unknown;
	actual: unknown;
	cleanup: string[];
	captures: Record<string, string>;
}

async function diagnostics(root: string) {
	const base = nodePath.join(root, ".tmp", "e2e");
	const files = await fs.readdir(base, { recursive: true, withFileTypes: true });
	return Promise.all(
		files
			.filter(file => file.isFile() && file.name.endsWith(".json"))
			.map(async file => {
				const location = nodePath.join(file.parentPath, file.name);
				const raw = await fs.readFile(location, "utf8");
				return { location, raw, data: JSON.parse(raw) as Diagnostic };
			}),
	);
}

interface CaseResources {
	cwd: string;
	config: string;
	profile: string;
	port: number;
	pid: number;
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
		throw error;
	}
}

async function lifecycleFixture(t: Context) {
	const root = await fixture(t);
	await spec(root, "lifecycle");
	await put(root, "config/fixture-settings.json", "keep setup\n");
	await put(root, "config/other-session.jsonl", "keep another session\n");
	await put(
		root,
		"fixture/resource.ts",
		String.raw`
import { renameSync } from "node:fs";
const [out, token] = process.argv.slice(2);
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(token) });
// A real-time safety fuse bounds orphan lifetime if runner process cleanup regresses.
setTimeout(() => server.stop(true), 8000).unref();
await Bun.write(out + ".new", JSON.stringify({ port: server.port, pid: process.pid }));
renameSync(out + ".new", out);
`,
	);
	await suite(
		root,
		"lifecycle/resources",
		String.raw`
const make = (name, outcome, options) => test(name, async t => {
	const attempts = outcome + ".attempts";
	note(attempts, seen(attempts) ? read(attempts) + 1 : 1);
	const settings = path("../config/fixture-settings.json");
	const original = readFileSync(settings);
	writeFileSync(settings, name);
	t.defer(() => { writeFileSync(settings, original); note(outcome + ".restored"); });
	writeFileSync(join(t.cwd, "owned-session.jsonl"), name);
	const portFile = join(t.cwd, "port.json");
	void t.run([process.execPath, path("resource.ts"), portFile, name])
		.catch(error => { if (!t.signal.aborted) note(outcome + ".child-error", String(error)); });
	await t.wait(() => existsSync(portFile) || seen(outcome + ".child-error"), "子服务已监听");
	t.check(existsSync(portFile), "子进程公布监听地址", seen(outcome + ".child-error") && read(outcome + ".child-error"));
	const { port, pid } = JSON.parse(readFileSync(portFile, "utf8"));
	t.equal(await (await fetch("http://127.0.0.1:" + port)).text(), name);
	const abort = Promise.withResolvers();
	if (outcome === "timeout" || outcome === "cancel") {
		t.signal.addEventListener("abort", () => { note(outcome + ".aborted"); abort.resolve(); }, { once: true });
	}
	note(outcome + ".ready", { cwd: t.cwd, config: t.env.OMP_CONFIG_ROOT, profile: t.profile, port, pid });
	if (outcome === "failure") t.check(false, "文件应保留", "文件已丢失");
	if (outcome === "timeout" || outcome === "cancel") await abort.promise;
	if (outcome === "cancel") {
		const resume = Promise.withResolvers();
		process.once("message", () => resume.resolve());
		note("cancel.acquiring");
		await resume.promise;
		const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(name) });
		t.defer(async () => {
			await server.stop(true);
			note("late.closed", existsSync(t.cwd));
		});
	}
}, options);
export default [
	make("结束后清理", "success"),
	make("断言失败后清理", "failure"),
	make("到期后清理", "timeout", { timeoutMs: 2200 }),
	make("主动取消后清理", "cancel"),
	test("超时后独立操作仍执行", async t => {
		await until(t, "timeout.ready");
		await t.wait(() => !existsSync(read("timeout.ready").cwd), "超时项目清理已结束");
		await pass("after-timeout")(t);
	}),
];
`,
	);
	return root;
}

async function assertClean(t: Context, root: string, outcome: string, result: Result) {
	t.check(await marked(root, `${outcome}.ready`), "实际启动过子进程和监听服务", result);
	const { cwd, config, pid, port } = await marker<CaseResources>(root, `${outcome}.ready`);
	t.check(cwd !== root && !cwd.startsWith(root + nodePath.sep), "用例项目独立于运行器夹具", cwd);
	t.check(config.startsWith(nodePath.dirname(cwd) + nodePath.sep), "普通用例的配置保存在仅属于该用例的临时根", {
		cwd,
		config,
	});
	for (const dir of [cwd, config]) {
		const exists = await fs.readdir(dir).then(
			() => true,
			(error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return false;
				throw error;
			},
		);
		t.check(!exists, "用例项目和配置根均已删除", dir);
	}
	t.check(!alive(pid), "用例进程已退出", pid);
	const endpoint = `http://127.0.0.1:${port}`;
	const listening = await fetch(endpoint, { signal: t.signal }).then(
		() => true,
		() => false,
	);
	t.check(!listening, "用例服务不再接受连接", endpoint);
	t.check(await marked(root, `${outcome}.restored`), "已执行设置复原步骤", outcome);
	t.equal(await Bun.file(nodePath.join(root, "config", "fixture-settings.json")).text(), "keep setup\n");
	t.equal(await Bun.file(nodePath.join(root, "config", "other-session.jsonl")).text(), "keep another session\n");
}

export default [
	test("运行器限于现行规格：全选、规格、文件、用例名逐级收窄", async (t: Context) => {
		const root = await fixture(t);
		await spec(root, "main");
		await spec(root, "nested");
		await spec(root, "nested/other");
		await put(root, "openspec/changes/proposed/specs/draft/spec.md");
		await put(root, "openspec/changes/archive/old/specs/obsolete/spec.md");
		await put(root, "e2e/helpers/unregistered.test.ts", 'throw new Error("HELPER_MUST_NOT_RUN");');
		await put(root, "e2e/unregistered/decoy.test.ts", 'throw new Error("UNREGISTERED_SPEC_MUST_NOT_RUN");');
		await suite(
			root,
			"main/commands",
			'export default [test("选择入口之一", pass("one")), test("选择入口之二", pass("two"))];',
		);
		await suite(root, "main/second", 'export default [test("同规格另一个文件", pass("three"))];');
		await suite(root, "nested/other/actions", 'export default [test("另一份嵌套规格", pass("four"))];');
		await suite(root, "nested/parent", 'export default [test("父规格自身行为", pass("five"))];');
		const cases = [
			["main", "选择入口之一", "one"],
			["main", "选择入口之二", "two"],
			["main", "同规格另一个文件", "three"],
			["nested/other", "另一份嵌套规格", "four"],
			["nested", "父规格自身行为", "five"],
		] as const;
		const selections: [string[], number[]][] = [
			[[], [0, 1, 2, 3, 4]],
			[["main"], [0, 1, 2]],
			[["main/commands"], [0, 1]],
			[["main/commands", "-t", "之一"], [0]],
			[["nested/other"], [3]],
			[["nested"], [4]],
		];
		for (const [args, selected] of selections) {
			t.step(`选择 ${args.join(" ") || "全部"}`);
			const result = await start(t, args).result;
			t.check(result.code === 0, "所选范围成功", result);
			for (const [i, [id, name, marker]] of cases.entries()) {
				const file = `${marker}.invoked`;
				t.equal(await marked(root, file), selected.includes(i));
				if (!selected.includes(i)) continue;
				status(t, result.stdout, "PASS", id, name);
				await fs.unlink(nodePath.join(root, "fixture", file));
			}
			const mainCount = selected.filter(i => i < 3).length;
			if (mainCount) summary(t, result.stdout, "main", mainCount, 0, 0, 0);
			if (selected.includes(3)) summary(t, result.stdout, "nested/other", 1, 0, 0, 0);
			if (selected.includes(4)) summary(t, result.stdout, "nested", 1, 0, 0, 0);
		}
	}),
	test("缺目录、无注册、全跳过和无断言均不能全绿，空筛选不启动用例", async (t: Context) => {
		const root = await fixture(t);
		for (const id of ["valid", "missing", "empty-dir", "helper-only", "no-cases", "skipped", "no-assertion"])
			await spec(root, id);
		await fs.mkdir(nodePath.join(root, "e2e", "empty-dir"));
		await suite(root, "valid/cases", 'export default [test("可选行为", pass("selected"))];');
		await put(root, "e2e/helper-only/support.ts", 'throw new Error("NOT_A_TEST");');
		await suite(root, "no-cases/none", "export default [];");
		await suite(
			root,
			"skipped/all",
			'export default [test("尚不能运行", pass("skipped"), { skip: "夹具跳过原因" })];',
		);
		await suite(
			root,
			"no-assertion/cases",
			'export default [test("只有操作没有核对", async t => { t.step("操作不替代断言"); note("body-entered"); })];',
		);

		const bad = await start(t, []).result;
		t.check(bad.code !== 0, "不完整的全量范围不能成功", bad);
		const output = `${bad.stdout}\n${bad.stderr}`;
		for (const [id, why] of [
			["missing", /directory|missing|目录/i],
			["empty-dir", /test|case|用例|测试/i],
			["helper-only", /test|case|用例|测试/i],
			["no-cases", /test|case|用例|测试/i],
			["skipped", /全部跳过|all.*skipped/i],
		] as const) {
			const line = output.split(/\r?\n/).find(line => line.includes(id) && why.test(line.replace(id, "")));
			t.check(line, `诊断指出 ${id} 和其不合格原因`, output);
		}
		t.check(await marked(root, "body-entered"), "空断言由执行后的结果发现，而非源码扫描", bad);
		status(t, bad.stdout, "FAIL", "no-assertion", "只有操作没有核对");
		const empty = (await diagnostics(root)).find(entry => entry.data.spec === "no-assertion")?.data;
		t.check(empty && /assert|断言/i.test(`${empty.expected}\n${empty.actual}`), "明确报告未执行断言", empty);
		t.equal(await marked(root, "skipped.invoked"), false);
		if (await marked(root, "selected.invoked")) await fs.unlink(nodePath.join(root, "fixture", "selected.invoked"));
		await fs.unlink(nodePath.join(root, "fixture", "body-entered"));
		for (const [args, selection] of [
			[["not-a-spec"], "not-a-spec"],
			[["valid/not-a-file"], "valid/not-a-file"],
			[["valid/cases", "-t", "不存在的用例"], "不存在的用例"],
		] as const) {
			const result = await start(t, [...args]).result;
			t.check(
				result.code !== 0 && result.stderr.includes(selection),
				`在 stderr 明确指出未匹配的选项 ${selection}`,
				result,
			);
			t.equal(await marked(root, "selected.invoked"), false);
			t.equal(await marked(root, "body-entered"), false);
		}
		const selected = await start(t, ["valid"]).result;
		t.check(selected.code === 0, "单选不被未选择规格的缺口阻断", selected);
		status(t, selected.stdout, "PASS", "valid", "可选行为");
		t.equal(await marked(root, "selected.invoked"), true);
		t.equal(await marked(root, "body-entered"), false);
	}),
	test("快通道清理后立即领用，机器独占等待两个通道空闲", async (t: Context) => {
		const root = await fixture(t);
		await spec(root, "parallel");
		await suite(
			root,
			"parallel/queue",
			String.raw`
const start = (t, name) => {
	writeFileSync(join(t.cwd, "work"), name);
	note(name + ".start", { profile: t.profile, cwd: t.cwd });
	t.defer(() => note(name + ".cleanup"));
	return () => t.equal(readFileSync(join(t.cwd, "work"), "utf8"), name);
};
export default [
	test("慢任务", async t => {
		const done = start(t, "slow");
		await until(t, "next.cleanup");
		done();
	}),
	test("快任务", async t => {
		const done = start(t, "fast");
		await until(t, "slow.start");
		t.check(read("slow.start").profile !== t.profile, "慢任务与快任务使用不同 Profile", t.profile);
		done();
	}),
	test("整机独占任务", async t => {
		const done = start(t, "exclusive");
		for (const name of ["slow", "fast", "next"]) {
			t.check(seen(name + ".cleanup") && !existsSync(read(name + ".start").cwd), "独占任务等待已有任务清理", name);
		}
		done();
	}, { exclusive: true }),
	test("空闲通道接续", async t => {
		const done = start(t, "next");
		const fast = read("fast.start");
		t.equal(t.profile, fast.profile);
		t.check(seen("fast.cleanup") && !existsSync(fast.cwd), "快任务目录删除后才领用", fast);
		t.check(!seen("slow.cleanup") && existsSync(read("slow.start").cwd), "慢任务尚未结束", read("slow.start"));
		done();
	}),
];
`,
		);
		const result = await start(t, []).result;
		t.check(result.code === 0, "所有调度约束均在用例现场满足", result);
		const starts = await Promise.all(
			["slow", "fast", "next", "exclusive"].map(name => marker<CaseResources>(root, `${name}.start`)),
		);
		t.equal([...new Set(starts.slice(0, 2).map(job => job.profile))].sort(), ["debug1", "debug2"]);
		t.equal(new Set(starts.map(job => job.cwd)).size, 4);
		for (const [i, name] of ["慢任务", "快任务", "空闲通道接续", "整机独占任务"].entries()) {
			status(t, result.stdout, "PASS", "parallel", name, new RegExp(`\\b${starts[i].profile}\\b`));
		}
		summary(t, result.stdout, "parallel", 4, 0, 0, 0);
	}),
	test("重叠运行不能复用尚在清理的 Profile，独占须在所有通道释放后启动", async (t: Context) => {
		const root = await fixture(t);
		await spec(root, "leases");
		let cleanupArrived = false;
		const release = Promise.withResolvers<void>();
		const gate = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch() {
				cleanupArrived = true;
				await release.promise;
				return new Response("released");
			},
		});
		t.defer(() => {
			release.resolve();
			gate.stop(true);
		});
		await suite(
			root,
			"leases/owner",
			String.raw`
export default [test("占用通道且保持到清理完成", async t => {
	note("owner", t.profile);
	t.defer(async () => {
		const response = await fetch("http://127.0.0.1:${gate.port}");
		if (await response.text() !== "released") throw new Error("清理屏障没有释放");
		note("owner.released");
	});
	await pass("owner-did-work")(t);
})];
`,
		);
		await suite(
			root,
			"leases/contender",
			String.raw`
export default [
	test("普通竞争者使用另一个 Profile", async t => {
		t.check(t.profile !== read("owner"), "不得复用正在清理的 Profile", t.profile);
		t.equal(seen("owner.released"), false);
	}),
	test("独占竞争者只能在释放后进入", pass("exclusive"), { exclusive: true }),
];
`,
		);
		const owner = start(t, ["leases/owner"]);
		try {
			await t.wait(() => cleanupArrived || owner.proc.exitCode !== null, "持有者进入清理屏障", 5000);
			if (!cleanupArrived) t.check(false, "持有者进入清理屏障后才启动竞争者", await owner.result);
			const contender = await start(t, ["leases/contender", "-t", "普通竞争者"]).result;
			t.check(contender.code === 0, "普通竞争者可使用空闲通道", contender);
			status(t, contender.stdout, "PASS", "leases", "普通竞争者使用另一个 Profile");
			const exclusive = await start(t, ["leases/contender", "-t", "独占竞争者"]).result;
			t.check(exclusive.code !== 0, "有另一运行占用通道时独占必须阻断", exclusive);
			status(t, exclusive.stdout, "BLOCKED", "leases", "独占竞争者只能在释放后进入", /\s-\s/);
			summary(t, exclusive.stdout, "leases", 0, 0, 0, 1);
			t.equal(await marked(root, "exclusive.invoked"), false);
		} finally {
			release.resolve();
		}
		const complete = await owner.result;
		t.check(complete.code === 0 && (await marked(root, "owner.released")), "持有运行完成清理并释放租约", complete);
		const retry = await start(t, ["leases/contender", "-t", "独占竞争者"]).result;
		t.check(retry.code === 0, "清理后另一运行能够独占", retry);
		status(t, retry.stdout, "PASS", "leases", "独占竞争者只能在释放后进入");
		t.equal(await marked(root, "exclusive.invoked"), true);
	}),
	test("成功、失败、自定义超时和 IPC 取消均关闭子进程并清理用例资源", async (t: Context) => {
		const root = await lifecycleFixture(t);
		for (const [outcome, name] of [
			["success", "结束后清理"],
			["failure", "断言失败后清理"],
			["timeout", "到期后清理"],
			["cancel", "主动取消后清理"],
		]) {
			t.step(name);
			const filter = outcome === "timeout" ? `${name}|超时后独立操作仍执行` : name;
			const run = start(t, ["lifecycle/resources", "-t", filter], outcome === "cancel");
			if (outcome === "cancel") {
				await t.wait(
					async () => run.proc.exitCode !== null || (await marked(root, "cancel.ready")),
					"子用例开始且子进程监听后再取消",
					5000,
				);
				if (run.proc.exitCode !== null) t.check(false, "取消前子用例仍在运行", await run.result);
				run.proc.send("cancel");
				await t.wait(() => marked(root, "cancel.acquiring"), "取消时仍在创建服务");
				run.proc.send("finish-acquisition");
			}
			const result = await run.result;
			t.check(
				outcome === "success" ? result.code === 0 : result.code !== 0,
				"退出码反映成功、失败、超时或取消",
				result,
			);
			await assertClean(t, root, outcome, result);
			t.equal(await marker<number>(root, `${outcome}.attempts`), 1);
			if (outcome === "timeout" || outcome === "cancel") {
				t.equal(await marked(root, `${outcome}.aborted`), true);
				const evidence = (await diagnostics(root)).find(entry => entry.data.name === name)?.data;
				t.check(evidence, "中止后有可诊断结果", result);
				if (outcome === "timeout") {
					t.equal(evidence.timeoutMs, 2200);
					t.check(
						evidence.elapsedMs >= 2200 && /\btime[ -]?out\b|\btimed out\b|超时/i.test(JSON.stringify(evidence)),
						"实际达到期限且报告超时",
						evidence,
					);
					status(t, result.stdout, "PASS", "lifecycle", "超时后独立操作仍执行");
					summary(t, result.stdout, "lifecycle", 1, 1, 0, 0);
				} else {
					t.check(/cancel|取消/i.test(JSON.stringify(evidence)), "取消和超时有不同诊断", evidence);
					t.equal(await marker<boolean>(root, "late.closed"), true);
				}
			}
		}
	}),
	test("清理异常另报、保留原断言失败且健康通道继续接单", async (t: Context) => {
		const root = await fixture(t);
		await spec(root, "quarantine");
		await suite(
			root,
			"quarantine/cleanup",
			String.raw`
export default [
	test("断言和清理分别失败", async t => {
		note("dirty", t.profile);
		t.defer(() => { throw new Error("FIXTURE_CLEANUP_REFUSED"); });
		t.defer(async () => {
			Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("stuck") });
			await Promise.withResolvers().promise;
		});
		await until(t, "healthy");
		t.check(false, "预期原值", "实际坏值");
	}),
	test("健康通道暂时占用", async t => {
		note("healthy", t.profile);
		await until(t, "release");
		t.check(read("dirty") !== t.profile, "不能占用故障通道", t.profile);
	}),
	test("剩余任务由健康通道领取", async t => {
		t.equal(t.profile, read("healthy"));
	}),
];
`,
		);
		const run = start(t, []);
		await t.wait(
			() => run.stderr().includes("CLEANUP") || run.proc.exitCode !== null,
			"运行器单独报告清理异常",
			12_000,
		);
		if (run.proc.exitCode !== null) t.check(false, "另一通道仍在等待时报告清理异常", await run.result);
		await put(root, "fixture/release", "true");
		const result = await run.result;
		t.check(result.code !== 0, "清理错误及原失败不能被后续成功掩盖", result);
		const dirty = await marker<string>(root, "dirty");
		const healthy = await marker<string>(root, "healthy");
		t.check(
			result.stderr
				.split(/\r?\n/)
				.some(line => line.includes("CLEANUP") && line.includes(dirty) && line.includes("FIXTURE_CLEANUP_REFUSED")),
			"清理行包含故障 Profile 和具体异常",
			result,
		);
		status(t, result.stdout, "FAIL", "quarantine", "断言和清理分别失败", new RegExp(`\\b${dirty}\\b`));
		status(t, result.stdout, "PASS", "quarantine", "剩余任务由健康通道领取", new RegExp(`\\b${healthy}\\b`));
		summary(t, result.stdout, "quarantine", 2, 1, 0, 0);
		const evidence = (await diagnostics(root)).find(entry => entry.data.name === "断言和清理分别失败")?.data;
		t.check(evidence, "原失败证据仍然保留", result);
		t.equal(evidence.expected, "预期原值");
		t.equal(evidence.actual, "实际坏值");
		t.check(
			evidence.cleanup.some(message => message.includes("清理超时")),
			"挂起的清理有明确期限",
			evidence,
		);
		t.check(
			evidence.cleanup.some(message => message.includes("FIXTURE_CLEANUP_REFUSED")),
			"诊断额外保留清理异常",
			evidence,
		);
	}),
	test("模型用例每次只复制默认环境启用的 Go 登录，临时副本随用例清理", async (t: Context) => {
		const root = await fixture(t);
		await spec(root, "login");
		await spec(root, "bundled-workflows");
		const packages = nodePath.join(root, "packages");
		await fs.symlink(nodePath.join(t.root, "packages"), packages, "junction");
		t.defer(() => fs.unlink(packages));
		const source = nodePath.join(root, "config", "agent", "agent.db");
		await fs.mkdir(nodePath.dirname(source));
		using db = new Database(source);
		new SqliteAuthCredentialStore(db, { borrowConnection: true }).close();
		db.run(`INSERT INTO auth_credentials (provider, credential_type, data, disabled_cause) VALUES
			('opencode-go','api_key','first',NULL), ('opencode-go','api_key','disabled','revoked'),
			('other','api_key','unrelated',NULL)`);
		for (const profile of ["debug1", "debug2"]) await put(root, `config/profiles/${profile}/agent/agent.db`, "keep");
		await suite(
			root,
			"login/cases",
			String.raw`
import { Database } from "bun:sqlite";
export default [
	...["model", "team"].map(kind => test(kind, async t => {
		const file = join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent", "agent.db");
		t.equal(t.env.OMP_CONFIG_ROOT, join(t.dir, "config"));
		using copy = new Database(file, { readonly: true });
		t.equal(copy.query("SELECT provider, data FROM auth_credentials").all(),
			[{ provider: "opencode-go", data: read("current") }]);
		note(kind, file);
	}, { kind })),
	test("ordinary", async t => {
		t.equal(existsSync(join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent", "agent.db")), false);
	}),
];`,
		);
		await suite(
			root,
			"bundled-workflows/isolated",
			String.raw`
import { dirname } from "node:path";
import { readdirSync } from "node:fs";
export default [test("技能项目不会向上继承日常用户配置", async t => {
	t.equal(dirname(t.cwd), t.env.USERPROFILE);
	t.equal(readdirSync(t.cwd), []);
}, { kind: "model" })];`,
		);
		for (const value of ["first", "second"]) {
			db.run("UPDATE auth_credentials SET data = ? WHERE provider = 'opencode-go' AND disabled_cause IS NULL", [
				value,
			]);
			await put(root, "fixture/current", JSON.stringify(value));
			const result = await start(t, []).result;
			t.check(result.code === 0, "主模型和团队读取当前登录，普通用例没有登录", result);
			summary(t, result.stdout, "login", 3, 0, 0, 0);
			summary(t, result.stdout, "bundled-workflows", 1, 0, 0, 0);
			for (const kind of ["model", "team"])
				t.equal(await Bun.file(await marker<string>(root, kind)).exists(), false);
		}
		db.run("UPDATE auth_credentials SET disabled_cause = 'revoked' WHERE provider = 'opencode-go'");
		const blocked = await start(t, ["login", "-t", "^model$"]).result;
		status(t, blocked.stdout, "BLOCKED", "login", "model");
		t.equal(db.query("SELECT data FROM auth_credentials ORDER BY id").values(), [
			["second"],
			["disabled"],
			["unrelated"],
		]);
		for (const profile of ["debug1", "debug2"])
			t.equal(await Bun.file(nodePath.join(root, `config/profiles/${profile}/agent/agent.db`)).text(), "keep");
	}),
	test("默认登录库路径不可访问时阻断模型用例，普通用例仍能执行", async (t: Context) => {
		const root = await fixture(t);
		await spec(root, "unreadable");
		// A file in place of the parent directory denies traversal without changing Windows ACLs.
		await put(root, "config/agent", "not a directory");
		await suite(
			root,
			"unreadable/cases",
			`export default [
				test("不可访问的登录库", pass("model"), { kind: "model" }),
				test("不依赖登录", pass("ordinary")),
			];`,
		);
		const result = await start(t, []).result;
		t.check(result.code !== 0, "登录库异常不报告全绿", result);
		status(t, result.stdout, "BLOCKED", "unreadable", "不可访问的登录库");
		status(t, result.stdout, "PASS", "unreadable", "不依赖登录");
		t.equal(await marked(root, "model.invoked"), false);
		const [diagnostic] = await diagnostics(root);
		t.check(/登录库/.test(String(diagnostic.data.actual)), "说明无法读取登录库", diagnostic.data.actual);
	}),
	test("一次执行、分规格汇总、三档期限与脱敏失败资料", async (t: Context) => {
		const root = await fixture(t);
		await spec(root, "diagnostic");
		await spec(root, "unaffected");
		const secret = "FIXTURE_TEST_SECRET_MUST_NOT_PERSIST";
		const bearer = "fixture-authorization-header-value";
		t.secret(secret);
		t.secret(bearer);
		await put(root, ".tmp/test-ts.log", "existing language log\n");
		await put(root, ".tmp/e2e/previous/old.json", '{"original":true}\n');
		await suite(
			root,
			"diagnostic/outcomes",
			String.raw`
export default [
	test("结果不符并记录现场", async t => {
		t.equal(t.timeoutMs, 30_000);
		const secret = ${JSON.stringify(secret)};
		const count = seen("runs") ? read("runs") + 1 : 1;
		note("runs", count);
		note("failed-project", t.cwd);
		t.secret(secret);
		const terminal = await t.run([process.execPath, "-e", 'console.log("现场可辨识：校验未通过"); console.log(process.argv[1])', secret]);
		t.equal(terminal.code, 0);
		t.step("核对输出文件内容");
		t.capture("screen", terminal.stdout + secret.slice(0, 3) + "\x1b[0m" + secret.slice(3));
		t.capture("paths", JSON.stringify({ file: "C:\\Users\\FixturePerson\\Documents\\output.txt", temp: "c:\\users\\FIXTUR~1\\Temp\\out" }));
		t.capture("stdout", "命令输出 " + secret + " Authorization: Bearer ${bearer}");
		t.check(false, "应有校验通过标记", "实际校验失败 " + secret);
	}),
	// Fixture root has no login. Exercise timeout selection and preflight blocking without making model calls.
	test("无登录的模型用例报告期限", pass("model-ran"), { kind: "model" }),
	test("无登录的复杂用例报告期限", pass("team-ran"), { kind: "team" }),
	test("明确跳过的样例", pass("skip-ran"), { skip: "夹具声明的跳过" }),
];
`,
		);
		await suite(
			root,
			"unaffected/ok",
			String.raw`
export default [test("独立任务仍然执行", async t => {
		await until(t, "failed-project");
		await t.wait(() => !existsSync(read("failed-project")), "失败项目已清理");
		await pass("unaffected")(t);
})];
`,
		);
		const result = await start(t, []).result;
		t.check(result.code !== 0, "后续通过不掩盖失败或阻断", result);
		status(t, result.stdout, "FAIL", "diagnostic", "结果不符并记录现场");
		status(t, result.stdout, "BLOCKED", "diagnostic", "无登录的模型用例报告期限");
		status(t, result.stdout, "BLOCKED", "diagnostic", "无登录的复杂用例报告期限");
		// Skipped items have no acquired lane, but their row still reports a profile field.
		status(t, result.stdout, "SKIP", "diagnostic", "明确跳过的样例", /\s-\s/);
		status(t, result.stdout, "PASS", "unaffected", "独立任务仍然执行");
		summary(t, result.stdout, "diagnostic", 0, 1, 1, 2);
		summary(t, result.stdout, "unaffected", 1, 0, 0, 0);
		t.equal(await marker<number>(root, "runs"), 1);
		for (const name of ["skip-ran", "model-ran", "team-ran"]) t.equal(await marked(root, `${name}.invoked`), false);
		t.equal(await marked(root, "unaffected.invoked"), true);
		t.equal(await Bun.file(nodePath.join(root, ".tmp", "test-ts.log")).text(), "existing language log\n");
		t.equal(await Bun.file(nodePath.join(root, ".tmp", "e2e", "previous", "old.json")).text(), '{"original":true}\n');
		const files = (await diagnostics(root)).filter(entry => entry.data.spec === "diagnostic");
		t.equal(files.length, 3);
		for (const [name, timeoutMs, expectedStatus] of [
			["结果不符并记录现场", 30_000, "FAIL"],
			["无登录的模型用例报告期限", 120_000, "BLOCKED"],
			["无登录的复杂用例报告期限", 300_000, "BLOCKED"],
		] as const) {
			const evidence = files.find(entry => entry.data.name === name);
			t.check(evidence, `按用例保存 ${name} 的诊断`, files);
			const { location, raw, data } = evidence;
			t.equal(location.slice(nodePath.join(root, ".tmp", "e2e").length + 1).split(nodePath.sep).length, 2);
			t.equal(data.timeoutMs, timeoutMs);
			t.equal(data.status, expectedStatus);
			t.check(
				/^debug[12]$/.test(data.profile) && Number.isFinite(data.elapsedMs) && data.elapsedMs >= 0,
				"诊断保留 Profile 和实际毫秒耗时",
				data,
			);
			t.check(!raw.includes(secret) && !raw.includes(bearer), "用例资料不得保存密钥或认证头令牌", location);
			if (timeoutMs !== 30_000) {
				t.equal(data.model, "opencode-go/free");
				t.check(
					/Profile|登录|凭据|credentials?/i.test(String(data.actual)),
					"阻断诊断指出隔离环境缺少真实调用前置条件",
					data.actual,
				);
			} else {
				t.equal(data.step, "核对输出文件内容");
				t.equal(data.expected, "应有校验通过标记");
				t.check(JSON.stringify(data.actual).includes("实际校验失败"), "保留脱敏后的实际结果", data.actual);
				t.check(data.captures.screen.includes("现场可辨识：校验未通过"), "保留脱敏后的终端画面", data.captures);
				t.check(data.captures.stdout.includes("命令输出"), "保留脱敏后的进程输出", data.captures);
				t.check(
					data.captures.paths.includes("output.txt") && !/FixturePerson|FIXTUR~1/i.test(raw),
					"转义路径与短路径不得暴露用户名",
					location,
				);
			}
		}
	}),
];
