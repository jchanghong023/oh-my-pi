import { describe, expect, it } from "bun:test";
import {
	type Args,
	parseArgs,
	reportInvalidFlagValues,
	validateGoalLaunch,
	validateRestoreLaunch,
	validateRestorePrompt,
	validateToolNames,
} from "../src/cli/args";
import {
	EXTENSION_SHADOWABLE_STRING_FLAGS,
	OPTIONAL_VALUE_FLAGS,
	restartArgv,
	STRING_VALUE_FLAGS,
} from "../src/cli/flag-tables";
import { CliUsageError } from "../src/cli/usage-error";

describe("flag consumption agrees with the restart tables", () => {
	for (const flag of STRING_VALUE_FLAGS) {
		if (EXTENSION_SHADOWABLE_STRING_FLAGS.has(flag)) continue;
		it(`${flag} consumes the next token unconditionally`, () => {
			let parsed: Args;
			try {
				parsed = parseArgs([flag, "--profile", "work"]);
			} catch (error) {
				// Value-validating flags can consume and reject the token.
				expect(error).toBeInstanceOf(CliUsageError);
				return;
			}
			expect(
				parsed.profile,
				`parseArgs should treat --profile as the value of ${flag}, not as a profile activation`,
			).toBeUndefined();
		});
	}

	for (const flag of new Set([...EXTENSION_SHADOWABLE_STRING_FLAGS, ...OPTIONAL_VALUE_FLAGS])) {
		it(`${flag} releases a following flag`, () => {
			expect(parseArgs([flag, "--profile", "work"]).profile).toBe("work");
			if (!EXTENSION_SHADOWABLE_STRING_FLAGS.has(flag)) return;
			expect(parseArgs([flag, "work"]).messages).toEqual([]);
			const inline = parseArgs([`${flag}=--profile`, "work"]);
			expect(inline.profile).toBeUndefined();
			expect(inline.messages).toEqual(["work"]);
		});
	}
});

it.each([
	["--external-thinking", "externalThinking"],
	["--from-claude", "fromClaude"],
	["--from-codex", "fromCodex"],
	["--from-agy", "fromAgy"],
] as const)("recognizes %s without consuming positional text", (flag, key) => {
	expect(parseArgs([flag, "continue"])).toMatchObject({ [key]: true, messages: ["continue"], unrecognizedFlags: [] });
});

it("prefers --session-dir over PI_CODING_AGENT_SESSION_DIR", () => {
	const previous = Bun.env.PI_CODING_AGENT_SESSION_DIR;
	Bun.env.PI_CODING_AGENT_SESSION_DIR = "/env/sessions";
	try {
		expect(parseArgs([]).sessionDir).toBe("/env/sessions");
		expect(parseArgs(["--session-dir", "/cli/sessions"]).sessionDir).toBe("/cli/sessions");
	} finally {
		if (previous === undefined) delete Bun.env.PI_CODING_AGENT_SESSION_DIR;
		else Bun.env.PI_CODING_AGENT_SESSION_DIR = previous;
	}
});

describe("--tools", () => {
	it("canonicalizes and deduplicates aliases, deferring validation until the registry is known", () => {
		const requested = parseArgs(["--tools", "search,find,grep,custom_tool"], new Map()).tools;
		expect(requested).toEqual(["grep", "find", "custom_tool"]);
		validateToolNames(requested!, ["grep", "find", "custom_tool"]);
	});

	it("distinguishes unavailable built-ins from unknown names and lists the complete catalog", () => {
		expect(() => validateToolNames(["missing"], ["read"])).toThrow(/Unknown tool in --tools: missing/);
		expect(() => validateToolNames(["eval"], ["read"])).toThrow("Built-in tool unavailable in this session: eval.");
		expect(() => validateToolNames(["python"], ["read", "goal", "custom_tool"])).toThrow(
			/Built-in tools: read, openspec, bash, edit,.*\. Other registered tools: goal, custom_tool\./,
		);
	});
});

