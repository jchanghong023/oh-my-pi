import { afterEach, describe, expect, it, vi } from "bun:test";
import {
	BUILTIN_DEVELOPER_TEST_SLASH_COMMANDS,
	parseIncrementalArgs,
	requiredCloudTool,
} from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-developer-test";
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
		settings: { getAgentDir: () => "/tmp/omp-agent" },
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
});
