import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createDiagnosticRedactor } from "@oh-my-pi/pi-utils/logger/redact";
import { exec, type ExecResult } from "@oh-my-pi/pi-utils/ptree";
import { removeWithRetries, TempDir } from "@oh-my-pi/pi-utils/temp";
import { modelBlocked, prepareModel } from "./model";
import type { Context, Options, TestCase } from "./suite";

export interface Selected extends TestCase {
	spec: string;
	file: string;
}

export type Status = "PASS" | "FAIL" | "SKIP" | "BLOCKED";
const limits = { normal: 30_000, model: 120_000, team: 300_000 };
const redact = createDiagnosticRedactor();
// File paths can be nested in JSON, Bun.inspect output, or the short Windows TEMP path.
const home = new RegExp(
	os
		.homedir()
		.split(/[\\/]/)
		.map(RegExp.escape)
		.join(String.raw`[\\/]+`),
	process.platform === "win32" ? "gi" : "g",
);

export function safe(text: string): string {
	return redact(Bun.stripANSI(text))
		.replace(home, "~")
		.replace(/[a-z]:[\\/]+Users[\\/]+[^\\/"\r\n]+(?=[\\/])/gi, "~")
		.replace(/\b(?:Basic|Bearer)\s+[^\s,]+/gi, "[REDACTED]")
		.replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, "[email]");
}

class Blocked extends Error {}
class Mismatch extends Error {
	constructor(
		readonly expected: unknown,
		readonly actual: unknown,
	) {
		super("结果不符");
	}
}

async function environment(dir: string, profile: string) {
	// Defined but not "1": disable daily usage delivery without selecting intranet mode.
	const env: Record<string, string> = {
		OMP_PROFILE: profile,
		OMP_OFFLINE: "0",
		// Session leases otherwise use a machine-wide daemon even with an isolated config root.
		OMP_DAEMON_DEFAULT_DIR: path.join(dir, "daemon"),
		OMP_DAEMON_IDLE_GRACE_MS: "200",
		// ConPTY teardown can disconnect a session without a graceful lease release.
		OMP_DAEMON_RESUME_LEASE_GRACE_MS: "500",
		BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
	};
	for (const key of [
		"PATH",
		"PATHEXT",
		"SystemRoot",
		"WINDIR",
		"ComSpec",
		"SYSTEMDRIVE",
		"ProgramFiles",
		"ProgramFiles(x86)",
		"ProgramData",
		"PROCESSOR_ARCHITECTURE",
		"NUMBER_OF_PROCESSORS",
		"OS",
		"LANG",
		"TEMP",
		"TMP",
	]) {
		const value = process.env[key];
		if (value) env[key] = value;
	}
	env.PATH = path.dirname(process.execPath) + path.delimiter + env.PATH;
	env.USERPROFILE = env.HOME = path.join(dir, "home");
	env.APPDATA = path.join(env.HOME, "AppData", "Roaming");
	env.LOCALAPPDATA = path.join(env.HOME, "AppData", "Local");
	env.OMP_CONFIG_ROOT = path.join(dir, "config");
	for (const folder of [env.APPDATA, env.LOCALAPPDATA, env.OMP_CONFIG_ROOT])
		await fs.mkdir(folder, { recursive: true });
	return env;
}

// A second model, profile, overlay or resume flag would supersede the real-run policy.
function checkRealArgs(args: string[]) {
	let print = false;
	for (let i = 0; i < args.length; i++) {
		const flag = args[i];
		if (flag === "-p" || flag === "--print") {
			print = true;
			continue;
		}
		if (print && i === args.length - 1 && !flag.startsWith("-")) continue;
		if (
			[
				"--no-session",
				"--no-title",
				"--no-lsp",
				"--no-extensions",
				"--no-tools",
				"--no-mcp",
				"--no-skills",
				"--no-context-files",
			].includes(flag)
		)
			continue;
		if (flag === "--mode" && ["print", "json", "rpc", "rpc-ui"].includes(args[i + 1])) {
			i++;
			continue;
		}
		if (flag === "--session-id" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(args[i + 1] ?? "")) {
			i++;
			continue;
		}
		if (flag === "--tools" && /^[a-zA-Z0-9_,]+$/.test(args[i + 1] ?? "")) {
			i++;
			continue;
		}
		throw new Blocked("真实模型启动参数可能覆盖验收限制，已阻止启动");
	}
}

export async function execute(root: string, item: Selected, profile: string, cancellation: AbortSignal) {
	const { name, spec, file, kind = "normal", timeoutMs = limits[kind] } = item;
	const real = kind !== "normal";
	const start = performance.now();
	const controller = new AbortController();
	const signal = AbortSignal.any([controller.signal, cancellation]);
	const timeout = setTimeout(() => controller.abort(new Error(`超时 ${timeoutMs}ms`)), timeoutMs);
	const cleanup: string[] = [];
	const deferred: (() => void | Promise<void>)[] = [];
	const pending = new Set<Promise<ExecResult>>();
	let body: Promise<void> | undefined;
	let drained = false;
	const cleanupError = (error: unknown) => {
		cleanup.push(String(error));
	};
	const secrets = new Set<string>();
	const captures = new Map<string, string>();
	let status: Status = "PASS";
	let step = name;
	let checks = 0;
	let expected: unknown = "操作成功";
	let actual: unknown;
	let modelArgs: string[] = [];
	let project: TempDir | undefined;
	try {
		project = await TempDir.create("omp-e2e-");
		const dir = project.path();
		const env = await environment(dir, profile);
		// Project discovery stops at HOME. Keep trusted skill projects below that boundary.
		let cwd = path.join(real && spec === "bundled-workflows" ? env.HOME : dir, "project");
		if (item.trackFileChanges) {
			const parent = path.join(root, ".tmp", "e2e");
			await fs.mkdir(parent, { recursive: true });
			const workspace = await fs.mkdtemp(path.join(parent, "workspace-"));
			deferred.push(() => removeWithRetries(workspace));
			cwd = workspace;
		} else {
			await fs.mkdir(cwd);
		}
		const daemonDir = env.OMP_DAEMON_DEFAULT_DIR;
		const preload = project.join("record-cli.ts");
		if (real) {
			// Forced terminal teardown skips the CLI exit hook. Identify only our own debug advertisements.
			await Bun.write(preload, 'await Bun.write(import.meta.dir + "/" + process.pid + ".cli-pid", "");');
		}
		deferred.push(async () => {
			if (
				!(await Bun.file(path.join(daemonDir, "daemon.db")).exists()) &&
				(!real || !(await fs.readdir(dir)).some(name => name.endsWith(".cli-pid")))
			)
				return;
			// The daemon client resolves its endpoint from process.env. Never change it in the shared runner.
			await exec([process.execPath, path.join(import.meta.dir, "stop-daemon.ts")], {
				cwd: dir,
				env: { ...env, OMP_DAEMON_DIR: daemonDir, OMP_DAEMON_TCP: "" },
				signal: AbortSignal.timeout(5000),
				stderr: "full",
			});
		});
		const t: Context = {
			root,
			dir,
			cwd,
			profile,
			env,
			signal,
			timeoutMs,
			step(label) {
				signal.throwIfAborted();
				step = label;
			},
			check(ok, want, got): asserts ok {
				signal.throwIfAborted();
				if (!ok) throw new Mismatch(want, got);
				checks++;
			},
			equal(got, want) {
				signal.throwIfAborted();
				if (!isDeepStrictEqual(got, want)) throw new Mismatch(want, got);
				checks++;
			},
			block(reason): never {
				throw new Blocked(reason);
			},
			defer(fn) {
				if (drained) {
					// A cancelled body can outlive even its cleanup deadline.
					void Promise.resolve().then(fn).catch(cleanupError);
				} else deferred.push(fn);
			},
			secret(value) {
				if (value) secrets.add(value);
			},
			capture(label, value) {
				captures.set(label, value);
			},
			async wait(predicate, want, ms = timeoutMs) {
				const end = performance.now() + ms;
				expected = want;
				while (true) {
					signal.throwIfAborted();
					if (await predicate()) {
						expected = "操作成功";
						return;
					}
					if (performance.now() >= end) throw new Mismatch(want, `等待 ${ms}ms 后条件仍未满足`);
					await Bun.sleep(40);
				}
			},
			cliArgs(args) {
				signal.throwIfAborted();
				if (real) checkRealArgs(args);
				const cli = path.join(root, "packages/coding-agent/src/cli.ts");
				return real
					? [process.execPath, "--preload", preload, cli, ...modelArgs, ...args]
					: [process.execPath, cli, ...args];
			},
			cli(args, options) {
				return t.run(t.cliArgs(args), options);
			},
			async run(argv, options: Options = {}) {
				signal.throwIfAborted();
				const command = exec(argv, {
					cwd: options.cwd ?? cwd,
					env: { ...env, ...options.env },
					input: options.stdin,
					signal,
					stderr: "full",
					allowNonZero: true,
					allowAbort: true,
				});
				pending.add(command);
				try {
					const { stdout, stderr, exitCode } = await command;
					t.capture("stdout", stdout);
					t.capture("stderr", stderr);
					signal.throwIfAborted();
					if (real && exitCode !== 0 && modelBlocked(`${stderr}\n${stdout}`))
						t.block("没有可用的 opencode-go/free 免费候选或凭据");
					return { code: exitCode ?? -1, stdout, stderr };
				} finally {
					pending.delete(command);
				}
			},
		};
		// Setup owns writes to the temp tree. Let them settle before teardown, even on cancellation.
		signal.throwIfAborted();
		if (real) modelArgs = await prepareModel(t, spec);
		signal.throwIfAborted();
		const aborted = Promise.withResolvers<never>();
		signal.addEventListener("abort", () => aborted.reject(signal.reason), { once: true });
		const run = async () => {
			await item.body(t);
			if (!checks) throw new Mismatch("至少一次可观察结果断言", "空测试：没有执行断言");
		};
		body = run();
		await Promise.race([body, aborted.promise]);
	} catch (error) {
		status =
			error instanceof Blocked || cancellation.aborted || (real && [...captures.values()].some(modelBlocked))
				? "BLOCKED"
				: "FAIL";
		if (error instanceof Mismatch) ({ expected, actual } = error);
		else actual = error instanceof Error ? error.message : String(error);
	} finally {
		clearTimeout(timeout);
		controller.abort();
		// Reserve time for subsequent disposers even when an external callback never settles.
		const deadline = performance.now() + 15_000;
		const dispose = async (label: string, fn: () => unknown, limit = 6000) => {
			const ms = Math.max(0, Math.min(limit, Math.ceil(deadline - performance.now())));
			const expired = Promise.withResolvers<never>();
			const timer = setTimeout(() => expired.reject(new Error(`${label}清理超时 ${ms}ms`)), ms);
			try {
				await Promise.race([fn(), expired.promise]);
			} catch (error) {
				cleanupError(error);
			} finally {
				clearTimeout(timer);
			}
		};
		// Let in-flight acquisitions register their disposers before removing their workspace.
		if (body) await dispose("用例退出", () => body?.catch(() => {}), 2000);
		if (pending.size) await dispose("子进程", () => Promise.allSettled(pending));
		for (let fn = deferred.pop(); fn; fn = deferred.pop()) {
			if (performance.now() >= deadline) drained = true;
			await dispose("资源", fn);
		}
		drained = true;
		if (project) await dispose("临时项目", () => project?.remove());
	}
	const clean = (value: unknown) => {
		let text = typeof value === "string" ? value : Bun.inspect(value, { depth: 5, colors: false });
		text = safe(text);
		for (const secret of secrets) {
			text = text.replaceAll(secret, "[REDACTED]");
			const escaped = JSON.stringify(secret).slice(1, -1);
			if (escaped !== secret) text = text.replaceAll(escaped, "[REDACTED]");
		}
		return text.slice(-8192);
	};
	return {
		name: clean(name),
		spec,
		file,
		step: clean(step),
		profile,
		model: real ? "opencode-go/free" : undefined,
		timeoutMs,
		elapsedMs: Math.round(performance.now() - start),
		status,
		expected: clean(expected),
		actual: clean(actual),
		cleanup: cleanup.map(clean),
		captures:
			status === "PASS" && !cleanup.length
				? {}
				: Object.fromEntries([...captures].map(([label, value]) => [clean(label), clean(value)])),
	};
}
