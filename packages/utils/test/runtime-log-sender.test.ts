import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const url = pathToFileURL(path.resolve(import.meta.dir, "../src/logger.ts")).href;

async function run(script: string, offline = false) {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-sender-"));
	try {
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`
			import * as logger from ${JSON.stringify(url)};
			const batches = [], notices = [];
			const send = records => batches.push(records.map(({line})=>JSON.parse(line)));
			logger.beginStartupLogging(m=>notices.push(m));
			${script}
			console.log(JSON.stringify({batches,notices,pid:process.pid}));`,
			],
			{
				env: {
					...process.env,
					OMP_CONFIG_ROOT: root,
					OMP_LOG_LEVEL: "",
					OMP_OFFLINE: offline ? "1" : "0",
					PI_TEST_RUNTIME: "0",
				},
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [code, out, err] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(code, err).toBe(0);
		expect(await fs.readdir(root)).not.toContain("logs");
		return JSON.parse(out);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
}

test("startup never sends even with a live connection; disconnect discards pending records", async () => {
	const { batches, notices, pid } = await run(`
		logger.setRuntimeLogSender(send);
		logger.debug('ignored'); logger.info('ignored'); logger.warn('ignored'); logger.error('startup');
		logger.startRuntimeLogging();
		logger.info('old'); logger.setRuntimeLogSender(undefined); logger.error('offline');
		logger.setRuntimeLogSender(send);
		logger.withContext({sessionId:'s'},()=>logger.info('one', {pid:0}));
		logger.warn('two'); logger.error('three');`);
	expect(notices).toEqual(["startup"]);
	expect(batches).toMatchObject([
		[{ message: "one", sessionId: "s", pid }, { message: "two" }],
		[{ message: "three" }],
	]);
});

test("intranet filter and redaction run before sending; large records remain valid JSON", async () => {
	const { batches } = await run(
		`
		logger.startRuntimeLogging(); logger.setRuntimeLogSender(send);
		logger.info('suppressed'); logger.debug('suppressed');
		logger.warn('safe', {headers:{Authorization:'unsafe'},requestBody:{value:'unsafe'}});
		logger.withContext({sessionId:'s'},()=>logger.error('汉'.repeat(100000)));`,
		true,
	);
	expect(batches).toMatchObject([[{ message: "safe" }], [{ level: "error", truncated: true, sessionId: "s" }]]);
	expect(JSON.stringify(batches)).not.toContain("unsafe");
	expect(Buffer.byteLength(JSON.stringify(batches[1]))).toBeLessThan(65536);
});

test("size flushes and timer flushes do not require a warning; a failed sender cannot stall the next batch", async () => {
	const { batches, notices } = await run(`
		logger.startRuntimeLogging(); logger.setRuntimeLogSender(()=>{throw Error('closed')});logger.warn('lost');
		let tick;
		globalThis.setTimeout = fn => { tick = fn; return {unref(){return this}} };
		logger.setRuntimeLogSender(send); logger.info('one',{padding:'x'.repeat(40000)});logger.info('two',{padding:'x'.repeat(40000)});
		logger.setStorageWarningHandler(m=>notices.push(m));logger.reportStorageFailure();logger.reportStorageFailure();
		tick();`);
	expect(batches).toMatchObject([[{ message: "one" }], [{ message: "two" }]]);
	expect(notices).toHaveLength(1);
});
