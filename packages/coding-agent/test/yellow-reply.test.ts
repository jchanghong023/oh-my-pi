import { afterEach, expect, it, vi } from "bun:test";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { findReplyCli, sendReply } from "../src/welink/yellow-reply";

afterEach(() => vi.restoreAllMocks());

it("bypasses npm batch launchers and preserves multiline WeLink replies as one literal argument", async () => {
	await using tmp = await TempDir.create();
	const npm = tmp.path();
	const bin = path.join(npm, "node_modules", "@welink", "welink-cli");
	const searchPath = [npm, bin].join(path.delimiter);
	for (const name of ["welink-cli", "welink-cli.cmd"]) {
		const launcher = path.join(npm, name);
		await Bun.write(launcher, "echo launcher");
		await fs.chmod(launcher, 0o755);
	}
	const exe = path.join(bin, "welink-cli.exe");
	await Bun.write(exe, "native");
	await fs.chmod(exe, 0o755);
	expect(findReplyCli(searchPath)).toEqual([exe]);
	const wrapper = path.join(bin, "scripts", "welink-cli-wrapper.js");
	await Bun.write(
		wrapper,
		`
		const args = process.argv.slice(2);
		if (JSON.stringify(args) !== JSON.stringify(["im", "send-to-group", "--group-id", "123", "--text", "【OMP】\\nhi & 100%"])) process.exit(1);
		// Sanitized send-to-group receipt, with empty stderr and exit code zero.
		console.log('{"unknown_1":{"unknown_1":[123],"unknown_2":123},"resultCode":"0","unknown_2":"REDACTED","unknown_3":null}');
	`,
	);
	const node = path.join(npm, "node.exe");
	await Bun.write(node, "node");
	await fs.chmod(node, 0o755);
	expect(findReplyCli(searchPath)).toEqual([node, wrapper]);
	expect(await sendReply([process.execPath, wrapper], {}, "123", "hi & 100%", () => true)).toBeUndefined();
});

it("halts when takeover ends after the first reply segment", async () => {
	await using tmp = await TempDir.create();
	const received = tmp.join("received.txt");
	const cli = tmp.join("send.ts");
	await Bun.write(
		cli,
		`import { appendFileSync } from "node:fs";
		appendFileSync(process.argv[2], JSON.stringify(process.argv.at(-1)) + "\\n");
		console.log(JSON.stringify({ resultCode: "0" }));`,
	);

	const result = await sendReply(
		[process.execPath, cli, received],
		{},
		"123",
		"first " + "后".repeat(1500),
		() => !existsSync(received),
	);
	expect(result).toBeUndefined();
	const segments = (await Bun.file(received).text())
		.trimEnd()
		.split("\n")
		.map(line => JSON.parse(line));
	expect(segments).toEqual([expect.stringMatching(/^【OMP】\nfirst /)]);
});

it("keeps a standalone command intact and skips blank segments", async () => {
	await using tmp = await TempDir.create();
	const received = tmp.join("received.txt");
	const script = `
		require("node:fs").appendFileSync(process.argv[1], JSON.stringify(process.argv.at(-1)) + "\\n");
		console.log('{"resultCode":0}');
	`;
	const send = (text: string) => sendReply([process.execPath, "-e", script, received], {}, "123", text, () => true);
	const header = "【OMP】\n";
	const full = "a".repeat(2000 - Buffer.byteLength(header));
	const beforeCommand = full.slice(0, -4) + "\n";
	const command = "bun test example.test.ts";
	await send(beforeCommand + command);
	await send(full + "\n");
	const segments = (await Bun.file(received).text())
		.trimEnd()
		.split("\n")
		.map(line => JSON.parse(line));
	expect(segments).toEqual([header + beforeCommand, header + command, header + full]);
});

it("accepts long WeLink successes but stops on a long rejection despite exit zero, without logging receipt data", async () => {
	const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
	const debug = vi.spyOn(logger, "debug").mockImplementation(() => {});
	const script = `
		const success = process.argv.at(-1).includes("first");
		const resultContext = (success ? "Operate Success" : "permission denied "+process.argv.join(" ")) + "回执".repeat(2000);
		console.log(JSON.stringify({resultContext, respData:{msgIds:[123456789]}, resultCode:success ? 0 : "403"}));
	`;
	const result = await sendReply(
		[process.execPath, "-e", script],
		{},
		"987654321",
		"first" + "private".repeat(800),
		() => true,
	);
	expect(result).toBe("rejected");
	expect(warn).toHaveBeenCalledTimes(1);
	expect(warn.mock.calls[0]?.[1]).toMatchObject({
		segment: 2,
		exitCode: 0,
		resultCode: "403",
		stdout: { category: "permission" },
	});
	expect(debug.mock.calls.filter(([message]) => message === "WeLink send-to-group started")).toHaveLength(2);
	expect(debug.mock.calls.filter(([message]) => message === "WeLink send-to-group exited successfully")).toEqual([
		["WeLink send-to-group exited successfully", expect.objectContaining({ segment: 1, resultCode: "0" })],
	]);
	expect(JSON.stringify([warn.mock.calls, debug.mock.calls])).not.toMatch(/private|987654321|123456789|回执/);
});

