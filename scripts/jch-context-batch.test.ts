import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type BatchInput, launchContextBatch } from "./jch-context-batch";
import type { ContextPairResult, launchContextPair } from "./jch-context-run";

const directories = new Set<string>();
const previousInstall = Bun.env.PI_INSTALL_DIR;
afterEach(async () => {
	if (previousInstall === undefined) delete Bun.env.PI_INSTALL_DIR;
	else Bun.env.PI_INSTALL_DIR = previousInstall;
	for (const directory of directories) await fs.rm(directory, { recursive: true, force: true });
	directories.clear();
});

function plan(): BatchInput {
	return {
		mode: "batch",
		files: { "common.txt": "baseline", "shared.txt": "shared" },
		tasks: [
			{ name: "first", task: "first task", files: { "common.txt": "override" }, score: { tool: "edit" } },
			{ name: "second", task: "second task" },
		],
		comparisons: [{ name: "ordinary vs PI", mode: "mode" }],
		repeat: 2,
		concurrency: 2,
	};
}

function pair(location: string, status: ContextPairResult["status"] = "ready"): ContextPairResult {
	const side = (label: "baseline" | "candidate") => ({
		label,
		promptChars: 0,
		instructionCount: null,
		instructionAtStart: null,
		instructionInFile: null,
		tools: [],
		projectRules: [],
		skillsLoaded: false,
		failures: [],
	});
	return {
		mode: "mode",
		model: "opencode-go/free",
		directory: location,
		status,
		requiresUserDecision: status !== "ready",
		preflight: {
			ok: status !== "preflight-failed",
			failures: status === "preflight-failed" ? ["missing target instruction"] : [],
			baseline: side("baseline"),
			candidate: side("candidate"),
			parserSelfTest: { ok: true, failures: [] },
		},
		baseline: null,
		candidate: null,
		phases: [],
		notes: [],
	};
}

function destination(options?: { outputDirectory?: string; parallel?: boolean }): string {
	expect(options?.parallel).toBe(true);
	if (!options?.outputDirectory) throw new Error("missing isolated pair directory");
	return options.outputDirectory;
}

function trackedDirectory(directory: string | null): string {
	if (directory === null) throw new Error("missing batch directory");
	directories.add(directory);
	return directory;
}

async function isolatedInstall(): Promise<string> {
	const directory = trackedDirectory(await fs.mkdtemp(path.join(os.tmpdir(), "omp-context-install-")));
	Bun.env.PI_INSTALL_DIR = directory;
	return path.join(directory, "omp.exe");
}

test("bounds concurrent isolated pairs, stops on failure, and drains in-flight results", async () => {
	let active = 0;
	let peak = 0;
	const calls: string[] = [];
	const bothStarted = Promise.withResolvers<void>();
	const failureReturned = Promise.withResolvers<void>();
	const launch: typeof launchContextPair = async (input, _context, options) => {
		const dir = destination(options);
		trackedDirectory(path.dirname(path.dirname(dir)));
		const id = path.basename(path.dirname(dir));
		calls.push(id);
		peak = Math.max(peak, ++active);
		if (calls.length === 2) bothStarted.resolve();
		await bothStarted.promise;
		expect(input.task).toBe("first task");
		expect(input.files).toEqual({ "common.txt": "override", "shared.txt": "shared" });
		expect(input.score).toEqual({ tool: "edit" });
		if (id === "t1-c1-r1") await failureReturned.promise;
		await fs.writeFile(path.join(dir, "artifact.txt"), id);
		active--;
		if (id === "t1-c1-r2") {
			queueMicrotask(failureReturned.resolve);
			return pair(dir, "preflight-failed");
		}
		return pair(dir);
	};
	const result = await launchContextBatch(plan(), launch);
	const directory = trackedDirectory(result.directory);
	expect(result.status).toBe("blocked");
	expect(result.blockers.join(" ")).toContain("missing target instruction");
	expect(calls.sort()).toEqual(["t1-c1-r1", "t1-c1-r2"]);
	expect(peak).toBe(2);
	expect(result.manifest?.planSessionBudget).toBe(8);
	expect(result.manifest?.completed).toEqual(["t1-c1-r1"]);
	expect(result.manifest?.unfinished).toEqual(["t1-c1-r2", "t2-c1-r1", "t2-c1-r2"]);
	expect(result.summary?.[0]?.resultPairIds).toEqual(["t1-c1-r1", "t1-c1-r2"]);
	expect(await fs.readFile(path.join(directory, "t1-c1-r2", "attempt-000001", "artifact.txt"), "utf8")).toBe(
		"t1-c1-r2",
	);
	expect(await Bun.file(path.join(directory, "manifest.json")).json()).toEqual(result.manifest);
	expect(await Bun.file(path.join(directory, "summary.json")).json()).toEqual(result.summary);
	const resumed = await launchContextBatch(
		{ ...plan(), resume: { directory, approved: true } },
		async (_, _t, options) => pair(destination(options)),
	);
	expect(resumed.manifest?.completed).toHaveLength(4);
	expect(resumed.manifest?.sessionBudget).toBe(6);
	expect(resumed.manifest?.pairs[1]?.attempts).toHaveLength(2);
}, 30_000);

