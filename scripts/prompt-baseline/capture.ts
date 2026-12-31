import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, writeFile } from "node:fs/promises";
import { removeWithRetries } from "@oh-my-pi/pi-utils/temp";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { freeModel, prepareModel } from "../../e2e/helpers/model";
import { environment, safe } from "../../e2e/helpers/runtime";
import type { TerminalContext } from "../../e2e/helpers/terminal";
import { captureMode, type Mode, modePrompt } from "./modes";
import { type Body, model, readTraces, type Samples, type Variant } from "./records";

const greeting = "请只回复 OMP_BASELINE_OK，不要调用任何工具。";
const search = "请只调用一次内置 grep 工具，在 sample.txt 中搜索 ^sample_id=，不要用其他工具。只回复等号右边的值。";
const delegate =
	"请只调用一次 task 工具，明确指定 agent 为 task，name 为 Probe，派发原文：“不要使用工具，只回复 CHILD_OK”。必须实际派工；等子代理完成后只转述它的答案。";
const continuation = "只回复上一轮的完整答案，不要调用工具。";
const fail = (reason: string): never => {
	throw new Error(reason);
};

async function run(cmd: string[], cwd: string, env: Record<string, string>, signal: AbortSignal) {
	const proc = Bun.spawn(cmd, { cwd, env, signal, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (code !== 0) throw new Error(`OMP 退出 ${code}: ${safe(err || out).slice(-600)}`);
	return Bun.stripANSI(out).trim();
}

interface Runtime {
	dir: string;
	env: Record<string, string>;
	cli: string[];
	args: string[];
}

async function prepare(root: string, dir: string, upstream: boolean): Promise<Runtime> {
	const profile = "debug1";
	const env = await environment(dir, profile);
	const cwd = path.join(dir, "catalog");
	await mkdir(cwd);
	const signal = AbortSignal.timeout(120_000);
	// Reuse the live-run isolation policy and read-only login copy, never the E2E test runner.
	const args = await prepareModel(
		{ root, dir, cwd, profile, env, signal, block: fail, step: console.log },
		"prompt-baseline",
	);
	// Stock OMP uses HOME/.omp rather than the Fork's OMP_CONFIG_ROOT.
	const isolated = path.join(env.HOME, ".omp");
	await rename(env.OMP_CONFIG_ROOT, isolated);
	env.OMP_CONFIG_ROOT = isolated;
	env.OMP_DAEMON_DIR = env.OMP_DAEMON_DEFAULT_DIR;
	env.OMP_SKIP_SETUP = "1";
	const overlay = path.join(dir, "manual-policy.json");
	const policy = JSON.parse(await Bun.file(args[args.indexOf("--config") + 1]).text(), (_, v) =>
		v === freeModel ? model : v,
	);
	for (const name of ["sonic", "scan", "security-reviewer"]) policy["task.agentModelOverrides"][name] = model;
	policy["task.workerThreads"] = 0;
	assert.deepEqual(policy.enabledModels, [model]);
	assert(Object.values(policy.modelRoles).every(m => m === model));
	assert.equal(policy["retry.modelFallback"], false);
	assert.equal(policy["retry.usageAwareFallback"], false);
	assert(Object.values(policy["retry.fallbackChains"]).every(list => Array.isArray(list) && !list.length));
	await writeFile(overlay, JSON.stringify(policy));
	const cli = [process.execPath, "--no-env-file", path.join(root, "packages/coding-agent/src/cli.ts")];
	const listing = await run(
		[...cli, "models", "refresh", "opencode-go", "--config", overlay, "--json", "--no-extensions"],
		cwd,
		env,
		signal,
	);
	const row = JSON.parse(listing).models.find((m: { selector: string }) => m.selector === model);
	// The original registry does not classify Go prices. The Fork's fresh catalog is checked first.
	if (!row || row.kind !== "chat" || (!upstream && row.pricingStatus !== "free"))
		fail(`无法确认 ${model} 可用且免费，拒绝替换模型`);
	args[args.indexOf("--config") + 1] = overlay;
	args[args.indexOf("--only-mcp") + 1] = "no-mcp-for-prompt-probe";
	for (const flag of ["--model", "--models"]) {
		const at = args.indexOf(flag);
		assert(at >= 0 && args[at + 1] === freeModel);
		args[at + 1] = model;
	}
	env.PI_REQ_DEBUG = "1";
	return { dir, env, cli, args };
}

async function interactive(runtime: Runtime, cwd: string, argv: string[], mode: Mode, signal: AbortSignal) {
	const cleanup: Array<() => void | Promise<void>> = [];
	let lastFrame = "";
	const terminal: TerminalContext = {
		dir: runtime.dir,
		cwd,
		env: runtime.env,
		signal,
		block: fail,
		equal: assert.deepStrictEqual,
		cliArgs: extra => [...argv, ...extra],
		defer: fn => cleanup.push(fn),
		capture: (_, value) => {
			lastFrame = value;
		},
		async wait(predicate, expected, ms = 15_000) {
			const deadline = performance.now() + ms;
			while (!(await predicate())) {
				if (performance.now() >= deadline) fail(expected);
				await delay(80, undefined, { signal });
			}
		},
	};
	try {
		await captureMode(terminal, mode);
	} catch (error) {
		console.error(safe(lastFrame).slice(-750));
		throw error;
	} finally {
		for (const fn of cleanup.reverse()) await fn();
	}
}

function includes(body: Body, text: string) {
	return JSON.stringify(body.messages).includes(text);
}

async function collect(runtime: Runtime, variant: Variant): Promise<Samples> {
	const samples: Samples = {};
	const pi = variant === "pi";
	const modes: Mode[] = pi
		? ["requirements"]
		: variant === "fork"
			? ["vibe", "requirements", "solution", "team"]
			: ["vibe"];
	async function scenario(name: string, mode?: Mode) {
		console.log(`采集 ${variant}/${name}`);
		const base = await mkdtemp(path.join(runtime.dir, "case-"));
		const cwd = path.join(base, "project");
		await mkdir(cwd);
		const args = [...runtime.args, "--no-title"];
		args[args.indexOf("--cwd") + 1] = cwd;
		args[args.indexOf("--session-dir") + 1] = path.join(base, "sessions");
		const signal = AbortSignal.timeout(name === "child" ? 300_000 : 120_000);
		const argv = (usePi: boolean) => [...runtime.cli, ...args, ...(usePi ? ["--pi"] : [])];
		const print = (usePi: boolean, prompt: string, ...extra: string[]) =>
			run([...argv(usePi), ...extra, "-p", prompt], cwd, runtime.env, signal);
		if (mode) await interactive(runtime, cwd, argv(pi), mode, signal);
		else if (name === "grep") {
			await writeFile(path.join(cwd, "sample.txt"), "name=baseline\nsample_id=J84R63\nmode=demo\n");
			assert.equal(await print(pi, search), "J84R63");
		} else if (name === "child") {
			const reply = await print(pi, delegate);
			assert(reply.includes("CHILD_OK"), "未收到子任务的答案");
		} else {
			assert.equal(await print(name === "switch" ? !pi : pi, greeting), "OMP_BASELINE_OK");
			if (name !== "baseline") assert.equal(await print(pi, continuation, "-c"), "OMP_BASELINE_OK");
		}
		const traces = await readTraces(cwd, runtime.dir);
		const successful = traces.filter(t => t.status === 200).map(t => t.body);
		const last = successful.at(-1)!;
		assert(
			successful.some(b => b.tools?.length && b.messages.some(m => m.role === "system")),
			"缺少系统提示或工具清单",
		);
		if (mode) {
			assert(
				successful.some(b => includes(b, modePrompt) && b.tools?.some(t => t.function.name === "vibe_spawn")),
				`未采集到 /${mode} 模式请求`,
			);
		} else if (name === "grep") {
			const messages = last.messages;
			const calls = messages.flatMap(m => m.tool_calls ?? []);
			assert.equal(calls.length, 1);
			assert.equal(calls[0].function.name, "grep");
			assert(
				messages.some(
					m =>
						m.role === "tool" &&
						m.tool_call_id === calls[0].id &&
						JSON.stringify(m.content).includes("sample_id=J84R63"),
				),
				"缺少实际 grep 结果",
			);
		} else if (name === "child") {
			assert(
				successful.some(b =>
					b.messages.some(m => m.role === "system" && JSON.stringify(m.content).includes("⁂ Role")),
				),
				"未捕获子代理自身请求",
			);
			assert(
				successful.some(b => b.messages.some(m => m.tool_calls?.some(c => c.function.name === "task"))),
				"没有实际派工",
			);
		} else if (name !== "baseline") {
			assert(
				includes(last, continuation) &&
					last.messages.some(m => m.role === "assistant" && JSON.stringify(m.content).includes("OMP_BASELINE_OK")),
				"未恢复前次回答",
			);
		}
		samples[name] = traces;
		console.log(`  ${traces.map(t => t.status).join(" → ")}，${successful.length} 次成功请求`);
	}
	for (const name of [
		"baseline",
		"grep",
		"resume",
		...(variant === "upstream" ? [] : ["switch"]),
		"child",
		...modes,
	]) {
		try {
			await scenario(
				name,
				modes.find(m => m === name),
			);
		} catch (error) {
			console.error(`${variant}/${name} 采集失败：`, error);
			process.exitCode = 1;
		}
	}
	return samples;
}

if (import.meta.main) {
	const [flag, selected, upstreamRoot] = process.argv.slice(2);
	const root = path.resolve(import.meta.dir, "../..");
	const tmp = path.dirname(upstreamRoot);
	if (
		flag !== "--model" ||
		selected !== model ||
		path.relative(os.tmpdir(), path.dirname(tmp)) !== "" ||
		!/^omp-prompt-source-[a-zA-Z0-9]+$/.test(path.basename(tmp)) ||
		path.basename(upstreamRoot) !== "upstream"
	)
		fail("请通过 scripts/prompt-baseline.ts 启动采集");
	const labs: Runtime[] = [];
	async function lab(source: string, isUpstream: boolean) {
		const dir = await mkdtemp(path.join(os.tmpdir(), "omp-e2e-"));
		try {
			const runtime = await prepare(source, dir, isUpstream);
			labs.push(runtime);
			return runtime;
		} catch (error) {
			await removeWithRetries(dir);
			throw error;
		}
	}
	try {
		const fork = await lab(root, false);
		const stock = await lab(upstreamRoot, true);
		const samples = {
			upstream: await collect(stock, "upstream"),
			fork: await collect(fork, "fork"),
			pi: await collect(fork, "pi"),
		};
		await writeFile(path.join(tmp, "samples.json"), JSON.stringify(samples), { flag: "wx" });
	} finally {
		const cleanup = await Promise.allSettled(
			labs.map(async t => {
				try {
					if (await Bun.file(path.join(t.env.OMP_DAEMON_DIR, "daemon.db")).exists())
						await run(
							[process.execPath, path.join(root, "e2e/helpers/stop-daemon.ts")],
							t.dir,
							t.env,
							AbortSignal.timeout(8000),
						);
				} finally {
					await removeWithRetries(t.dir);
				}
			}),
		);
		for (const status of cleanup) if (status.status === "rejected") throw status.reason;
	}
}