describe("enum validation", () => {
	it.each([
		["--approval-mode", "approvalMode", "yolo", "sometimes"],
		["--mode", "mode", "json", "bogus"],
		["--output-schema-mode", "outputSchemaMode", "strict", "lenient"],
	] as const)("reports invalid %s instead of silently choosing a default", (flag, key, good, bad) => {
		expect(parseArgs([`${flag}=${good}`])[key]).toBe(good);
		const parsed = parseArgs([flag, bad]);
		expect(parsed[key]).toBeUndefined();
		const errors: string[] = [];
		expect(reportInvalidFlagValues(parsed, text => errors.push(text))).toBe(true);
		expect(errors.join("\n")).toContain(`Invalid ${flag} value: "${bad}"`);
	});

	it("delivers a value to an extension shadowing --mode", () => {
		const parsed = parseArgs(["--mode", "compact", "hello"], new Map([["mode", { type: "string" }]]));
		expect(parsed.unknownFlags.get("mode")).toBe("compact");
		expect(parsed.mode).toBeUndefined();
		expect(parsed).toMatchObject({ invalidFlagValues: [], messages: ["hello"] });
	});
});

it.each(["--resume", "-r", "--session"])("treats an empty value as bare %s", flag => {
	expect(parseArgs([flag, ""])).toMatchObject({ resume: true, messages: [""] });
});

it("forwards flags and @file after -- literally, while parsing flags before it", () => {
	const messages = ["hello", "--profile", "work", "@file.md", "--model", "opus", "--no-tools"];
	const parsed = parseArgs(["--print", messages[0], "--", ...messages.slice(1)]);
	expect(parsed).toMatchObject({ print: true, fileArgs: [], messages });
	for (const key of ["profile", "model", "noTools"] as const) expect(parsed[key]).toBeUndefined();
});

it.each([
	["@foo.png", "foo.png"],
	['@"foo bar.png"', "foo bar.png"],
	["@'foo bar.png'", "foo bar.png"],
])("parses file argument %s", (arg, file) => expect(parseArgs([arg]).fileArgs).toEqual([file]));

describe("restartArgv", () => {
	// Callers reopen the session with `--restore` ahead of the kept flags.
	const restored = ["--restore", "sid"];
	it.each([
		["drops prompt text and attachments", ["--model", "gpt-5", "fix this", "@notes.md"], ["--model", "gpt-5"]],
		[
			"drops session sources",
			["--resume=old", "-r", "old2", "--continue", "-c", "--fork", "xyz", "--from-claude", "--session-id", "sid"],
			[],
		],
		["keeps unknown extension values", ["--myext-flag", "val", "--no-tools"], ["--myext-flag", "val", "--no-tools"]],
		["drops everything after --", ["--print-thoughts", "--", "--model", "opus"], ["--print-thoughts"]],
		["replaces a stale --restore", ["--restore", "/s/a.jsonl", "--model", "x"], ["--model", "x"]],
	])("%s", (_name, input, expected) => {
		expect(restartArgv(input)).toEqual(expected);
	});

	it("drops fresh-session goals so restart passes goal and restore validation", () => {
		const relaunch = restartArgv(["--goal", "ship the release", "--model", "gpt-5"]);
		expect(relaunch).toEqual(["--model", "gpt-5"]);
		const parsed = parseArgs([...restored, ...relaunch]);
		validateGoalLaunch(parsed, true);
		validateRestoreLaunch(parsed, true);
	});

	it("drops caller overrides", () => {
		const overrides = { "--model": true, "--thinking": true, "--cwd": true } as const;
		expect(restartArgv(["--model=a/b", "--thinking", "low", "--no-tools", "--cwd", "/old"], overrides)).toEqual([
			"--no-tools",
		]);
	});

	it("keeps bare --plan as a boolean and preserves a value-like --plan model", () => {
		const booleanPlan = restartArgv(["--plan", "--continue", "fix the bug"]);
		expect(booleanPlan).toEqual(["--plan"]);
		const args = parseArgs([...restored, ...booleanPlan]);
		expect(args).toMatchObject({ restore: true, resume: "sid", messages: [] });
		expect(args.plan).toBeUndefined();
		validateRestoreLaunch(args, true);
		expect(restartArgv(["--plan", "opus", "--continue", "fix the bug"])).toEqual(["--plan", "opus"]);
	});

	it("records values for caller-dropped flags without matching consumed or post-separator tokens", () => {
		const dropped = new Map<string, string>();
		expect(
			restartArgv(["--cwd=first=dir", "--model", "opus", "--cwd", "second", "--cwd"], { "--cwd": true }, dropped),
		).toEqual(["--model", "opus"]);
		expect(dropped.get("--cwd")).toBe("second");

		const cleared = new Map<string, string>();
		restartArgv(["--cwd", "first", "--cwd="], { "--cwd": true }, cleared);
		expect(cleared.get("--cwd")).toBe("");

		const ignored = new Map<string, string>();
		expect(restartArgv(["--system-prompt", "--cwd", "--", "--cwd", "after"], { "--cwd": true }, ignored)).toEqual([
			"--system-prompt",
			"--cwd",
		]);
		expect(ignored.has("--cwd")).toBe(false);
	});
});