test("a side failure stops dispatch before the other side of that pair returns", async () => {
	const bothStarted = Promise.withResolvers<void>();
	const sideFailed = Promise.withResolvers<void>();
	const siblingSaved = Promise.withResolvers<void>();
	const running: string[] = [];
	const batch = launchContextBatch(plan(), async (_input, _context, options) => {
		const dir = destination(options);
		trackedDirectory(path.dirname(path.dirname(dir)));
		const id = path.basename(path.dirname(dir));
		running.push(id);
		if (running.length === 2) bothStarted.resolve();
		await bothStarted.promise;
		if (id === "t1-c1-r1") {
			options?.onSideFailure?.();
			sideFailed.resolve();
			expect(typeof options?.onSideFailure).toBe("function");
			await siblingSaved.promise;
			return pair(dir, "partial");
		}
		if (id === "t1-c1-r2") {
			// Hold the failing pair until this independent pair is saved.
			const saved = async () => {
				for await (const event of fs.watch(dir, { signal: AbortSignal.timeout(10_000) })) {
					if (event.filename === "result.json" && (await Bun.file(path.join(dir, "result.json")).exists())) return;
				}
			};
			void saved().then(siblingSaved.resolve, siblingSaved.reject);
			await sideFailed.promise;
			return pair(dir);
		}
		throw new Error(`unexpected new pair: ${id}`);
	});
	const result = await batch;
	expect(result.status).toBe("blocked");
	expect(result.blockers).toEqual(["t1-c1-r1：partial"]);
	expect(running.sort()).toEqual(["t1-c1-r1", "t1-c1-r2"]);
	expect(result.manifest?.completed).toEqual(["t1-c1-r2"]);
}, 30_000);

test("resume uses the same plan, skips completed pairs and appends only specifically approved retries", async () => {
	const input: BatchInput = {
		...plan(),
		repeat: 1,
		concurrency: 1,
		comparisons: [
			{ name: "A", mode: "mode" },
			{ name: "B", mode: "mode" },
		],
	};
	const initial = await launchContextBatch(input, async (_input, _context, options) => {
		const dir = destination(options);
		trackedDirectory(path.dirname(path.dirname(dir)));
		if (path.basename(path.dirname(dir)) === "t1-c2-r1") throw new Error("collector disconnected");
		return pair(dir);
	});
	const directory = trackedDirectory(initial.directory);
	const attempts = (id: string) => path.join(directory, id, "attempt-000001");
	// A directory with no result represents a crash between starting a pair and writing its result.
	await fs.mkdir(attempts("t2-c1-r1"), { recursive: true });
	await fs.writeFile(path.join(attempts("t2-c1-r1"), "partial.log"), "unfinished evidence");
	const originalFailure = await fs.readFile(path.join(attempts("t1-c2-r1"), "result.json"), "utf8");
	const launched: string[] = [];
	const success: typeof launchContextPair = async (_input, _context, options) => {
		const dir = destination(options);
		launched.push(path.relative(directory, dir));
		return pair(dir);
	};
	const unapproved = await launchContextBatch(
		JSON.parse(JSON.stringify({ ...input, resume: { directory, approved: false } })),
		success,
	);
	expect(unapproved.status).toBe("blocked");
	expect(unapproved.blockers.join(" ")).toContain("明确批准");
	const changed = await launchContextBatch({ ...input, repeat: 2, resume: { directory, approved: true } }, success);
	expect(changed.status).toBe("blocked");
	expect(changed.blockers.join(" ")).toContain("不一致");
	expect(launched).toEqual([]);
	const pendingOnly = await launchContextBatch({ ...input, resume: { directory, approved: true } }, success);
	expect(pendingOnly.status).toBe("blocked");
	expect(pendingOnly.manifest?.unfinished).toEqual(["t1-c2-r1", "t2-c1-r1"]);
	expect(launched).toEqual([path.join("t2-c2-r1", "attempt-000001")]);
	const resumed = await launchContextBatch(
		{ ...input, resume: { directory, approved: true, retry: ["t1-c2-r1", "t2-c1-r1"] } },
		success,
	);
	expect(resumed.status).toBe("ready");
	expect(resumed.manifest?.unfinished).toEqual([]);
	expect(resumed.summary?.map(group => [group.comparison, group.resultPairIds])).toEqual([
		["A", ["t1-c1-r1", "t2-c1-r1"]],
		["B", ["t1-c2-r1", "t2-c2-r1"]],
	]);
	expect(launched).toEqual([
		path.join("t2-c2-r1", "attempt-000001"),
		path.join("t1-c2-r1", "attempt-000002"),
		path.join("t2-c1-r1", "attempt-000002"),
	]);
	expect(await fs.readFile(path.join(attempts("t1-c2-r1"), "result.json"), "utf8")).toBe(originalFailure);
	expect(await fs.readFile(path.join(attempts("t2-c1-r1"), "partial.log"), "utf8")).toBe("unfinished evidence");
}, 30_000);

