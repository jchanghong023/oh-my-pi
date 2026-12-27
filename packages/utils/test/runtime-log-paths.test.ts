import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveCacheRoot } from "@oh-my-pi/pi-natives/offline-root";

const moduleUrl = pathToFileURL(path.resolve(import.meta.dir, "../src/dirs.ts")).href;
const writerUrl = pathToFileURL(path.resolve(import.meta.dir, "../src/logger/runtime-files.ts")).href;

// Isolate real path resolution from the test runner's temporary-log redirection.
async function probe(root: string, source: string, offline = true) {
	const child = Bun.spawn(
		[process.execPath, "-e", `import * as d from ${JSON.stringify(moduleUrl)};\n${source}`, "--", "--offline"],
		{
			env: {
				...process.env,
				PI_TEST_RUNTIME: "0",
				OMP_CONFIG_ROOT: root,
				OMP_OFFLINE: offline ? "1" : "0",
				OMP_PROFILE: "",
				PI_PROFILE: "",
				PI_CODING_AGENT_DIR: path.join(root, "agent"),
			},
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [exit, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	expect(exit, stderr).toBe(0);
	return JSON.parse(stdout);
}

async function persistentTempBase(): Promise<string> {
	for (const base of [os.tmpdir(), os.homedir(), process.cwd()]) {
		try {
			const stats = await fs.statfs(base);
			if (process.platform !== "linux" || stats.type !== 0x01021994) return base;
		} catch {
			// Try the next candidate when the directory is unavailable.
		}
	}
	return os.tmpdir();
}

async function privateRoot(base?: string) {
	const dir = await fs.mkdtemp(path.join(base ?? (await persistentTempBase()), "omp-log-location-"));
	return { dir, [Symbol.asyncDispose]: () => fs.rm(dir, { recursive: true, force: true }) };
}

describe("runtime log destinations", () => {
	it("separates profiles and does not accept an arbitrary path or use shared memory for errors", async () => {
		await using root = await privateRoot();
		const actual = await probe(
			root.dir,
			`
			const source = d.runtimeLogSource();
			const { directory: errors } = await d.runtimeLogPaths(source, 'error');
			const { directory: work } = await d.runtimeLogPaths({profile:'work', offline:true}, 'error');
			const rejected = await d.runtimeLogPaths({profile:'../outside', offline:true}, 'error').then(()=>false,()=>true);
			console.log(JSON.stringify({errors,work,rejected}));`,
		);
		expect(actual).toEqual({
			errors: path.join(root.dir, "logs"),
			work: path.join(root.dir, "profiles", "work", "logs"),
			rejected: true,
		});
	});

	it("does not enable intranet routing for the model-only --offline switch", async () => {
		await using root = await privateRoot();
		const actual = await probe(
			root.dir,
			`console.log(JSON.stringify(await d.runtimeLogPaths(d.runtimeLogSource(), 'warn')))`,
			false,
		);
		expect(actual).toEqual({ directory: path.join(root.dir, "logs") });
	});

	it("refuses an unavailable session disk instead of falling back to a different destination", async () => {
		await using root = await privateRoot();
		await Bun.write(path.join(root.dir, "agent", "sessions"), "not a directory");
		const failure = await probe(
			root.dir,
			`console.log(JSON.stringify(await d.runtimeLogPaths(d.runtimeLogSource(), 'error').then(()=>null,e=>e.code)))`,
		);
		expect(["EEXIST", "ENOTDIR", "EPERM"]).toContain(failure);
	});

	it("keeps errors on the usable session volume when the configuration logs path is a file", async () => {
		await using root = await privateRoot();
		await Bun.write(path.join(root.dir, "logs"), "not a directory");
		const actual = await probe(
			root.dir,
			`
			import * as path from "node:path";
			import { RuntimeLogFiles } from ${JSON.stringify(writerUrl)};
			const files = new RuntimeLogFiles();
			const line = JSON.stringify({ level:'error', message:'survived' });
			for (const service of ["omp","daemon"]) files.write(d.runtimeLogSource(),service,[{level:'error',line}],()=>{});
			await files.drain();
			console.log(JSON.stringify({
				broken: await Bun.file(path.join(d.getConfigRootDir(),'logs')).text(),
				messages: await Promise.all(["omp","daemon"].map(async service =>
					JSON.parse(await Bun.file(path.join(d.getSessionsDir(),'logs','error_'+service+'.log')).text()).message))
			}));`,
		);
		expect(actual).toEqual({ broken: "not a directory", messages: ["survived", "survived"] });
	});

	it("preserves errors on the same session volume when the configuration log opens unsuccessfully", async () => {
		await using root = await privateRoot();
		const blockedLog = path.join(root.dir, "logs", "error_omp.log");
		await fs.mkdir(blockedLog, { recursive: true });
		const actual = await probe(
			root.dir,
			`
			import * as path from "node:path";
			import { RuntimeLogFiles } from ${JSON.stringify(writerUrl)};
			const files = new RuntimeLogFiles();
			const line = JSON.stringify({ level:'error', message:'preserved' });
			let failures = 0;
			files.write(d.runtimeLogSource(),"omp",[{level:'error',line}],()=>failures++);
			await files.drain();
			const persisted = await Bun.file(path.join(d.getSessionsDir(),'logs','error_omp.log')).text();
			console.log(JSON.stringify({ message: JSON.parse(persisted).message, failures }));`,
		);
		expect(actual).toEqual({ message: "preserved", failures: 0 });
		expect((await fs.stat(blockedLog)).isDirectory()).toBe(true);
	});

	it.skipIf(process.platform !== "linux")("keeps simultaneous configuration roots' shared logs separate", async () => {
		await using first = await privateRoot();
		await using second = await privateRoot();
		const profile = `test-${crypto.randomUUID()}`;
		const profileRoot = resolveCacheRoot(profile, true);
		if (!profileRoot) return;
		try {
			const results = await Promise.all(
				[first.dir, second.dir].map((root, index) =>
					probe(
						root,
						`
						import { RuntimeLogFiles } from ${JSON.stringify(writerUrl)};
						d.setProfile(${JSON.stringify(profile)});
						const writer = new RuntimeLogFiles();
						const line = JSON.stringify({ level: "warn", message: "${index}" });
						writer.write(d.runtimeLogSource(), "omp", [{ level: "warn", line }], () => {});
						await writer.drain();
						console.log(JSON.stringify(d.getLogsDir()));`,
					),
				),
			);
			expect(results[0]).not.toBe(results[1]);
			for (const [index, directory] of results.entries()) {
				expect(directory).toStartWith(path.join(profileRoot, "logs") + path.sep);
				const contents = await Bun.file(path.join(directory, "warn_omp.log")).text();
				expect(
					contents
						.trim()
						.split("\n")
						.map(line => JSON.parse(line).message),
				).toEqual([String(index)]);
			}
		} finally {
			await fs.rm(profileRoot, { recursive: true, force: true });
		}
	});

	it("persists both services' errors after shared logs disappear and falls back on a failed warn write", async () => {
		await using root = await privateRoot();
		const profile = `test-${crypto.randomUUID()}`;
		const actual = await probe(
			root.dir,
			`
			import { RuntimeLogFiles } from ${JSON.stringify(writerUrl)};
			import * as fs from "node:fs/promises";
			import * as path from "node:path";
			d.setProfile(${JSON.stringify(profile)});
			const source = d.runtimeLogSource();
			const sessions = d.getSessionsDir();
			const shared = d.getLogsDir();
			const persistent = path.join(d.getConfigRootDir(), "logs");
			const files = new RuntimeLogFiles();
			let failures = 0;
			async function record(service,level,message) {
				files.write(source,service,[{level,line:JSON.stringify({timestamp:new Date().toISOString(),pid:process.pid,level,message})}],()=>failures++);
				await files.drain();
			}
			try {
				await Bun.write(path.join(sessions,"chat.jsonl"), "{}\\n");
				for(const service of ["omp","daemon"]) await record(service,"error",service);
				let warn, readOnlyOldLog;
				if(shared !== persistent) {
					await record("omp","warn","shared");
					await fs.chmod(shared, 0o500);
					try {
						readOnlyOldLog = d.getLogsDir() === persistent && (await d.getRuntimeLogDirs()).includes(shared)
							? JSON.parse(await Bun.file(path.join(shared, "warn_omp.log")).text()).message
							: null;
					} finally {
						await fs.chmod(shared, 0o700);
					}
					await fs.rm(shared,{recursive:true});
					await Bun.write(shared,"not a directory");
					await record("omp","warn","fallback");
					warn = JSON.parse(await Bun.file(path.join(persistent,"warn_omp.log")).text()).message;
				}
				const messages = [];
				const dev = (await fs.stat(path.join(sessions,"chat.jsonl"))).dev;
				for(const service of ["omp","daemon"]) {
					const file = path.join(persistent,"error_"+service+".log");
					if((await fs.stat(file)).dev !== dev) throw Error("wrong device");
					messages.push(JSON.parse(await Bun.file(file).text()).message);
				}
				console.log(JSON.stringify({messages,failures,warn,readOnlyOldLog,shared:shared!==persistent}));
			} finally {
				const profileRoot = path.dirname(path.dirname(shared));
				if(shared !== persistent && path.basename(profileRoot)===source.profile) await fs.rm(profileRoot,{recursive:true,force:true});
			}`,
		);
		expect(actual.messages).toEqual(["omp", "daemon"]);
		expect(actual.failures).toBe(0);
		if (actual.shared) {
			expect(actual.warn).toBe("fallback");
			expect(actual.readOnlyOldLog).toBe("shared");
		}
	});

	it("reports a late custom-session error after a move without recreating the old project", async () => {
		await using root = await privateRoot();
		const actual = await probe(
			root.dir,
			`
			import fs from "node:fs/promises";
			import * as path from "node:path";
			import { RuntimeLogFiles } from ${JSON.stringify(writerUrl)};
			const config = await fs.realpath(d.getConfigRootDir());
			const custom = path.join(config, "before");
			const moved = path.join(config, "after");
			const oldFile = path.join(custom, "chat.jsonl");
			const writer = new RuntimeLogFiles();
			await Bun.write(path.join(config, "logs"), "force session-volume routing");
			const realpath = fs.realpath;
			async function record(file, message) {
				const key = d.hashPath(file);
				const digest = Bun.CryptoHasher.hash("sha256", file, "hex");
				await Bun.write(path.join(d.getCustomSessionFilesDir(), key), file);
				let failures = 0;
				writer.write(d.runtimeLogSource(), "omp", [{level:"error", line:JSON.stringify({level:"error", message})}],
					() => failures++, {key, digest});
				await writer.drain();
				return failures;
			}
			await Bun.write(oldFile, "session");
			const oldLogs = d.getRegisteredSessionLogsDir(custom, d.getConfigRootDir());
			fs.realpath = async (file, ...args) => {
				const resolved = await realpath(file, ...args);
				if (file === oldLogs) await fs.rename(custom, moved);
				return resolved;
			};
			const failures = await record(oldFile, "late");
			fs.realpath = realpath;
			const existing = await fs.lstat(custom).then(() => true, error => {
				if (error.code !== "ENOENT") throw error;
				return false;
			});
			const movedFile = path.join(moved, "chat.jsonl");
			const nextFailures = await record(movedFile, "new");
			const newLog = path.join(d.getRegisteredSessionLogsDir(moved, d.getConfigRootDir()), "error_omp.log");
			console.log(JSON.stringify({
				failures, existing, nextFailures, session: await Bun.file(movedFile).text(),
				messages: (await Bun.file(newLog).text()).trim().split("\\n").map(line => JSON.parse(line).message),
			}));`,
		);
		expect(actual).toEqual({ failures: 1, existing: false, nextFailures: 0, session: "session", messages: ["new"] });
	});

	it("keeps error logs on a separately mounted session volume", async () => {
		const other = process.platform === "win32" ? process.cwd() : "/mnt/f";
		if (!other || !(await fs.stat(other).catch(() => undefined))?.isDirectory()) return;
		await using root = await privateRoot();
		if (
			(await fs.stat(other)).dev === (await fs.stat(root.dir)).dev &&
			path.parse(other).root === path.parse(root.dir).root
		)
			return;
		await using volume = await privateRoot(other);
		const sessions = path.join(root.dir, "agent", "sessions");
		await fs.mkdir(path.dirname(sessions));
		await fs.symlink(volume.dir, sessions, "junction");
		const actual = await probe(
			root.dir,
			`
			import * as path from "node:path";
			import { RuntimeLogFiles } from ${JSON.stringify(writerUrl)};
			const custom = ${JSON.stringify(path.join(volume.dir, "selected"))};
			const file = path.join(custom, "unmaterialized.jsonl");
			const key = d.hashPath(file);
			const digest = Bun.CryptoHasher.hash("sha256", file, "hex");
			const source = d.runtimeLogSource();
			await Bun.write(path.join(d.getCustomSessionFilesDir(), key), file);
			await Bun.write(path.join(custom, "keep"), "session volume exists");
			const writer = new RuntimeLogFiles();
			for (const [service, ref] of [["daemon", undefined], ["omp", {key, digest}]]) {
				const line = JSON.stringify({ level:"error", message:service });
				writer.write(source, service, [{level:"error",line}], () => {}, ref);
			}
			await writer.drain();
			const defaultDir = path.join(d.getSessionsDir(), "logs");
			const customDir = d.getRegisteredSessionLogsDir(custom, d.getConfigRootDir());
			console.log(JSON.stringify({
				read: await d.getRuntimeLogDirs(),
				defaultDir,
				customDir,
				daemon: JSON.parse(await Bun.file(path.join(defaultDir,"error_daemon.log")).text()).message,
				omp: JSON.parse(await Bun.file(path.join(customDir,"error_omp.log")).text()).message,
				materialized: await Bun.file(file).exists(),
			}));`,
		);
		expect(actual.defaultDir).toBe(path.join(sessions, "logs"));
		expect(actual.read).toContain(actual.defaultDir);
		expect(await fs.realpath(actual.defaultDir)).toBe(await fs.realpath(path.join(volume.dir, "logs")));
		expect((await fs.stat(actual.customDir)).dev).toBe((await fs.stat(volume.dir)).dev);
		expect(actual).toMatchObject({ daemon: "daemon", omp: "omp", materialized: false });
		expect(await fs.lstat(path.join(root.dir, "logs")).catch(() => undefined)).toBeUndefined();
	});
});
