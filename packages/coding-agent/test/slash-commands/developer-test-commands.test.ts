import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	BUILTIN_DEVELOPER_TEST_SLASH_COMMANDS,
	cloudToolPath,
	parseIncrementalArgs,
	requiredCloudTool,
} from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-developer-test";
import { BUILTIN_SLASH_COMMANDS_INTERNAL } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type {
	ParsedSlashCommand,
	SlashCommandResult,
	SlashCommandRuntime,
} from "@oh-my-pi/pi-coding-agent/slash-commands/types";

type Handler = (
	command: ParsedSlashCommand,
	runtime: SlashCommandRuntime,
) => SlashCommandResult | Promise<SlashCommandResult>;

function handler(name: string): Handler {
	const spec = BUILTIN_DEVELOPER_TEST_SLASH_COMMANDS.find(command => command.name === name);
	if (!spec?.handle) throw new Error(`Missing builtin command: ${name}`);
	return spec.handle as Handler;
}

function createRuntime() {
	const output = vi.fn();
	const runtime = {
		output,
		cwd: process.cwd(),
		settings: Settings.isolated(),
	} as unknown as SlashCommandRuntime;
	return { runtime, output };
}

function promptOf(result: SlashCommandResult): string {
	if (!result || typeof result !== "object" || !("prompt" in result)) throw new Error("expected a prompt result");
	return result.prompt;
}