test("resume restores an already collected pair before consuming authorized retries", async () => {
	const input: BatchInput = { ...plan(), tasks: plan().tasks.slice(0, 1), repeat: 1 };
	const initial = await launchContextBatch(input, async (_input, _context, options) => {
		const dir = destination(options);
		trackedDirectory(path.dirname(path.dirname(dir)));
		await fs.writeFile(path.join(dir, "artifact.txt"), "already collected");
		return pair(dir);
	});
	const directory = trackedDirectory(initial.directory);
	const attempt = path.join(directory, "t1-c1-r1", "attempt-000001");
	const resultPath = path.join(attempt, "result.json");
	await fs.rm(resultPath);
	const resumed = await launchContextBatch(
		{ ...input, resume: { directory, approved: true, retry: ["t1-c1-r1"] } },
		async () => {
			throw new Error("unexpected new session");
		},
		undefined,
		async (original, dir) => {
			expect(original.task).toBe(input.tasks[0]?.task);
			expect(dir).toBe(attempt);
			expect(await fs.readFile(path.join(dir, "artifact.txt"), "utf8")).toBe("already collected");
			return pair(dir);
		},
	);
	expect(resumed.status).toBe("ready");
	expect(resumed.manifest?.completed).toEqual(["t1-c1-r1"]);
	expect(resumed.manifest?.sessionBudget).toBe(0);
	expect(resumed.manifest?.pairs[0]?.attempts).toHaveLength(1);
	expect(await Bun.file(resultPath).json()).toMatchObject({ attempt: 1, result: { status: "ready" } });
}, 30_000);

test("installation drift during a pair preserves evidence but excludes its result and stops dispatch", async () => {
	const executable = await isolatedInstall();
	await fs.writeFile(executable, "version 1");
	const input: BatchInput = { ...plan(), comparisons: [{ name: "installed", mode: "version" }], concurrency: 1 };
	const started: string[] = [];
	const result = await launchContextBatch(input, async (_input, _context, options) => {
		const dir = destination(options);
		trackedDirectory(path.dirname(path.dirname(dir)));
		started.push(path.basename(path.dirname(dir)));
		await fs.writeFile(executable, "version 2");
		return { ...pair(dir), mode: "version" };
	});
	const directory = trackedDirectory(result.directory);
	expect(result.status).toBe("blocked");
	expect(result.blockers.join(" ")).toContain("结束后发现批次源码或安装版来源漂移");
	expect(started).toEqual(["t1-c1-r1"]);
	expect(result.manifest?.completed).toEqual([]);
	expect(result.summary?.[0]?.resultPairIds).toEqual([]);
	expect(await Bun.file(path.join(directory, "t1-c1-r1", "attempt-000001", "result.json")).json()).toMatchObject({
		result: { status: "ready" },
		sourceError: expect.stringContaining("来源漂移"),
	});
}, 30_000);

