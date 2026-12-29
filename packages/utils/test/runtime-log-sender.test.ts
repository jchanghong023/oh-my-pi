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

test("startup diagnostics stay local even when a sender is already installed", async () => {
	const { batches, notices, pid } = await run(`
		logger.setRuntimeLogSender(send);
		logger.debug('ignored'); logger.info('ignored'); logger.warn('ignored'); logger.error('startup');
		logger.startRuntimeLogging();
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
		logger.warn('safe', {headers:{Authorization:'unsafe'},requestBody:{value:'unsafe'},status:503});
		logger.withContext({sessionId:'s'},()=>logger.error('prefix:' + '😀'.repeat(50000)));`,
		true,
	);
	expect(batches).toMatchObject([
		[{ message: "safe", status: 503 }],
		[{ level: "error", truncated: true, sessionId: "s" }],
	]);
	expect(JSON.stringify(batches)).not.toContain("unsafe");
	const message: string = batches[1][0].message;
	expect(message).toStartWith("prefix:😀");
	expect(message.isWellFormed()).toBe(true);
	expect(Buffer.byteLength(JSON.stringify(batches[1]))).toBeLessThan(65536);
});

test("truncation keeps unresolved session records distinct from shared diagnostics", async () => {
	const { batches } = await run(`
		logger.startRuntimeLogging(); logger.setRuntimeLogSender(send);
		const padding = 'x'.repeat(70000);
		logger.error('ACP only', {padding, acpSessionId:'private-protocol-id'});
		logger.error('invalid', {padding, sessionId:42});
		logger.error('long', {padding, sessionId:'private-session-id'.repeat(100)});
		logger.error('shared', {padding});`);
	expect(batches).toMatchObject([
		[{ message: "ACP only", sessionId: null, truncated: true }],
		[{ message: "invalid", sessionId: null, truncated: true }],
		[{ message: "long", sessionId: null, truncated: true }],
		[{ message: "shared", truncated: true }],
	]);
	expect(batches[3][0]).not.toHaveProperty("sessionId");
	expect(JSON.stringify(batches)).not.toContain("private-");
});

test("size flushes and timer flushes do not require a warning; a failed sender cannot stall the next batch", async () => {
	const { batches } = await run(`
		logger.startRuntimeLogging(); logger.setRuntimeLogSender(()=>{throw Error('closed')});logger.warn('lost');
		let tick;
		globalThis.setTimeout = fn => { tick = fn; return {unref(){return this}} };
		logger.setRuntimeLogSender(send); logger.info('one',{padding:'x'.repeat(40000)});logger.info('two',{padding:'x'.repeat(40000)});
		tick();`);
	expect(batches).toMatchObject([[{ message: "one" }], [{ message: "two" }]]);
});
