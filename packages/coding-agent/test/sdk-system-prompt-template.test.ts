import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { resolveDelegationBias } from "@oh-my-pi/pi-catalog/compat/delegation";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { buildSessionContextView } from "@oh-my-pi/pi-coding-agent/session/context-view";
import { cfgSystemPromptTemplates } from "@oh-my-pi/pi-coding-agent/session/settings";
import { providerSystemPrompt } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { CONFIG_DIR_NAME, getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { withEnv } from "./helpers/Ucodingagen4";

const MALFORMED = "{% if eagerTasks %}";
const CONFLICT = "systemPromptTemplate cannot be combined with a literal custom system prompt";

let kit: LeanSessionKit;
const originalAgentDir = getAgentDir();
beforeEach(() => {
	kit = new LeanSessionKit("omp-sdk-system-prompt-template-", { keys: ["openai"] });
	// User-level SYSTEM.md / SYSTEM_TEMPLATE.md come from the global agent dir and outrank the templates under test.
	setAgentDir(kit.dir.join("global-agent"));
});
afterEach(async () => {
	setAgentDir(originalAgentDir);
	await kit[Symbol.asyncDispose]();
});

/** Starts a session in `<kit>/project`, whose project-level SYSTEM_TEMPLATE.md is `nativeTemplate`. */
async function start(options: Partial<CreateAgentSessionOptions>, nativeTemplate?: string) {
	const cwd = kit.dir.join("project");
	if (nativeTemplate !== undefined)
		await Bun.write(kit.dir.join("project", CONFIG_DIR_NAME, "SYSTEM_TEMPLATE.md"), nativeTemplate);
	return kit.start({ cwd, agentDir: kit.dir.join("agent"), settings: Settings.isolated(), ...options });
}

describe("provider-facing system prompt", () => {
	it.each([
		{ platform: "linux", linux: true },
		{ platform: "win32", linux: false },
	])("only sends Linux deployment assumptions on Linux ($platform)", async ({ platform, linux }) => {
		await withEnv({ OMP_OFFLINE: "1", SHELL: "/bin/tcsh" }, () => {
			const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
			Object.defineProperty(process, "platform", { ...descriptor, value: platform });
			try {
				const prompt = providerSystemPrompt(["Local instructions"])?.join("\n") ?? "";
				expect(prompt).toContain('<system-notice id="offline">');
				expect(prompt).toContain('<system-notice id="offline-csh">');
				for (const reference of ["CentOS 7", "NFS", "/dev/shm"]) {
					expect(prompt.includes(reference)).toBe(linux);
				}
			} finally {
				Object.defineProperty(process, "platform", descriptor);
			}
		});
	});

	it.each([false, true])(
		"render-system matches the first model request (print: %s)",
		async print => {
			await withEnv({ OMP_OFFLINE: undefined }, async () => {
				const template = kit.dir.join("template.md");
				const text = "Local release-review instructions.";
				const preload = kit.dir.join("reject-network.ts");
				await Bun.write(template, text);
				await Bun.write(preload, `globalThis.fetch = () => { throw new Error("Unexpected network request") };\n`);
				const command = new URL("../src/cli/render-system-cli.ts", import.meta.url).href;
				const args = {
					print,
					model: "openai/gpt-4o-mini",
					noProject: true,
					noSkills: true,
					noRules: true,
					systemPromptTemplate: template,
				};
				const proc = Bun.spawn(
					[
						process.execPath,
						"--preload",
						preload,
						"--eval",
						`import { runRenderSystemCommand } from ${JSON.stringify(command)}; await runRenderSystemCommand(${JSON.stringify(args)});`,
					],
					{
						cwd: kit.dir.path(),
						env: {
							PATH: Bun.env.PATH,
							SystemRoot: Bun.env.SystemRoot,
							HOME: kit.dir.join("home"),
							USERPROFILE: kit.dir.join("home"),
							OMP_CONFIG_ROOT: kit.dir.join("cli-config"),
							OMP_DAEMON_DIR: kit.dir.join("daemon"),
							OPENAI_API_KEY: "test-key",
							PI_TEST_RUNTIME: "1",
						},
						stdin: "ignore",
						stdout: "pipe",
						stderr: "pipe",
					},
				);
				const [exit, stdout, stderr] = await Promise.all([
					proc.exited,
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
				]);
				expect(exit, stderr).toBe(0);

				const session = await start({
					cwd: kit.dir.path(),
					systemPromptTemplate: text,
					hasUI: !print,
					printMode: print,
					tuiTranscript: !print,
					cacheWarming: "off",
				});
				const model = createMockModel({ responses: [{ content: ["ok"] }] });
				session.agent.streamFn = model.stream;
				await session.prompt("Hello");
				const sent = model.calls[0]?.context.systemPrompt;
				if (!sent) throw new Error("The first model request did not include a system prompt");
				expect(sent.some(block => block.includes(text))).toBe(true);
				expect(stdout.trimEnd()).toBe(sent.join("\n\n"));
			});
		},
		15_000,
	);
});

describe("SDK systemPrompt replacements", () => {
	it.each<{ lane: string; native: string; systemPrompt: string | string[] }>([
		{ lane: "a fixed string over a malformed", native: MALFORMED, systemPrompt: "sdk fixed prompt" },
		{
			lane: "fixed blocks over an empty",
			native: " \n\t",
			systemPrompt: ["sdk fixed block one", "sdk fixed block two"],
		},
	])("uses $lane native template without loading it", async ({ native, systemPrompt }) => {
		const session = await start({ systemPrompt }, native);
		expect(session.systemPrompt).toEqual([systemPrompt].flat());
	});

	it.each<Partial<CreateAgentSessionOptions>>([
		{
			systemPrompt: "sdk fixed prompt",
			systemPromptTemplate: "explicit {{model}}",
			customSystemPrompt: "explicit literal",
		},
		{ systemPrompt: [], systemPromptTemplate: "", customSystemPrompt: "" },
	])("rejects an explicit template combined with a literal (%#)", async options => {
		await expect(start(options, MALFORMED)).rejects.toThrow(CONFLICT);
	});

	it("falls back to the bundled prompt for callbacks when the native template is malformed", async () => {
		let defaultPrompt: string[] = [];
		const session = await start(
			{
				systemPrompt: prompt => {
					defaultPrompt = prompt;
					return "callback replacement";
				},
			},
			MALFORMED,
		);
		expect(defaultPrompt.join("\n\n")).toContain("⁂ Tool Policy");
		expect(session.systemPrompt).toEqual(["callback replacement"]);
	});

	it("applies task.eager to the main agent prompt only, never to subagents", async () => {
		const render = async (taskDepth: number) => {
			const session = await start(
				{ systemPrompt: prompt => prompt, settings: Settings.isolated({ "task.eager": "always" }), taskDepth },
				"{% if eagerTasks %}EAGER{% else %}MODEL_POLICY{% endif %}",
			);
			return session.systemPrompt.join("\n\n");
		};
		expect(await render(0)).toContain("EAGER");
		const subagentPrompt = await render(1);
		expect(subagentPrompt).toContain("MODEL_POLICY");
		expect(subagentPrompt).not.toContain("EAGER");
	});

	it("attributes instruction files a prompt callback keeps while appending a block", async () => {
		const session = await start(
			{
				systemPrompt: prompt => [...prompt, "Additional policy."],
				contextFiles: [{ path: "/fixture/instructions.md", content: "Retained instruction" }],
			},
			"Fixture policy.",
		);
		const data = buildSessionContextView(session);
		expect(data.categories.find(category => category.id === "instruction-files")?.entries).toEqual([
			expect.objectContaining({ text: expect.stringContaining("Retained instruction") }),
		]);
		expect(data.notices).toEqual([]);
	});
});

describe("SDK per-model system prompt templates", () => {
	it("swaps the template on a model switch that leaves the hidden-model prompt key unchanged", async () => {
		const mini = getBundledModel("openai", "gpt-4o-mini");
		const full = getBundledModel("openai", "gpt-4o");
		// With `includeModelInPrompt: false` a switch rebuilds only on a changed delegation bias or inline-descriptor
		// decision (neither differs here: same bias, both non-Gemini), so only the template change can rebuild.
		expect(resolveDelegationBias(full)).toBe(resolveDelegationBias(mini));
		await Bun.write(kit.dir.join("mini.md"), "MINI TEMPLATE");
		const session = await start({
			settings: Settings.isolated({
				includeModelInPrompt: false,
				systemPromptTemplates: { "gpt-4o-mini": kit.dir.join("mini.md") },
			}),
		});
		expect(session.agent.state.systemPrompt[0]).toBe("MINI TEMPLATE");
		await session.setModel(full);
		expect(session.agent.state.systemPrompt[0]).not.toContain("MINI TEMPLATE");
		await session.setModel(mini);
		expect(session.agent.state.systemPrompt[0]).toBe("MINI TEMPLATE");
	});

	it("rebuilds the prompt when systemPromptTemplates changes mid-session", async () => {
		const session = await start({});
		expect(session.agent.state.systemPrompt[0]).not.toContain("EDITED TEMPLATE");
		await Bun.write(kit.dir.join("edited.md"), "EDITED TEMPLATE");
		const refresh = session.refreshBaseSystemPrompt.bind(session);
		const rebuilds: Promise<void>[] = [];
		const refreshSpy = spyOn(session, "refreshBaseSystemPrompt").mockImplementation(commitIf => {
			const rebuild = refresh(commitIf);
			rebuilds.push(rebuild);
			return rebuild;
		});
		// Setting listeners fire in registration order, one queued microtask each, and the session's prompt-input
		// listener starts its rebuild before its first await. Once this later-registered probe fires, that listener
		// has already run, so a missing rebuild fails here, not by timeout.
		const delivered = Promise.withResolvers<void>();
		const stopProbe = cfgSystemPromptTemplates.listen(session.settings, () => delivered.resolve());
		try {
			cfgSystemPromptTemplates.override(session.settings, { "gpt-4o-mini": kit.dir.join("edited.md") });
			await delivered.promise;
			expect(rebuilds).toHaveLength(1);
			await rebuilds[0];
		} finally {
			stopProbe();
			refreshSpy.mockRestore();
		}
		expect(session.agent.state.systemPrompt[0]).toBe("EDITED TEMPLATE");
	});
});