it("reports CLI startup, nonzero exit and timeout separately without exposing stderr", async () => {
	const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
	const run = (command: string[], timeout?: number) =>
		sendReply(command, {}, "987654321", "secret", () => true, timeout);
	expect(await run(["missing-welink-cli-for-test"])).toBe("spawn");
	expect(await run([process.execPath, "-e", 'console.error("ECONNRESET secret"); process.exit(7)'])).toBe("exit");
	expect(warn.mock.calls[1]?.[1]).toMatchObject({ exitCode: 7, stderr: { category: "network" } });
	expect(await run([process.execPath, "-e", "await Bun.sleep(10000)"], 100)).toBe("timeout");
	expect(JSON.stringify(warn.mock.calls)).not.toContain("secret");
});

it("passes long group IDs intact and reports group not found even on a nonzero exit", async () => {
	const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
	const script = `
		if (process.argv[process.argv.indexOf("--group-id")+1] !== "912345678912345678") process.exit(2);
		console.log(JSON.stringify({respData:null,resultCode:"2130000472",resultContext:"group not exists",sno:null}));
		process.exit(1);
	`;
	expect(await sendReply([process.execPath, "-e", script], {}, "912345678912345678", "hello", () => true)).toBe(
		"groupMissing",
	);
	expect(warn.mock.calls[0]?.[1]).toMatchObject({ resultCode: "2130000472", exitCode: 1, groupIdLength: 18 });
	expect(JSON.stringify(warn.mock.calls)).not.toContain("912345678912345678");
});

it("drains large unrecognized output and continues sending on exit zero without exposing or retrying the reply", async () => {
	const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
	const script = `
		const output = "private".repeat(100000);
		await Promise.all([Bun.write(Bun.stderr, output), Bun.write(Bun.stdout, "{ " + output)]);
	`;
	expect(
		await sendReply([process.execPath, "-e", script], {}, "987654321", "hello".repeat(500), () => true),
	).toBeUndefined();
	expect(warn.mock.calls.map(([, data]) => data)).toEqual(
		[1, 2].map(segment =>
			expect.objectContaining({
				segment,
				exitCode: 0,
				stderr: expect.objectContaining({ truncated: true }),
				stdout: expect.objectContaining({ truncated: true }),
			}),
		),
	);
	expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
});

it("stops without retrying when a potential receipt exceeds the parsing limit", async () => {
	const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
	const debug = vi.spyOn(logger, "debug").mockImplementation(() => {});
	const script = `
		await Bun.write(Bun.stdout, JSON.stringify({resultContext:"private".repeat(100000),resultCode:403}));
	`;
	expect(await sendReply([process.execPath, "-e", script], {}, "987654321", "hello".repeat(500), () => true)).toBe(
		"receiptTooLarge",
	);
	expect(debug).toHaveBeenCalledTimes(1);
	expect(warn.mock.calls[0]?.[1]).toMatchObject({ segment: 1, exitCode: 0, reason: "receiptTooLarge" });
	expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
});

it("isolates welink-cli from proxy overrides without changing the caller's environment", async () => {
	const env = {
		Http_Proxy: "http://proxy.invalid",
		HTTPS_PROXY: "http://proxy.invalid",
		all_proxy: "socks5://proxy.invalid",
		No_Proxy: "*",
		PI_PROXY: "http://proxy.invalid",
		PI_PROXY_CODEAGENT: "http://proxy.invalid",
		npm_config_https_proxy: "http://proxy.invalid",
		npm_config_noproxy: "*",
		noProxy: "*",
		NODE_USE_ENV_PROXY: "1",
		WELINK_TEST_MARKER: "keep",
	};
	const original = { ...env };
	const script = `
		if (process.env.WELINK_TEST_MARKER !== "keep") process.exit(2);
		if (Object.keys(process.env).some(key => /proxy/i.test(key))) process.exit(3);
		console.log(JSON.stringify({ resultCode: "0" }));
	`;
	expect(await sendReply([process.execPath, "-e", script], env, "123", "hello", () => true)).toBeUndefined();
	expect(env).toEqual(original);
});