describe("--restore", () => {
	it.each([
		[["--restore", "/s/a.jsonl"], "/s/a.jsonl"],
		[["--restore"], true],
		[["--session", "sid", "--restore"], "sid"],
		[["--restore", "--session", "sid"], "sid"],
		[["--session", "a", "--restore", "b"], "b"],
	])("selects the session specified by %j", (argv, resume) => {
		expect(parseArgs(argv)).toMatchObject({ resume, restore: true, messages: [] });
	});

	it("requires the interactive TUI, one existing session and no prompt", () => {
		const args = ["--restore", "a"];
		expect(() => validateRestoreLaunch(parseArgs(args), false)).toThrow(CliUsageError);
		for (const extra of [["--fork", "b"], ["--no-session"]]) {
			expect(() => validateRestoreLaunch(parseArgs([...args, ...extra]), true)).toThrow(CliUsageError);
		}
		expect(() => validateRestorePrompt(parseArgs([...args, "keep going"]))).toThrow(CliUsageError);
		validateRestoreLaunch(parseArgs(args), true);
		validateRestorePrompt(parseArgs(["--resume", "a", "keep going"]));
	});
});

it.each([
	[["--system-prompt-template", "/tmp/template.md"], "/tmp/template.md"],
	[["--system-prompt-template=--profile"], "--profile"],
])("separates template input %j from the prompt and other flags", (argv, template) => {
	const parsed = parseArgs([...argv, "hello"]);
	expect(parsed).toMatchObject({ systemPromptTemplate: template, messages: ["hello"] });
	expect(parsed.systemPrompt).toBeUndefined();
	expect(parsed.profile).toBeUndefined();
});

describe("--max-context", () => {
	it.each([
		[["--max-context", "30k"], 30_000, undefined],
		[["--pi", "--max-context", "30000"], 30_000, true],
		[["--max-context", "64K", "--pi"], 64_000, true],
		[["--max-context", "9007199254740K"], 9_007_199_254_740_000, undefined],
	] as const)("parses %j independently of PI mode", (argv, maxContext, pi) => {
		const parsed = parseArgs([...argv, "continue"]);
		expect(parsed).toMatchObject({ maxContext, messages: ["continue"], unrecognizedFlags: [] });
		expect(parsed.pi).toBe(pi);
	});

	it.each([undefined, "0", "-1", "1.5", "30%", "30m", "9007199254740992", "9007199254741K", "--"])(
		"rejects invalid context limit %j before launch",
		value => {
			const parse = () => parseArgs(value === undefined ? ["--max-context"] : ["--max-context", value]);
			expect(parse).toThrow(CliUsageError);
			expect(parse).toThrow(/--max-context.*30k/);
		},
	);
});

