import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { parseArgs } from "../src/cli/args";
import { PROFILE_BOOTSTRAP_BOUNDARY_ARG } from "../src/cli/flag-tables";
import { extractProfileFlags } from "../src/cli/profile-bootstrap";
import { isSubcommand, resolveCliArgv, resolveSuperpowersInvocation } from "../src/cli-commands";

describe("extractProfileFlags", () => {
	const profile = ["--profile", "work"];
	const alias = ["--alias", "omp-work"];
	const end = ["--", ...profile, ...alias];

	it.each<[string, string[], string[], string?, string?, string?]>([
		["separate profile value", profile, [], "work"],
		["inline profile value", ["foo", "--profile=work", "bar"], ["foo", "bar"], "work"],
		["literal string flag value", ["--system-prompt", ...profile], ["--system-prompt", ...profile]],
		["after a string flag value", ["--system-prompt", "hello", ...profile], ["--system-prompt", "hello"], "work"],
		["after end-of-options", end, end],
		["after a subcommand", ["grep", ...profile], ["grep", ...profile]],
		["before a subcommand", [...profile, "grep", ...profile], ["grep", ...profile], "work"],
		["explicit launch", ["launch", ...profile, ...alias], ["launch"], "work", "omp-work"],
		["explicit ACP", ["acp", ...profile], ["acp"], "work"],
		["subcommand-like text", ["launch", "grep", ...profile], ["launch", "grep"], "work"],
		["positional launch text", ["hello", "grep", ...profile], ["hello", "grep"], "work"],
		["subcommand-like string value", ["--model", "grep", ...profile], ["--model", "grep"], "work"],
		[
			"subcommand-like optional value",
			["--resume", "grep", ...profile],
			["--resume", "grep"],
			"work",
			undefined,
			"grep",
		],
		["explicit ACP behind launch flags", ["--cwd=repo", "acp", ...profile], ["--cwd=repo", "acp"], "work"],
		["top-level help before command-like text", ["--help", "grep", ...profile], ["--help", "grep"], "work"],
		[
			"end-of-options before command-like text",
			["--cwd", "repo", "--", "grep", ...profile],
			["--cwd", "repo", "--", "grep", ...profile],
		],
		["subcommand-like profile name", ["--profile", "config", "later"], ["later"], "config"],
		["extension value", ["--ext", "config", ...profile], ["--ext", "config"], "work"],
		["flag-looking extension successor", ["--ext", ...profile], ["--ext"], "work"],
		["alias after an extension flag", ["--ext", ...alias], ["--ext"], undefined, "omp-work"],
		["end-of-options after an extension flag", ["--ext", ...end], ["--ext", ...end]],
		["inline extension value", ["--ext=x", ...profile], ["--ext=x"], "work"],
	])("handles %s", (_case, input, argv, profile = undefined, aliasName = undefined, resume = undefined) => {
		expect(extractProfileFlags(input)).toEqual({ argv, profile, aliasName, ...(resume !== undefined && { resume }) });
	});

	it("preserves Superpowers script options and resolves leading launch flags", () => {
		const args = ["skills/example.js", "-P", "child", "--profile", "child profile", "--alias", "--help", "--", ""];
		const leading = ["--cwd", "old-repo", "--cwd=repo", "--print", "--script-flag=leading"];
		const extracted = extractProfileFlags([...profile, ...leading, "superpowers", ...args]);
		expect(extracted).toEqual({ argv: [...leading, "superpowers", ...args], profile: "work", aliasName: undefined });
		const cwd = path.resolve("invocation");
		expect(resolveSuperpowersInvocation(extracted.argv, cwd)).toEqual({
			args: ["--script-flag=leading", ...args],
			cwd: path.join(cwd, "repo"),
		});
	});

	it.each<[string, string[]]>([
		["without leading flags", []],
		["behind a leading cwd", ["--cwd=repo"]],
	])("treats openspec as launch text %s", (_case, leading) => {
		expect(isSubcommand("openspec")).toBe(false);
		const extracted = extractProfileFlags([...leading, "openspec", "status", ...profile]);
		expect(extracted.profile).toBe("work");
		expect(resolveSuperpowersInvocation(extracted.argv)).toBeUndefined();
		expect(resolveCliArgv(extracted.argv)).toEqual({ argv: ["launch", ...leading, "openspec", "status"] });
	});

	it("selects a leading global profile without losing a command after a bare optional flag", () => {
		const args = ["-P", "child", "--profile=other", "--alias=child-alias"];
		const extracted = extractProfileFlags(["--resume", "-P", "work", "grep", ...args]);
		expect(extracted.profile).toBe("work");
		expect(extracted.aliasName).toBeUndefined();
		expect(resolveCliArgv(extracted.argv)).toEqual({ argv: ["grep", ...args] });
	});

	it.each<[string[], string?]>([
		[["--resume", "id"], "id"],
		[["--resume"]],
		[["--resume", ""]],
		[["--session=/s.jsonl"], "/s.jsonl"],
		// A later bare flag or empty inline value opens the picker, as in args.ts; a bare/empty --restore keeps the session.
		[["--session", "/s.jsonl", "--resume"]],
		[["--session", "/s.jsonl", "--restore"], "/s.jsonl"],
		[["--resume", "old", "--resume="]],
		[["--session=/old.jsonl", "--session="]],
		[["--resume", "old", "--restore="], "old"],
		[["--list-models", "@models.txt"]],
	])("preserves optional-value arguments before a profile (%j)", (argv, resume = undefined) =>
		expect(extractProfileFlags([...argv, ...profile])).toEqual({
			argv,
			profile: "work",
			aliasName: undefined,
			resume,
		}),
	);

	it.each(["--print", "-p"])("recognizes value-less launch flag %s", flag => {
		expect(extractProfileFlags([flag, ...profile])).toEqual({ argv: [flag], profile: "work", aliasName: undefined });
	});

	it("accepts -P as a --profile alias", () => {
		expect(extractProfileFlags(["-P", "work", "follow up"])).toEqual({
			argv: ["follow up"],
			profile: "work",
			aliasName: undefined,
		});
		expect(parseArgs(["-P", "work"]).profile).toBe("work");
		expect(() => extractProfileFlags(["-P", "--version"])).toThrow("-P requires a profile name");
		// `--`, subcommand-owned args, and string-flag values keep their meaning.
		expect(extractProfileFlags(["grep", "-P", "work"])).toEqual({
			argv: ["grep", "-P", "work"],
			profile: undefined,
			aliasName: undefined,
		});
		expect(extractProfileFlags(["--", "-P", "work"]).profile).toBeUndefined();
		expect(extractProfileFlags(["--system-prompt", "-P", "work"]).profile).toBeUndefined();
	});

	it("selects -P after an extension-owned --skill without consuming the prompt", () => {
		const extracted = extractProfileFlags(["--skill", "-P", "work", "follow up"]);
		expect(extracted.profile).toBe("work");
		const parsed = parseArgs(extracted.argv, new Map([["skill", { type: "boolean" }]]));
		expect(parsed.unknownFlags.get("skill")).toBe(true);
		expect(parsed.skillPaths).toBeUndefined();
		expect(parsed.messages).toEqual(["follow up"]);
		expect(parseArgs(extracted.argv).skillPaths).toBeUndefined();
	});

	it("keeps built-in --skill paths and the end-of-options boundary", () => {
		const extracted = extractProfileFlags(["--skill", "./local-skill", "--skill=-local", ...end]);
		expect(extracted.profile).toBeUndefined();
		const parsed = parseArgs(extracted.argv);
		expect(parsed.skillPaths).toEqual(["./local-skill", "-local"]);
		expect(parsed.messages).toEqual([...profile, ...alias]);
		const bare = extractProfileFlags(["--skill", ...end]);
		expect(bare.profile).toBeUndefined();
		expect(parseArgs(bare.argv).messages).toEqual([...profile, ...alias]);
	});

	it.each([
		["--profile", "--profile requires a profile name"],
		["--alias", "--alias requires a command name"],
	])("rejects a missing value for %s", (flag, error) => {
		for (const input of [[flag], [flag, "--version"], [`${flag}=`]]) {
			expect(() => extractProfileFlags(input)).toThrow(error);
		}
	});

	it.each(["resume", "plan", "some-ext-flag"])("preserves the prompt boundary after --%s", name => {
		const flag = `--${name}`;
		const extracted = extractProfileFlags([flag, ...profile, "follow up"]);
		expect(extracted).toEqual({
			argv: [flag, PROFILE_BOOTSTRAP_BOUNDARY_ARG, "follow up"],
			profile: "work",
			aliasName: undefined,
		});
		const parsed = parseArgs(extracted.argv, new Map([["some-ext-flag", { type: "string" }]]));
		expect(parsed.messages).toEqual(["follow up"]);
		expect(parsed.unknownFlags.has("some-ext-flag")).toBe(false);
		if (name === "resume") expect(parsed.resume).toBe(true);
		if (name === "plan") {
			expect(parsed.plan).toBeUndefined();
			const shadowed = parseArgs(extracted.argv, new Map([["plan", { type: "boolean" }]]));
			expect(shadowed.unknownFlags.get("plan")).toBe(true);
			expect(shadowed.plan).toBeUndefined();
			expect(shadowed.messages).toEqual(["follow up"]);
		}
	});
});
