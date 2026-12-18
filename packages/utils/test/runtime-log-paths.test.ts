import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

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

async function privateRoot(base = os.tmpdir()) {
	const dir = await fs.mkdtemp(path.join(base, "omp-log-location-"));
	return { dir, [Symbol.asyncDispose]: () => fs.rm(dir, { recursive: true, force: true }) };
}

describe("runtime log destinations", () => {
	it("separates profiles and does not accept an arbitrary path or use shared memory for errors", async () => {
		await using root = await privateRoot();
		const actual = await probe(
			root.dir,
			`
			const source = d.runtimeLogSource();
			const errors = await d.runtimeLogPaths(source, 'error');
			const work = await d.runtimeLogPaths({profile:'work', offline:true}, 'error');
			const rejected = await d.runtimeLogPaths({profile:'../outside', offline:true}, 'error').then(()=>false,()=>true);
			console.log(JSON.stringify({errors,work,rejected}));`,
		);
		expect(actual).toEqual({
			errors: { directory: path.join(root.dir, "logs") },
			work: { directory: path.join(root.dir, "profiles", "work", "logs") },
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
				let warn;
				if(shared !== persistent) {
					await record("omp","warn","shared");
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
				console.log(JSON.stringify({messages,failures,warn,shared:shared!==persistent}));
			} finally {
				if(shared !== persistent && path.basename(path.dirname(shared))===source.profile) await fs.rm(path.dirname(shared),{recursive:true,force:true});
			}`,
		);
		expect(actual.messages).toEqual(["omp", "daemon"]);
		expect(actual.failures).toBe(0);
		if (actual.shared) expect(actual.warn).toBe("fallback");
	});

	it("keeps error logs on a separately mounted session volume", async () => {
		const other = process.platform === "win32" ? process.env.LOCALAPPDATA : "/mnt/f";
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
			`const {directory}=await d.runtimeLogPaths(d.runtimeLogSource(), 'error'); console.log(JSON.stringify({directory,read:await d.getRuntimeLogDirs()}))`,
		);
		expect(actual.directory).toBe(path.join(sessions, "logs"));
		expect(actual.read).toContain(actual.directory);
		expect(await fs.realpath(actual.directory)).toBe(await fs.realpath(path.join(volume.dir, "logs")));
	});
});
