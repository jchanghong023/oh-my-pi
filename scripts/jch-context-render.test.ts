import { expect, test } from "bun:test";
import * as path from "node:path";
import { exec } from "@oh-my-pi/pi-utils/ptree";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { environment } from "../e2e/helpers/runtime";

const cli = path.resolve(import.meta.dir, "../packages/coding-agent/src/cli.ts");

async function renderer(fixture: TempDir, preflight = true) {
	const env = await environment(fixture.path(), "default");
	const cwd = path.join(env.HOME!, "project");
	await Bun.write(path.join(cwd, "sample.txt"), "fixture");
	const preload = fixture.join("reject-network.ts");
	await Bun.write(preload, 'globalThis.fetch = () => { throw new Error("Unexpected network request") };\n');
	return async (...args: string[]) => {
		const result = await exec(
			[process.execPath, "--preload", preload, cli, "render-system", "-p", "--model", "openai/gpt-4o-mini", ...args],
			{
				cwd,
				env: {
					...env,
					JCH_CONTEXT_PREFLIGHT: preflight ? "1" : "",
					OPENAI_API_KEY: "test-key",
					PI_TEST_RUNTIME: "1",
				},
				signal: AbortSignal.timeout(25_000),
				allowNonZero: true,
				stderr: "full",
			},
		);
		expect(result.exitCode, result.stderr).toBe(0);
		return result.stdout;
	};
}

test("ordinary render-system help does not advertise skill-specific preview flags", async () => {
	await using fixture = await TempDir.create("omp-context-normal-render-");
	const render = await renderer(fixture, false);
	const help = await render("--help");
	expect(help).toContain("--system-prompt-template");
	expect(help).not.toContain("--pi ");
	expect(help).not.toContain("--no-extensions");
}, 30_000);

test("render-system --pi honors an explicit system prompt template", async () => {
	await using fixture = await TempDir.create("omp-context-render-pi-");
	const render = await renderer(fixture);
	const marker = "Explicit experiment template marker.";
	await Bun.write(fixture.join("explicit template.md"), `${marker}\n`);

	const output = await render(
		"--pi",
		"--no-extensions",
		"--system-prompt-template",
		fixture.join("explicit template.md"),
	);
	expect(output).toContain(marker);
	expect(output).not.toContain("You are a coding assistant in OMP.");
}, 30_000);

test("render-system --no-extensions skips a tool that ordinary rendering loads", async () => {
	await using fixture = await TempDir.create("omp-context-render-ext-");
	const render = await renderer(fixture);
	const probe = fixture.join("render-probe.ts");
	await Bun.write(fixture.join("home", "project", ".omp", "config.yml"), JSON.stringify({ extensions: [probe] }));
	await Bun.write(
		probe,
		`export default pi => { pi.registerTool({
			name: "jch_render_probe",
			label: "Render probe",
			description: "Ordinary rendering extension fixture.",
			parameters: pi.typebox.Type.Object({}),
			execute: async () => ({ content: [] }),
		}); };\n`,
	);

	// The renderer lists project tools in the eval prelude's active session tools.
	expect(await render("--tool-prompts")).toContain("jch_render_probe");
	expect(await render("--no-extensions", "--tool-prompts")).not.toContain("jch_render_probe");
}, 60_000);