test("resume can fill a missing installation once without discarding earlier mode comparisons", async () => {
	const executable = await isolatedInstall();
	const input: BatchInput = {
		...plan(),
		tasks: plan().tasks.slice(0, 1),
		comparisons: [
			{ name: "mode", mode: "mode" },
			{ name: "installed", mode: "version" },
		],
		repeat: 1,
		concurrency: 1,
	};
	const launched: string[] = [];
	const launch: typeof launchContextPair = async (original, _context, options) => {
		const dir = destination(options);
		trackedDirectory(path.dirname(path.dirname(dir)));
		launched.push(path.basename(path.dirname(dir)));
		return { ...pair(dir), mode: original.mode ?? "version" };
	};
	const initial = await launchContextBatch(input, launch);
	const directory = trackedDirectory(initial.directory);
	expect(initial.status).toBe("blocked");
	expect(initial.blockers.join(" ")).toContain("未找到安装版");
	expect(launched).toEqual(["t1-c1-r1"]);
	const missing = path.join(directory, "t1-c2-r1", "attempt-000001", "result.json");
	const original = await fs.readFile(missing, "utf8");
	const resume: BatchInput["resume"] = { directory, approved: true, retry: ["t1-c2-r1"] };
	await fs.writeFile(executable, "version 1");
	await fs.rm(missing);
	const ambiguous = await launchContextBatch({ ...input, resume }, launch);
	expect(ambiguous.status).toBe("blocked");
	expect(ambiguous.blockers.join(" ")).toContain("无法确认安装版从未用于会话");
	expect(launched).toEqual(["t1-c1-r1"]);
	await fs.writeFile(missing, original);
	const continued = await launchContextBatch({ ...input, resume: { directory, approved: true } }, launch);
	expect(continued.status).toBe("ready");
	expect(continued.manifest?.completed).toEqual(["t1-c1-r1", "t1-c2-r1"]);
	expect(launched).toEqual(["t1-c1-r1", "t1-c2-r1"]);
	expect(await fs.readFile(missing, "utf8")).toBe(original);
	await fs.writeFile(executable, "version 2");
	const replaced = await launchContextBatch({ ...input, resume: { directory, approved: true } }, launch);
	expect(replaced.status).toBe("blocked");
	expect(replaced.blockers.join(" ")).toContain("与原运行不一致");
	expect(launched).toEqual(["t1-c1-r1", "t1-c2-r1"]);
}, 30_000);

test("a live resume prevents a second launcher from starting the same pair", async () => {
	const input: BatchInput = { ...plan(), tasks: plan().tasks.slice(0, 1), repeat: 1 };
	const failed = await launchContextBatch(input, async (_input, _context, options) => {
		const dir = destination(options);
		trackedDirectory(path.dirname(path.dirname(dir)));
		return pair(dir, "failed");
	});
	const directory = trackedDirectory(failed.directory);
	const request: BatchInput = { ...input, resume: { directory, approved: true, retry: ["t1-c1-r1"] } };
	const entered = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const active = launchContextBatch(request, async (_input, _context, options) => {
		entered.resolve();
		await finish.promise;
		return pair(destination(options));
	});
	try {
		await Promise.race([
			entered.promise,
			active.then(result => {
				throw new Error(result.blockers.join(" "));
			}),
		]);
		const duplicate = await launchContextBatch(request, async () => {
			throw new Error("duplicate session");
		});
		expect(duplicate.status).toBe("blocked");
		expect(duplicate.blockers.join(" ")).toContain("不会重复启动配对");
	} finally {
		finish.resolve();
		await active;
	}
	expect((await active).status).toBe("ready");
}, 30_000);

test("an interrupt preserves the running result and leaves later pairs unstarted", async () => {
	const input: BatchInput = { ...plan(), concurrency: 1 };
	const started: string[] = [];
	const result = await launchContextBatch(input, async (_input, _context, options) => {
		const dir = destination(options);
		trackedDirectory(path.dirname(path.dirname(dir)));
		started.push(path.basename(path.dirname(dir)));
		process.emit("SIGINT");
		return pair(dir);
	});
	expect(result.status).toBe("blocked");
	expect(result.blockers.join(" ")).toContain("批次中断");
	expect(started).toEqual(["t1-c1-r1"]);
	expect(result.manifest?.completed).toEqual(started);
	expect(result.manifest?.unfinished).toEqual(["t1-c1-r2", "t2-c1-r1", "t2-c1-r2"]);
}, 30_000);
