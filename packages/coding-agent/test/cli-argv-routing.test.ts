import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { resolveCliArgv } from "@oh-my-pi/pi-coding-agent/cli-commands";

describe("resolveCliArgv", () => {
	test.each([
		["inline global flag before acp (#2970)", ["--approval-mode=yolo", "acp"], ["acp", "--approval-mode=yolo"]],
		["space-form global flag before acp", ["--approval-mode", "yolo", "acp"], ["acp", "--approval-mode", "yolo"]],
		[
			"multiple global flags",
			["--approval-mode=yolo", "--model", "gpt", "acp"],
			["acp", "--approval-mode=yolo", "--model", "gpt"],
		],
		["subcommand-shaped option value", ["--model", "acp"], ["launch", "--model", "acp"]],
		["POSIX separator", ["--", "acp"], ["launch", "--", "acp"]],
		[
			"keeps the one-shot JSON prompt named yellow-welink",
			["--print", "--mode", "json", "yellow-welink"],
			["launch", "--print", "--mode", "json", "yellow-welink"],
		],
		["keeps the short print form", ["-p", "yellow-welink"], ["launch", "-p", "yellow-welink"]],
		["keeps the management command", ["yellow-welink", "status"], ["yellow-welink", "status"]],
		[
			"launch prompt",
			["--approval-mode=yolo", "fix", "the bug"],
			["launch", "--approval-mode=yolo", "fix", "the bug"],
		],
		["top-level maintenance command", ["gc", "--apply"], ["gc", "--apply"]],
		[
			"drops space-form launch flags but keeps trailing command flags (#8891)",
			["--cwd", "/tmp", "update", "--force"],
			["update", "--force"],
		],
		["drops inline launch flags", ["--cwd=/tmp", "update"], ["update"]],
		["drops multiple launch flags", ["--model", "gpt", "--cwd", "/x", "update"], ["update"]],
		["keeps leading command flags", ["-c", "update"], ["update", "-c"]],
		[
			"passes overlays to config (#17092)",
			["--config", "o.yml", "--cwd", "/x", "config", "get", "k"],
			["config", "--config", "o.yml", "get", "k"],
		],
		[
			"passes overlays to models (#17092)",
			["--config=o.yml", "models", "--json"],
			["models", "--config=o.yml", "--json"],
		],
		["passes launch flags to acp", ["--cwd", "/x", "acp"], ["acp", "--cwd", "/x"]],
	] as const)("%s", (_name, input, argv) => {
		expect(resolveCliArgv([...input])).toEqual({ argv: [...argv] });
	});

	test.each([
		[["--max-context", "bad", "update", "--check"], "--max-context", "update"],
		[["--max-context=30k", "update", "--check"], "--max-context", "update"],
		[["--pi=false", "update", "--check"], "--pi", "update"],
		[["--welink=false", "yellow-welink", "start"], "--welink", "yellow-welink"],
		[["--yellow-welink", "yellow-welink", "start"], "--yellow-welink", "yellow-welink"],
		[["--yellow-welink=false", "yellow-welink", "start"], "--yellow-welink", "yellow-welink"],
	] as const)("rejects a session startup flag before a management command: %j", (argv, flag, command) => {
		expect(resolveCliArgv([...argv])).toEqual({
			error: `${flag} is a session launch option and cannot be used with '${command}'.`,
		});
	});

	test.each(["--untrusted-project", "--untrusted-project=true"])(
		"refuses to drop %s before a subcommand that cannot honor it",
		flag => {
			expect(resolveCliArgv([flag, "--cwd", "/x", "update"])).toHaveProperty("error");
			expect(resolveCliArgv([flag, "acp"])).toEqual({ argv: ["acp", flag] });
		},
	);

	test("does not treat a string value spelled --untrusted-project as a trust flag", () => {
		expect(resolveCliArgv(["--model", "--untrusted-project", "update"])).toEqual({ argv: ["update"] });
	});
	test("extension-shadowable `--plan` before another flag does not hide a trailing subcommand", () => {
		expect(resolveCliArgv(["--plan", "--cwd", "/tmp", "update"])).toEqual({ argv: ["update"] });
		const acpResolved = resolveCliArgv(["--plan", "--model", "opus", "acp"]);
		expect(acpResolved).toEqual({ argv: ["acp", "--plan", "--model", "opus"] });
		if ("argv" in acpResolved) {
			expect(parseArgs(acpResolved.argv.slice(1)).model).toBe("opus");
		}
		expect(resolveCliArgv(["--plan", "acp"])).toEqual({ argv: ["launch", "--plan", "acp"] });
	});
});

test.each([
	[["--pi", "--max-context", "--", "update", "--check"], /--max-context requires a token limit/],
	[["--print", "--mode", "json", "--max-context", "--", "update"], /--max-context requires a token limit/],
	[["--pi", "--no-tools", "--", "--help"], /--pi fixes the tool surface/],
	[["acp", "--welink=false"], /--welink does not accept a value/],
] as const)("reports usage before executing for %j", async (input, diagnostic) => {
	const cli = path.resolve(import.meta.dir, "../src/cli.ts");
	const proc = Bun.spawn([process.execPath, cli, ...input], {
		// Even if dispatch regresses, do not run an online update.
		env: { ...process.env, OMP_OFFLINE: "1" },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	expect(code).toBe(2);
	expect(stdout).toBe("");
	expect(stderr).toMatch(diagnostic);
});
