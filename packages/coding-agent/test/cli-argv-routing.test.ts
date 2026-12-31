import { describe, expect, test } from "bun:test";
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
			"keeps the prompt after --max-context",
			["--max-context", "explain the", "update"],
			["launch", "--max-context", "explain the", "update"],
		],
		["tool list before a command", ["--tools", "read,bash", "update"], ["update"]],
		["inline tool list before a command", ["--tools=read,bash", "update"], ["update"]],
		["command-shaped tool name", ["--tools", "update"], ["launch", "--tools", "update"]],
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
		[["--max-context", "update", "--check"], "--max-context", "update"],
		[["--thinking", "--max-context", "update"], "--max-context", "update"],
		[["--max-context=30k", "update", "--check"], "--max-context", "update"],
		[["--pi=false", "update", "--check"], "--pi", "update"],
		[["--tools", "--pi=false", "update"], "--pi", "update"],
		[["--extension", "--pi", "update"], "--pi", "update"],
		[["--output-schema", "--pi", "update"], "--pi", "update"],
		[["--thinking", "--pi", "update"], "--pi", "update"],
		[["--mode", "--welink", "update"], "--welink", "update"],
		[["--welink=false", "yellow-welink", "start"], "--welink", "yellow-welink"],
		[["--yellow-welink", "yellow-welink", "start"], "--yellow-welink", "yellow-welink"],
		[["--yellow-welink=false", "yellow-welink", "start"], "--yellow-welink", "yellow-welink"],
	] as const)("rejects a session startup flag before a management command: %j", (argv, flag, command) => {
		expect(resolveCliArgv([...argv])).toEqual({
			error: `${flag} is a session launch option and cannot be used with '${command}'.`,
		});
	});

	test.each(["--extension", "-e", "--hook", "--trusted-extension", "--output-schema"])(
		"rejects a missing %s value in either PI flag order",
		flag => {
			expect(() => parseArgs(["--pi", flag])).toThrow("--pi");
			expect(() => parseArgs([flag, "--pi"])).toThrow("--pi");
			const parsed = parseArgs([flag, "--", "--pi"], new Map());
			expect(parsed.messages).toEqual(["--pi"]);
			if (flag !== "--output-schema") expect(parsed.invalidFlagValues).toEqual([`${flag} requires a value.`]);
		},
	);

	test("keeps session switches after invalid typed values but permits literal prompt values", () => {
		expect(() => parseArgs(["-p", "-e", "./extension.ts", "--thinking", "--pi", "task"])).toThrow("--pi");
		expect(() => parseArgs(["--output-schema", "--welink", "--export", "session.jsonl"])).toThrow("--welink");
		expect(parseArgs(["--thinking", "--pi"], new Map()).invalidFlagValues).toEqual(["--thinking requires a value."]);
		expect(parseArgs(["--system-prompt", "--pi"]).systemPrompt).toBe("--pi");
		expect(parseArgs(["--system-prompt", "--welink"]).systemPrompt).toBe("--welink");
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