describe("--pi", () => {
	it("rejects an attached value instead of enabling PI mode", () => {
		expect(() => parseArgs(["--pi=false", "continue"])).toThrow(/--pi does not accept a value.*omit it/);
	});

	it("selects the shorter base prompt with the seven-tool launch", () => {
		const parsed = parseArgs(["--pi", "continue"]);
		expect(parsed).toMatchObject({
			pi: true,
			messages: ["continue"],
			unrecognizedFlags: [],
		});
		expect(parsed.systemPrompt).toContain("`task`: delegate independent work");
		expect(parsed.noTools).toBeUndefined();
		expect(parsed.tools).toBeUndefined();
		expect(parsed.maxContext).toBeUndefined();
		expect([parsed.noSkills, parsed.noRules, parsed.noContextFiles]).toEqual([undefined, undefined, undefined]);
	});

	it.each([
		["--system-prompt", "custom", "custom", undefined],
		["--system-prompt-template", "/tmp/template.md", undefined, "/tmp/template.md"],
	] as const)("keeps %s in either order", (flag, value, prompt, template) => {
		for (const args of [
			[flag, value, "--pi"],
			["--pi", flag, value],
		]) {
			const parsed = parseArgs(args);
			expect(parsed.systemPrompt).toBe(prompt);
			expect(parsed.systemPromptTemplate).toBe(template);
		}
	});

	it("appends to the PI prompt in either order", () => {
		const append = ["--append-system-prompt", "extra"];
		for (const args of [
			[...append, "--pi"],
			["--pi", ...append],
		]) {
			expect(parseArgs(args).appendSystemPrompt).toBe("extra");
		}
	});

	it("rejects tool-surface, plan-yolo, and structured-output overrides", () => {
		for (const override of [
			["--no-tools"],
			["--tools"],
			["--tools", "read"],
			["--plan-yolo"],
			["--output-schema", "{}"],
		]) {
			for (const combined of [
				[...override, "--pi"],
				["--pi", ...override],
			]) {
				expect(() => parseArgs(combined)).toThrow(CliUsageError);
			}
		}
	});

	it("rejects explicit Prewalk in PI before opening a session", () => {
		expect(() => parseArgs(["--pi", "--prewalk"])).toThrow(/Prewalk requires todo/);
		expect(() => parseArgs(["--prewalk-into", "smol", "--pi"])).toThrow(/Prewalk requires todo/);
	});

	it.each(["--extension", "-e", "--trusted-extension", "--hook"])(
		"rejects %s with PI in either order but not as literal text",
		flag => {
			const extension = [flag, import.meta.path];
			for (const argv of [
				["--pi", ...extension],
				[...extension, "--pi"],
			]) {
				expect(() => parseArgs(argv)).toThrow(CliUsageError);
			}
			expect(parseArgs(["--pi", "--", ...extension]).messages).toEqual(extension);
		},
	);

	it("keeps --pi and --tools conflicts on the option side of the separator", () => {
		expect(() => parseArgs(["--pi", "-p", "inspect logs", "--tools"])).toThrow(CliUsageError);
		expect(parseArgs(["--pi", "--", "--tools"]).messages).toEqual(["--tools"]);
		expect(parseArgs(["--tools", "--", "--pi"]).messages).toEqual(["--pi"]);
	});

	it("treats --pi and --max-context after -- as literal text", () => {
		const messages = ["--pi", "--pi=false", "--max-context", "30k", "--tools", "read"];
		const parsed = parseArgs(["--", ...messages]);
		expect(parsed.messages).toEqual(messages);
		expect(parsed.pi).toBeUndefined();
		expect(parsed.maxContext).toBeUndefined();
		expect(parsed.tools).toBeUndefined();
		expect(parsed.noTools).toBeUndefined();
	});
});