function command(name: string, args: string): ParsedSlashCommand {
	return { name, args, text: `/${name} ${args}`.trim() };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("restored Developer Test batch commands", () => {
	it("expands a file list into the files workflow", async () => {
		const { runtime, output } = createRuntime();
		const result = await handler("generate-dt-files")(command("generate-dt-files", "src/a.py src/b.py"), runtime);

		expect(promptOf(result)).toContain("src/a.py src/b.py");
		expect(output).not.toHaveBeenCalled();
	});

	it("requires a directory argument", async () => {
		const { runtime, output } = createRuntime();
		const result = await handler("generate-dt-dir")(command("generate-dt-dir", "  "), runtime);

		expect(result).toEqual({ consumed: true, failed: true });
		expect(output).toHaveBeenCalledWith("Usage: /generate-dt-dir <directory>");
	});

	it("parses --base and keeps the default for the workflow", () => {
		expect(parseIncrementalArgs("--base release/1.0")).toEqual({ request: "", base: "release/1.0" });
		expect(parseIncrementalArgs("--base=release/1.0")).toEqual({ request: "", base: "release/1.0" });
		expect(parseIncrementalArgs("")).toEqual({ request: "", base: "origin/当前分支名" });
		expect(parseIncrementalArgs("--base")).toEqual({ error: "Missing value for --base." });
		expect(parseIncrementalArgs("--base a --base b")).toEqual({ error: "Expected at most one --base option." });
		expect(parseIncrementalArgs("--unknown")).toEqual({ error: "Unknown option: --unknown" });
	});

	it("renders the incremental workflow with the parsed base", async () => {
		const { runtime } = createRuntime();
		const result = await handler("incremental-dt")(command("incremental-dt", "--base release/1.0"), runtime);
		const prompt = promptOf(result);

		expect(prompt).toContain("release/1.0");
		expect(prompt).not.toContain("--base release/1.0");
	});

	it("classifies cloud links and reports a missing gate tool", async () => {
		expect(requiredCloudTool("https://codehub.example.com/group/repo/merge_requests/12")).toBe("codecovcli");
		expect(requiredCloudTool("https://codecov.example.com/code-cov-web/dtReport/abc")).toBe("codecovcli");
		expect(requiredCloudTool("https://clouddragon.example.com/codecheck/project/x/task/y/detail")).toBe("codecheck");

		vi.spyOn(Bun, "which").mockReturnValue(null);
		const { runtime, output } = createRuntime();
		const result = await handler("cloud-dt-fix")(
			command("cloud-dt-fix", "https://codehub.example.com/group/repo/merge_requests/12"),
			runtime,
		);

		expect(result).toEqual({ consumed: true, failed: true });
		expect(output).toHaveBeenCalledWith(expect.stringContaining('missing required tool "codecovcli"'));
	});

	it("finds a cloud CLI on the project environment PATH when the process PATH misses it", () => {
		vi.spyOn(Bun, "which").mockImplementation((_command, options) =>
			options?.PATH === "/project/bin" ? "/project/bin/codecovcli" : null,
		);

		expect(cloudToolPath("codecovcli")).toBeNull();
		expect(cloudToolPath("codecovcli", "/project/bin")).toBe("/project/bin/codecovcli");
	});

	it("cuts only the --lang option so the request stays byte-for-byte", async () => {
		const { runtime } = createRuntime();
		const request = '请修复 "a  b"   的测试，\n保留    连续空格';
		const text = promptOf(await handler("dt")(command("dt", `--lang=python ${request}`), runtime));

		expect(text).toContain(request);
		expect(text).toContain("- 目标语言：Python");
		expect(text).not.toContain("--lang=python");
	});

	it("removes a mid-request --lang without reflowing the surrounding text", async () => {
		const { runtime } = createRuntime();
		const text = promptOf(await handler("dt")(command("dt", '修复 "a  b"   --lang cpp   然后  继续'), runtime));

		expect(text).toContain('修复 "a  b"   然后  继续');
		expect(text).toContain("- 目标语言：C/C++");
	});

	it("preserves empty request quotes when removing a quoted --language value", async () => {
		const { runtime } = createRuntime();
		const args = '修复 ""\t--language "cpp"\t"a  b"\n然后  继续';
		const text = promptOf(await handler("dt")(command("dt", args), runtime));

		expect(text).toContain('修复 ""\t"a  b"\n然后  继续');
		expect(text).toContain("- 目标语言：C/C++");
	});

	it("keeps a --lang quoted into the request as request text", async () => {
		const { runtime } = createRuntime();
		const request = '修复 "check --lang behavior"   的测试';
		const text = promptOf(await handler("dt")(command("dt", request), runtime));

		expect(text).toContain(request);
		// The static prompt example mentions the heading; the generated constraint
		// section before the request must not.
		expect(text.slice(0, text.indexOf("用户请求原文"))).not.toContain("- 目标语言：");
	});

	it("refuses /dt cloud-fix when codecheck is unavailable", async () => {
		vi.spyOn(Bun, "which").mockReturnValue(null);
		const { runtime, output } = createRuntime();
		const result = await handler("dt")(
			command("dt", "cloud-fix https://clouddragon.example.invalid/codecheck/project/x/task/y/detail"),
			runtime,
		);

		expect(result).toEqual({ consumed: true, failed: true });
		expect(output).toHaveBeenCalledWith(expect.stringContaining('missing required tool "codecheck"'));
	});

	it("registers the five commands in the terminal and renders the shared batch sections", async () => {
		const expected = ["dt", "generate-dt-files", "generate-dt-dir", "incremental-dt", "cloud-dt-fix"];
		expect(BUILTIN_DEVELOPER_TEST_SLASH_COMMANDS.map(command => command.name)).toEqual(expected);
		const terminalNames = BUILTIN_SLASH_COMMANDS_INTERNAL.map(command => command.name);
		for (const name of expected) expect(terminalNames).toContain(name);

		const { runtime } = createRuntime();
		const cases = [
			["generate-dt-files", "src/a.py", "为 src/core/OrderService.cpp 生成单元测试"],
			["generate-dt-dir", "src/core", "为 src/core/OrderService.cpp 全量生成单元测试"],
			["incremental-dt", "--base release/1.0", "为 src/OrderService.java 生成增量测试"],
		] as const;
		for (const [name, args, todoExample] of cases) {
			const text = promptOf(await handler(name)(command(name, args), runtime));
			expect(text).toContain("Mapper接口类");
			expect(text).toContain("task.batch: false");
			expect(text).toContain("单个任务失败不阻塞后续任务执行");
			expect(text).toContain(`"task":"${todoExample}"`);
			expect(text).not.toContain("{% block");
		}
		for (const name of ["generate-dt-files", "generate-dt-dir"]) {
			const text = promptOf(await handler(name)(command(name, "x"), runtime));
			expect(text).toContain("C/C++ 过滤规则");
			expect(text).toContain("任务执行结果");
		}
		const incrementalText = promptOf(
			await handler("incremental-dt")(command("incremental-dt", "--base release/1.0"), runtime),
		);
		expect(incrementalText).not.toContain("C/C++ 过滤规则");
	});
});
