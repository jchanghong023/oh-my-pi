import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { getBaseConfigRoot } from "@oh-my-pi/pi-utils/dirs";
import { tryAcquireFileLock, type FileLockHandle } from "@oh-my-pi/pi-utils/file-lock";
import { caseTimeout, execute, safe, type Selected, type Status } from "./helpers/runtime";
import type { TestCase } from "./helpers/suite";

const root = path.dirname(import.meta.dir);
const evidence = path.join(root, ".tmp", "e2e", `${Date.now()}-${process.pid}`);
const cancel = new AbortController();
const profiles = ["debug1", "debug2"];
const quarantine = new Set<string>();
const counts = new Map<string, Record<Status, number> & { ms: number }>();
let failed = false;
let serial = 0;

function record(spec: string, status: Status, ms: number) {
	const row = counts.get(spec) ?? { PASS: 0, FAIL: 0, BLOCKED: 0, SKIP: 0, ms: 0 };
	row[status]++;
	row.ms += ms;
	counts.set(spec, row);
	if (status === "FAIL" || status === "BLOCKED") failed = true;
}

function problem(spec: string, reason: string) {
	record(spec, "FAIL", 0);
	console.error(`FAIL ${spec}: ${safe(reason)}`);
}

async function discover() {
	const { positionals, values } = parseArgs({
		args: process.argv.slice(2),
		allowPositionals: true,
		options: { test: { type: "string", short: "t" } },
	});
	if (positionals.length > 1 || positionals[0] === "" || values.test === "")
		throw new Error("用法: bun run e2e [规格路径[/文件]] [-t 用例名]");
	const selector = positionals[0]
		?.replaceAll("\\", "/")
		.replace(/^\.\//, "")
		.replace(/^e2e\//, "")
		.replace(/\.test\.ts$|\/$/, "");
	const pattern = values.test === undefined ? undefined : new RegExp(values.test, "i");
	const specs = Array.from(
		new Bun.Glob("**/spec.md").scanSync({ cwd: path.join(root, "openspec/specs"), onlyFiles: true }),
	)
		.map(f => f.replaceAll("\\", "/").slice(0, -8))
		.filter(Boolean)
		.sort();
	const scope =
		selector === undefined
			? specs
			: specs
					.filter(s => selector === s || selector.startsWith(`${s}/`))
					.sort((a, b) => b.length - a.length)
					.slice(0, 1);
	if (!scope.length) throw new Error(`无匹配规格: ${selector ?? "openspec/specs"}`);
	const cases: Selected[] = [];
	for (const spec of scope) {
		const folder = path.join(import.meta.dir, spec);
		const files: string[] = [];
		try {
			for (const file of await fs.readdir(folder, { recursive: true })) {
				const relative = `${spec}/${file.replaceAll("\\", "/")}`;
				if (
					!relative.endsWith(".test.ts") ||
					specs.some(s => s !== spec && s.startsWith(`${spec}/`) && relative.startsWith(`${s}/`))
				)
					continue;
				if (selector === undefined || selector === spec || `${selector}.test.ts` === relative) files.push(relative);
			}
		} catch (error) {
			problem(spec, `缺少验收目录或目录不可读 e2e/${spec}: ${error}`);
			continue;
		}
		const before = cases.length;
		let matches = 0;
		for (const file of files.sort()) {
			try {
				const tests: TestCase[] = require(path.join(import.meta.dir, file)).default;
				if (!Array.isArray(tests)) throw new Error("未导出用例列表");
				for (const item of tests) {
					if (!item.name?.trim() || typeof item.body !== "function") throw new Error("用例名或执行函数无效");
					if (pattern && !pattern.test(item.name)) continue;
					matches++;
					if (item.skip) {
						record(spec, "SKIP", 0);
						console.log(`SKIP ${spec} ${safe(item.name)} - 0ms: ${safe(item.skip)}`);
					} else cases.push({ ...item, spec, file });
				}
			} catch (error) {
				problem(spec, `${file}: ${error}`);
			}
		}
		if (before === cases.length && (matches || !pattern || selector !== undefined)) {
			problem(
				spec,
				`${selector ?? spec} ${values.test ?? ""}: ${matches ? "全部跳过" : "无匹配文件或无可执行用例"}`,
			);
		}
	}
	if (pattern && !cases.length) throw new Error(`无匹配可执行用例: ${selector ?? ""} -t ${values.test}`);
	return cases;
}

async function save(result: {
	status: Status;
	spec: string;
	name: string;
	profile: string;
	elapsedMs: number;
	step: string;
	expected: string;
	actual: string;
	cleanup: string[];
}) {
	const { spec, name, status, profile, elapsedMs, cleanup } = result;
	record(spec, status, elapsedMs);
	console.log(`${status} ${spec} ${name} ${profile} ${elapsedMs}ms`);
	if (cleanup.length) {
		failed = true;
		quarantine.add(profile);
		console.error(`CLEANUP ${profile} 已隔离: ${cleanup.join("; ")}`);
	}
	if (status === "PASS" && !cleanup.length) return;
	const dest = path.join(evidence, `${++serial}.json`);
	console.error(`${result.step}: 预期 ${result.expected.slice(0, 300)}; 实际 ${result.actual.slice(0, 500)}\n${dest}`);
	try {
		await Bun.write(dest, JSON.stringify(result, null, 2));
	} catch (error) {
		problem(spec, `诊断写入失败: ${error}`);
	}
}

async function blocked(item: Selected, reason: string) {
	await save({
		status: "BLOCKED",
		spec: item.spec,
		name: safe(item.name),
		profile: "-",
		elapsedMs: 0,
		step: "领取用例",
		expected: "可用的独占执行环境",
		actual: safe(reason),
		cleanup: [],
	});
}

// Each lock spans setup, execution and cleanup. An exclusive case holds both leases.
async function schedule(cases: Selected[]) {
	// Start long parallel cases early so shorter ones can fill the other lane.
	cases.sort((a, b) => Number(!!a.exclusive) - Number(!!b.exclusive) || caseTimeout(b) - caseTimeout(a));
	const active = new Map<string, Promise<void>>();
	const lockRoot = path.join(getBaseConfigRoot(), "profiles");
	let next = 0;
	while (next < cases.length) {
		if (cancel.signal.aborted) {
			for (const item of cases.slice(next)) await blocked(item, "已取消");
			break;
		}
		const item = cases[next];
		if (active.size && item.exclusive) {
			await Promise.race(active.values());
			continue;
		}
		if (active.size < profiles.length) {
			const leases: FileLockHandle[] = [];
			let owner: string | undefined;
			for (const profile of profiles) {
				if (active.has(profile) || quarantine.has(profile)) continue;
				const lease = tryAcquireFileLock(path.join(lockRoot, profile, "e2e"));
				if (!lease) continue;
				owner ??= profile;
				leases.push(lease);
				if (!item.exclusive) break;
			}
			if (owner && (!item.exclusive || leases.length === profiles.length)) {
				const profile = owner;
				next++;
				const job = execute(root, item, profile, cancel.signal)
					.then(save)
					.catch(error => problem(item.spec, `${item.name}: ${error}`))
					.finally(() => {
						for (const lock of leases) lock.release();
						active.delete(profile);
					});
				active.set(profile, job);
				if (item.exclusive) await job;
				continue;
			}
			for (const lock of leases) lock.release();
		}
		if (active.size) await Promise.race(active.values());
		else {
			await blocked(item, "Profile 正被其他运行占用或已被隔离");
			next++;
		}
	}
	await Promise.all(active.values());
}

function interrupt() {
	cancel.abort(new Error("已取消"));
}
process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);
if (process.connected)
	process.on("message", message => {
		if (message === "cancel") interrupt();
	});
try {
	if (process.platform !== "win32") throw new Error("Windows 本地验收需要 Windows 和 ConPTY");
	await schedule(await discover());
} catch (error) {
	failed = true;
	console.error(safe(String(error)));
} finally {
	if (process.connected) process.disconnect?.();
	for (const [spec, row] of counts)
		console.log(`${spec} pass=${row.PASS} fail=${row.FAIL} skip=${row.SKIP} blocked=${row.BLOCKED} ${row.ms}ms`);
	process.exitCode = failed || cancel.signal.aborted ? 1 : 0;
	// A timed-out callback can retain a live socket or timer after all leases have been released.
	if (quarantine.size) setTimeout(() => process.exit(1), 1000).unref();
}
