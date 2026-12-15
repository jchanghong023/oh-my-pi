import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Message } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	type AgentSession,
	type CreateAgentSessionOptions,
	createSessionCommands,
	SessionManager,
	Settings,
	SKILL_PROMPT_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent";
import type { AsyncJob } from "@oh-my-pi/pi-coding-agent/async";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { VibeScreenSnapshot } from "@oh-my-pi/pi-coding-agent/tools/details/vibe";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { WORK_MODES } from "@oh-my-pi/pi-coding-agent/work-modes/definitions";
import { getAgentDir, getMCPConfigPath, setAgentDir } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

/** Redirect both process-global user MCP config sources (agent dir and home) into the kit. */
async function isolateMcpConfig(kit: LeanSessionKit): Promise<() => void> {
	const originalAgentDir = getAgentDir();
	const home = spyOn(os, "homedir");
	const isolatedHome = kit.dir.join("home");
	const isolatedAgentDir = path.join(isolatedHome, ".omp", "agent");
	await fs.mkdir(isolatedAgentDir, { recursive: true });
	home.mockReturnValue(isolatedHome);
	setAgentDir(isolatedAgentDir);
	return () => {
		setAgentDir(originalAgentDir);
		home.mockRestore();
	};
}

const excludedCommands = ["move", "wt", "worktree", "settings", "vibe", "requirements", "termdraw"];
const directoryCommands = ["move", "wt", "worktree"];

function reasoningModel(id: "claude-sonnet-4-5" | "claude-sonnet-4-6") {
	const model = getBundledModel("anthropic", id);
	if (!model) throw new Error(`Missing bundled model: ${id}`);
	return model;
}

async function startSession(kit: LeanSessionKit, options: Partial<CreateAgentSessionOptions> = {}) {
	const session = await kit.start({
		model: reasoningModel("claude-sonnet-4-5"),
		thinkingLevel: Effort.Low,
		agentRegistry: new AgentRegistry(),
		bindProcessState: false,
		...options,
	});
	const stream = createMockModel({ handler: { content: ["Done"] } });
	session.agent.streamFn = stream.stream;
	return { session, calls: stream.calls };
}

async function writeSkill(cwd: string, name: string, body: string): Promise<string> {
	const baseDir = path.join(cwd, ".omp", "skills", name);
	await fs.mkdir(baseDir, { recursive: true });
	const filePath = path.join(baseDir, "SKILL.md");
	const description = `Instructions for ${name}`;
	await fs.writeFile(filePath, `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`);
	return filePath;
}

function userTexts(messages: readonly Message[]): string[] {
	return messages.flatMap(message => {
		if (message.role !== "user") return [];
		const text =
			typeof message.content === "string"
				? message.content
				: message.content.map(part => (part.type === "text" ? part.text : "")).join("");
		return [text.replace(/^<system-reminder>[\s\S]*?<\/system-reminder>\s*/, "")];
	});
}

function skillInvocations(session: AgentSession) {
	return session.agent.state.messages.filter(
		message => message.role === "custom" && message.customType === SKILL_PROMPT_MESSAGE_TYPE,
	);
}

describe("SDK slash commands", () => {
	it("completes supported names, aliases, subcommands and the current model's effort without invoking it", async () => {
		await using kit = new LeanSessionKit("@pi-sdk-slash-catalog-", { keys: ["anthropic"] });
		const { session, calls } = await startSession(kit);
		const commands = await createSessionCommands(session);
		const catalog = commands.getAvailableCommands();
		expect(catalog).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ name: "effort", source: "builtin" }),
				expect.objectContaining({ name: "session", source: "builtin" }),
				expect.objectContaining({ name: "team", source: "builtin" }),
			]),
		);
		expect(catalog.filter(({ name }) => excludedCommands.includes(name))).toEqual([]);
		const slashNames = (await commands.complete("/")).map(item => item.value.trim());
		for (const name of excludedCommands) expect(slashNames).not.toContain(`/${name}`);
		expect(slashNames).toEqual(
			expect.arrayContaining(["/dt", "/generate-dt-files", "/generate-dt-dir", "/incremental-dt"]),
		);
		expect((await commands.complete("/eff")).map(item => item.value.trim())).toEqual(["/effort"]);
		expect((await commands.complete("/models")).map(item => item.value.trim())).toContain("/models");
		expect((await commands.complete("/session in")).map(item => item.value.trim())).toEqual(["/session info"]);
		expect((await commands.complete("/plugin li")).map(item => item.label)).toEqual(["list"]);

		const effortLabels = async (prefix = "") =>
			(await commands.complete(`/effort ${prefix}`)).map(item => item.label);
		const first = await effortLabels();
		expect(first).toContain("xhigh");
		expect(first).not.toContain("max");
		expect(await effortLabels("xh")).toEqual(["xhigh"]);
		expect(session.configuredThinkingLevel()).toBe(Effort.Low);
		await session.setModel(reasoningModel("claude-sonnet-4-6"));
		const afterSwitch = session.configuredThinkingLevel();
		const second = await effortLabels();
		expect(second).not.toContain("xhigh");
		expect(second).toContain("high");
		expect(await effortLabels("xh")).toEqual([]);
		expect(session.configuredThinkingLevel()).toBe(afterSwitch);
		expect(calls).toHaveLength(0);
		expect(session.agent.state.messages).toEqual([]);
	});

	it("omits terminal-only MCP operations and their server names from SDK completion", async () => {
		await using kit = new LeanSessionKit("@pi-sdk-slash-mcp-completion-");
		const restoreMcpConfig = await isolateMcpConfig(kit);
		try {
			const cwd = kit.dir.join("project");
			await Bun.write(
				getMCPConfigPath("project", cwd),
				JSON.stringify({ mcpServers: { sdk_completion: { command: process.execPath, args: [] } } }),
			);
			const commands = await createSessionCommands(await kit.start({ cwd }));
			const subcommands = commands.getAvailableCommands().find(command => command.name === "mcp")!.subcommands!;
			for (const verb of ["reconnect", "unauth", "notifications"]) {
				expect(subcommands.some(command => command.name === verb)).toBe(false);
				expect(await commands.complete(`/mcp ${verb}`)).toEqual([]);
				expect(await commands.complete(`/mcp ${verb} sdk_`)).toEqual([]);
			}
			expect((await commands.complete("/mcp test sdk_")).map(item => item.label)).toEqual(["sdk_completion"]);
		} finally {
			restoreMcpConfig();
		}
	});

	it("reloads the SDK session's owned MCP tools and rejects reload with MCP disabled", async () => {
		await using kit = new LeanSessionKit("@pi-sdk-slash-mcp-", { keys: ["anthropic"] });
		const cwd = kit.dir.join("project");
		const config = getMCPConfigPath("project", cwd);
		const fixture = path.join(import.meta.dir, "fixtures", "readiness-mcp.ts");
		const writeServer = (marker: string) =>
			Bun.write(
				config,
				JSON.stringify({
					mcpServers: {
						sdk_reload: { type: "stdio", command: process.execPath, args: [fixture], env: { SRV_NAME: marker } },
					},
				}),
			);
		const restoreMcpConfig = await isolateMcpConfig(kit);
		try {
			await writeServer("before");
			const { session, mcpManager } = await kit.create({
				cwd,
				enableMCP: true,
				settings: Settings.isolated({
					"mcp.shared": false,
					"mcp.allowedServers": ["sdk_reload"],
					"mcp.startupTimeoutMs": 0,
				}),
			});
			const commands = await createSessionCommands(session, { mcpManager });
			const catalog = () => commands.getAvailableCommands().find(command => command.name === "mcp")!.subcommands!;
			expect(catalog().map(command => command.name)).toContain("reload");
			expect((await commands.complete("/mcp rel")).map(item => item.label)).toEqual(["reload"]);
			const tools = () => session.getAllToolNames();
			expect(tools()).toContain("mcp__sdk_reload_before_marker");
			await writeServer("after");
			expect(await commands.submit("/mcp reload")).toEqual({
				agentInvoked: false,
				output: ["MCP runtime reloaded."],
			});
			expect(tools()).toContain("mcp__sdk_reload_after_marker");
			expect(tools()).not.toContain("mcp__sdk_reload_before_marker");

			const disabled = await createSessionCommands(await kit.start());
			expect(
				disabled.getAvailableCommands().find(command => command.name === "mcp")?.subcommands,
			).not.toContainEqual(expect.objectContaining({ name: "reload" }));
			expect(await disabled.complete("/mcp rel")).toEqual([]);
			expect(await disabled.submit("/mcp reload")).toEqual({
				agentInvoked: false,
				output: ["MCP reload is unavailable in this session."],
				failed: true,
			});
		} finally {
			restoreMcpConfig();
		}
	});

	it.each([
		{ streamingBehavior: "steer", alreadyStreaming: true },
		{ streamingBehavior: "followUp", alreadyStreaming: true },
		{ streamingBehavior: "aside", alreadyStreaming: true },
		{ streamingBehavior: "steer", alreadyStreaming: false },
	] as const)(
		"does not queue a superseded skill after attachment preparation ($streamingBehavior; already streaming: $alreadyStreaming)",
		async ({ streamingBehavior, alreadyStreaming }) => {
			await using kit = new LeanSessionKit("@pi-sdk-slash-stale-skill-", { keys: ["anthropic"] });
			const cwd = kit.dir.path();
			await writeSkill(cwd, "superseded", "Use the superseded instructions.");
			const { session } = await startSession(kit, {
				cwd,
				skills: undefined,
				settings: Settings.isolated({
					"skills.enableSkillCommands": true,
					"skills.includeSkills": ["superseded"],
				}),
			});
			const running = Promise.withResolvers<void>();
			const finishTurn = Promise.withResolvers<void>();
			session.agent.streamFn = createMockModel({
				handler: async () => {
					running.resolve();
					await finishTurn.promise;
					return { content: ["Done"] };
				},
			}).stream;
			const preparing = Promise.withResolvers<void>();
			const finishPreparation = Promise.withResolvers<void>();
			const normalize = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
				if (images?.length) {
					preparing.resolve();
					await finishPreparation.promise;
				}
				return images;
			});
			const commands = await createSessionCommands(session);
			let initial = alreadyStreaming ? session.prompt("Keep generating.") : undefined;
			let current = true;
			let admitted = false;
			let queued = false;
			try {
				if (initial) await running.promise;
				const submission = commands.submit("/skill:superseded", {
					images: [{ type: "image", mimeType: "image/png", data: "AAAA" }],
					streamingBehavior,
					isStillCurrent: () => current,
					onPromptAdmitted: () => {
						admitted = true;
					},
					onPromptQueued: () => {
						queued = true;
					},
				});
				await Promise.race([
					preparing.promise,
					submission.then(() => {
						throw new Error("Skill returned before preparing the attachment");
					}),
				]);
				if (!initial) {
					initial = session.prompt("Keep generating.");
					await running.promise;
				}
				current = false;
				finishPreparation.resolve();
				expect(await submission).toEqual({ agentInvoked: false, output: [] });
				expect({ admitted, queued }).toEqual({ admitted: false, queued: false });
				expect(session.getQueuedMessages()).toMatchObject({ steering: [], followUp: [] });
			} finally {
				finishPreparation.resolve();
				finishTurn.resolve();
				await initial;
				normalize.mockRestore();
			}
			await session.waitForIdle();
			expect(skillInvocations(session)).toEqual([]);
		},
	);

	it("consumes local commands but submits transformed or ordinary prompts once; direct prompt stays literal", async () => {
		await using kit = new LeanSessionKit("@pi-sdk-slash-dispatch-", { keys: ["anthropic"] });
		const { session, calls } = await startSession(kit);
		const commands = await createSessionCommands(session);
		const local = await commands.submit("/effort high");
		expect(local.agentInvoked).toBe(false);
		expect(local.output.join("\n")).toContain("high");
		expect(session.configuredThinkingLevel()).toBe(Effort.High);
		expect(session.agent.state.messages).toEqual([]);
		expect(calls).toHaveLength(0);

		const task = "Count the outgoing messages.";
		const transformed = `/jchime ${task}`;
		expect((await commands.submit(transformed)).agentInvoked).toBe(true);
		expect(calls).toHaveLength(1);
		const taskMessages = userTexts(calls[0]!.context.messages).filter(text => text.includes(task));
		expect(taskMessages).toHaveLength(1);
		expect(taskMessages[0]).not.toBe(transformed);
		expect(taskMessages[0]).not.toBe(task);
		expect(userTexts(calls[0]!.context.messages)).not.toContain("/effort high");

		const ordinary = "An ordinary host message.";
		expect((await commands.submit(ordinary)).agentInvoked).toBe(true);
		expect(calls).toHaveLength(2);
		expect(userTexts(calls[1]!.context.messages).filter(text => text === ordinary)).toEqual([ordinary]);
		const literal = "/effort xhigh";
		await session.prompt(literal);
		expect(calls).toHaveLength(3);
		expect(userTexts(calls[2]!.context.messages)).toContain(literal);
		expect(session.configuredThinkingLevel()).toBe(Effort.High);

		const developerTest = "/generate-dt-files src/example.ts";
		expect((await commands.submit(developerTest)).agentInvoked).toBe(true);
		expect(calls).toHaveLength(4);
		const testPrompt = userTexts(calls[3]!.context.messages).at(-1);
		expect(testPrompt).toContain("src/example.ts");
		expect(testPrompt).toContain("developer-test-agent");
		expect(testPrompt).not.toBe(developerTest);
	});

	it("republishes edited task agents to an existing tool after SDK /reload-plugins", async () => {
		await using kit = new LeanSessionKit("@pi-sdk-slash-reload-agents-", { keys: ["anthropic"] });
		const cwd = kit.dir.path();
		const agentFile = path.join(cwd, ".omp", "agents", "reload-agent.md");
		const agent = (description: string) =>
			`---\nname: reload-agent\ndescription: ${description}\n---\nReload agent.\n`;
		await Bun.write(agentFile, agent("VERSION_ONE"));

		const { session } = await startSession(kit, { cwd });
		const commands = await createSessionCommands(session);
		const taskTool = await TaskTool.create({
			cwd,
			hasUI: false,
			settings: session.settings,
			effectiveExtensionRoots: () => session.effectiveExtensionRoots,
			getSessionFile: () => session.sessionFile ?? null,
			getSessionSpawns: () => "*",
		} as unknown as ToolSession);
		expect(taskTool.description).toContain("VERSION_ONE");

		await Bun.write(agentFile, agent("VERSION_TWO"));
		await commands.submit("/reload-plugins");

		expect(taskTool.description).toContain("VERSION_TWO");
		expect(taskTool.description).not.toContain("VERSION_ONE");
	});

	it("isolates A1, A2 and B command output, skill bodies and cwd in one process", async () => {
		await using kit = new LeanSessionKit("@pi-sdk-slash-projects-", { keys: ["anthropic"] });
		const cwdA = kit.dir.join("project-a");
		const cwdB = kit.dir.join("project-b");
		const bodyA = "Inspect the Alpha artifact (alpha-canary).";
		const bodyB = "Inspect the Beta artifact (beta-canary).";
		const [inspectA, inspectB] = await Promise.all([
			writeSkill(cwdA, "sdk-parity-inspect", bodyA),
			writeSkill(cwdB, "sdk-parity-inspect", bodyB),
			writeSkill(cwdA, "sdk-parity-alpha", "Read the Alpha changelog."),
			writeSkill(cwdB, "sdk-parity-beta", "Read the Beta changelog."),
		]);
		const processCwd = process.cwd();
		try {
			async function open(cwd: string, enable: boolean) {
				const result = await startSession(kit, {
					cwd,
					skills: undefined,
					settings: Settings.isolated({
						"skills.enableSkillCommands": enable,
						"skills.enablePiUser": false,
						"skills.enableAgentsUser": false,
						"skills.includeSkills": ["sdk-parity-*"],
					}),
				});
				return { ...result, commands: await createSessionCommands(result.session), cwd };
			}
			const [a1, a2, b] = await Promise.all([open(cwdA, true), open(cwdA, false), open(cwdB, true)]);
			const fixtures = [a1, a2, b];
			const names = [["sdk-parity-alpha", "sdk-parity-inspect"], [], ["sdk-parity-beta", "sdk-parity-inspect"]];
			await Promise.all(
				fixtures.map(async ({ commands }, index) => {
					const catalog = commands.getAvailableCommands().filter(({ source }) => source === "skill");
					expect(catalog.map(({ name }) => name).sort()).toEqual(names[index]!.map(name => `skill:${name}`));
					const completions = await commands.complete("/skill:");
					expect(completions.map(item => item.value.trim()).sort()).toEqual(
						names[index]!.map(name => `/skill:${name}`),
					);
				}),
			);

			const [changed, ...info] = await Promise.all([
				a1.commands.submit("/effort high"),
				...fixtures.map(({ commands }) => commands.submit("/session info")),
			]);
			expect(changed.agentInvoked).toBe(false);
			expect(changed.output.join("\n")).toContain("high");
			expect(fixtures.map(({ session }) => session.configuredThinkingLevel())).toEqual([
				Effort.High,
				Effort.Low,
				Effort.Low,
			]);
			for (const [index, { session, cwd, calls }] of fixtures.entries()) {
				const reply = info[index]!;
				const output = reply.output.join("\n");
				expect(reply.agentInvoked).toBe(false);
				expect(output).toContain(`Session: ${session.sessionId}`);
				expect(output).toContain(`CWD: ${cwd}`);
				for (const other of fixtures) {
					if (other.session !== session) expect(output).not.toContain(other.session.sessionId);
				}
				expect(output).not.toContain("Thinking set to");
				expect(calls).toHaveLength(0);
			}

			const inputs = ["alpha  with spaces", "plain disabled request", "beta --flag"];
			const submitted = inputs.map(args => `/skill:sdk-parity-inspect ${args}`);
			const replies = await Promise.all(fixtures.map(({ commands }, index) => commands.submit(submitted[index]!)));
			expect(replies.map(({ agentInvoked }) => agentInvoked)).toEqual([true, true, true]);
			for (const fixture of fixtures) expect(fixture.calls).toHaveLength(1);
			for (const [fixture, args, body, foreignBody, skillPath] of [
				[a1, inputs[0]!, bodyA, bodyB, inspectA],
				[b, inputs[2]!, bodyB, bodyA, inspectB],
			] as const) {
				const texts = userTexts(fixture.calls[0]!.context.messages);
				const delivered = texts.filter(text => text.includes(args));
				expect(delivered).toHaveLength(1);
				expect(delivered[0]).toContain(body);
				expect(texts.join("\n")).not.toContain(foreignBody);
				expect(texts).not.toContain(`/skill:sdk-parity-inspect ${args}`);
				expect(skillInvocations(fixture.session)).toEqual([
					expect.objectContaining({
						attribution: "user",
						details: expect.objectContaining({ name: "sdk-parity-inspect", path: skillPath, args }),
					}),
				]);
			}
			expect(userTexts(a2.calls[0]!.context.messages)).toContain(submitted[1]!);
			expect(userTexts(a2.calls[0]!.context.messages).join("\n")).not.toContain(bodyA);
			expect(skillInvocations(a2.session)).toEqual([]);

			await Promise.all(
				fixtures.map(async ({ commands, calls, session, cwd }, index) => {
					const name = directoryCommands[index]!;
					expect(await commands.complete(`/${name} `)).toEqual([]);
					const text = `/${name} ${name === "move" ? "../project-b" : "sdk-must-not-create"}`;
					expect((await commands.submit(text)).agentInvoked).toBe(true);
					expect(calls).toHaveLength(2);
					expect(userTexts(calls[1]!.context.messages)).toContain(text);
					expect(session.sessionManager.getCwd()).toBe(cwd);
				}),
			);
			expect(process.cwd()).toBe(processCwd);
		} finally {
			if (process.cwd() !== processCwd) process.chdir(processCwd);
		}
	});

	it("rejects unavailable Team input without losing the task or prompting the model", async () => {
		await using kit = new LeanSessionKit("@pi-sdk-slash-team-unavailable-", { keys: ["anthropic"] });
		const { session, calls } = await startSession(kit, { toolNames: ["read"], restrictToolNames: true });
		const commands = await createSessionCommands(session);
		const task = "Inspect the entrypoint.\nKeep the output short.";
		const input = `/team ${task}`;
		expect(commands.getAvailableCommands().some(({ name }) => name === "team")).toBe(false);
		expect(await commands.complete("/te")).not.toContainEqual(expect.objectContaining({ label: "team" }));
		expect(await commands.submit(input, { isStillCurrent: () => false })).toEqual({
			agentInvoked: false,
			output: [],
		});

		const result = await commands.submit(input, { isStillCurrent: () => true });
		expect(result).toMatchObject({ agentInvoked: false, failed: true });
		expect(result.output.join("\n")).toContain("unavailable");
		expect(result.output.join("\n")).toContain(input);
		expect(session.getVibeModeState()).toBeUndefined();
		expect(session.agent.state.messages).toEqual([]);
		expect(calls).toHaveLength(0);

		expect((await commands.submit(task)).agentInvoked).toBe(true);
		expect(calls).toHaveLength(1);
		expect(userTexts(calls[0]!.context.messages)).toEqual([task]);
	});

	it("applies Team before the first task, restores on switch and reopen, and exits idle without confirming", async () => {
		await using kit = new LeanSessionKit("@pi-sdk-slash-team-", { keys: ["anthropic"] });
		const cwd = kit.dir.path();
		const sessionDir = kit.dir.join("sessions");
		const options = { toolNames: ["read", "bash"] };
		const { session, calls } = await startSession(kit, {
			...options,
			sessionManager: SessionManager.create(cwd, sessionDir),
		});
		let confirmations = 0;
		const commands = await createSessionCommands(session, {
			confirmTeamExit: async () => {
				confirmations++;
				return false;
			},
		});
		const ordinaryTools = session.getActiveToolNames().sort();
		expect(ordinaryTools).toContain("bash");
		expect((await commands.submit("/team")).agentInvoked).toBe(false);
		expect(session.getVibeModeState()).toMatchObject({ enabled: true, workModeId: "team" });
		expect(calls).toHaveLength(0);
		expect((await commands.submit("/team")).agentInvoked).toBe(false);
		expect(session.getVibeModeState()).toBeUndefined();
		expect(session.getActiveToolNames().sort()).toEqual(ordinaryTools);
		expect(confirmations).toBe(0);

		const task = "Inspect the project entrypoint.";
		const input = `/team ${task}`;
		expect(await commands.submit(input, { isStillCurrent: () => false })).toEqual({
			agentInvoked: false,
			output: [],
		});
		expect(session.getVibeModeState()).toBeUndefined();
		expect(calls).toHaveLength(0);

		expect((await commands.submit(input, { isStillCurrent: () => true })).agentInvoked).toBe(true);
		await session.waitForIdle();
		expect(calls).toHaveLength(1);
		const context = calls[0]!.context;
		expect(userTexts(context.messages).filter(text => text.includes(task))).toEqual([task]);
		const sentTools = context.tools?.map(tool => tool.name) ?? [];
		expect(sentTools).toContain("vibe_spawn");
		expect(sentTools).not.toContain("bash");
		expect(context.messages).toContainEqual(
			expect.objectContaining({
				role: "developer",
				content: expect.arrayContaining([
					expect.objectContaining({ type: "text", text: expect.stringContaining(WORK_MODES.team.prompt.trim()) }),
				]),
			}),
		);
		await session.sessionManager.ensureOnDisk();
		const teamFile = session.sessionFile!;
		expect(session.sessionManager.buildSessionContext()).toMatchObject({
			mode: "vibe",
			modeData: { workModeId: "team" },
		});

		const ordinary = SessionManager.create(cwd, sessionDir);
		await ordinary.ensureOnDisk();
		const ordinaryFile = ordinary.getSessionFile()!;
		await ordinary.close();
		expect(await session.switchSession(ordinaryFile)).toBe(true);
		expect(session.getVibeModeState()).toBeUndefined();
		expect(session.getActiveToolNames()).not.toContain("vibe_spawn");
		expect(await session.switchSession(teamFile)).toBe(true);
		expect(session.getVibeModeState()).toMatchObject({ enabled: true, workModeId: "team" });
		expect(session.getActiveToolNames()).toContain("vibe_spawn");
		await session.waitForIdle();
		expect(calls).toHaveLength(1);
		await session.dispose();

		const reopened = await startSession(kit, {
			...options,
			sessionManager: await SessionManager.open(teamFile, sessionDir),
		});
		const restoredCommands = await createSessionCommands(reopened.session);
		expect(reopened.session.getVibeModeState()).toMatchObject({ enabled: true, workModeId: "team" });
		expect(reopened.session.getActiveToolNames()).toContain("vibe_spawn");
		await reopened.session.waitForIdle();
		expect(reopened.calls).toHaveLength(0);
		expect((await restoredCommands.submit("/team")).agentInvoked).toBe(false);
		expect(reopened.session.getVibeModeState()).toBeUndefined();
		expect(reopened.session.getActiveToolNames().sort()).toEqual(ordinaryTools);
		expect(reopened.calls).toHaveLength(0);
	});

	it("confirms active Team exit in the owning session and ignores late replies after reentry, switch or close", async () => {
		await using kit = new LeanSessionKit("@pi-sdk-slash-team-confirm-", { keys: ["anthropic"] });
		const registry = VibeSessionRegistry.global();
		const workerId = "sdk-acceptance-worker";
		const projectA = kit.dir.join("project-a");
		const projectB = kit.dir.join("project-b");
		await Promise.all([fs.mkdir(projectA), fs.mkdir(projectB)]);
		const sharedSessionId = crypto.randomUUID();
		const [a1, a2, b] = await Promise.all(
			[projectA, projectA, projectB].map(async cwd => {
				const sessionManager = SessionManager.inMemory(
					cwd,
					undefined,
					cwd === projectA ? { sessionId: sharedSessionId } : undefined,
				);
				const { session, calls } = await startSession(kit, { cwd, sessionManager, toolNames: ["read", "bash"] });
				return { session, calls, ordinaryTools: session.getActiveToolNames().toSorted() };
			}),
		);
		for (const { session } of [a1, a2]) {
			expect(session.sessionId).toBe(sharedSessionId);
			expect(session.sessionManager.getSessionFile()).toBeUndefined();
		}

		type Work = { job: AsyncJob; screens: () => VibeScreenSnapshot[] };

		async function startWork({ session }: typeof a1): Promise<Work> {
			const parent = {
				cwd: session.sessionManager.getCwd(),
				settings: session.settings,
				hasUI: false,
				getAgentId: () => session.getAgentId() ?? null,
				getSessionId: () => session.sessionId,
				getSessionFile: () => session.sessionFile ?? null,
				getAgentSession: () => session,
				getSessionSpawns: () => null,
			};
			const scope = registry.ownerScope({
				...parent,
				getAgentSession: undefined,
				parentSessionKey: session.instanceKey,
			});
			const manager = session.asyncJobManager!;
			const jobId = manager.register(
				"task",
				"Team acceptance worker",
				async ({ signal }) => {
					const stopped = Promise.withResolvers<string>();
					signal.addEventListener("abort", () => stopped.resolve("stopped"), { once: true });
					return stopped.promise;
				},
				{ ownerId: scope.ownerId, foreground: true },
			);
			registry.registerRecordForTests({ id: workerId, ownerId: scope.ownerId, jobId }, scope);
			const queued = await registry.send(parent, { session: workerId, message: "Check the result next" });
			expect(queued.mode).toBe("queued");
			return { job: manager.getJob(jobId)!, screens: () => registry.screens(parent) };
		}

		function expectActive({ session }: typeof a1, work: Work) {
			expect(session.getVibeModeState()).toMatchObject({ enabled: true, workModeId: "team" });
			expect(session.getActiveToolNames()).toContain("vibe_spawn");
			expect(work.job.status).toBe("running");
			expect(work.screens()).toMatchObject([{ id: workerId, state: "running", queued: 1 }]);
		}

		async function duringConfirmation(session: AgentSession, act: () => Promise<void>) {
			const opened = Promise.withResolvers<void>();
			const answer = Promise.withResolvers<boolean>();
			const commands = await createSessionCommands(session, {
				confirmTeamExit: request => {
					expect(request).toMatchObject({ defaultValue: false });
					expect(request.message).toMatch(/stop.*workers.*cancel.*queued/i);
					opened.resolve();
					return answer.promise;
				},
			});
			const pending = commands.submit("/team");
			try {
				expect(await Promise.race([opened.promise.then(() => "opened"), pending.then(() => "finished")])).toBe(
					"opened",
				);
				await act();
			} finally {
				answer.resolve(true);
				await pending;
			}
			expect(await pending).toMatchObject({ agentInvoked: false, output: [] });
		}

		const [a1Commands, a2Commands, bCommands] = await Promise.all(
			[a1, a2, b].map(({ session }) => createSessionCommands(session)),
		);
		await Promise.all([a1Commands, a2Commands, bCommands].map(commands => commands!.submit("/team")));
		const [a1Work, a2Work, bWork] = await Promise.all([a1, a2, b].map(startWork));
		await a1Commands!.submit("/team"); // No confirmation channel.
		expectActive(a1, a1Work!);
		const elsewhere = SessionManager.create(
			projectB,
			kit.dir.join("sessions"),
			a1.session.sessionManager.getStorage(),
		);
		elsewhere.appendMessage({ role: "user", content: "Conversation from project B", timestamp: 1 });
		await elsewhere.ensureOnDisk();
		const elsewhereFile = elsewhere.getSessionFile()!;
		await elsewhere.close();
		let rejectedProject = false;
		expect(
			await a1.session.switchSession(elsewhereFile, {
				onCwdChange: async targetCwd => {
					rejectedProject = targetCwd === projectB;
					return false;
				},
			}),
		).toBe(false);
		expect(rejectedProject).toBe(true);
		expect(a1.session.sessionId).toBe(sharedSessionId);
		expectActive(a1, a1Work!);
		expectActive(a2, a2Work!);
		expectActive(b, bWork!);
		for (const decision of [false, undefined]) {
			let asked = false;
			const commands = await createSessionCommands(a1.session, {
				confirmTeamExit: () => {
					asked = true;
					return decision;
				},
			});
			await commands.submit("/team");
			expect(asked).toBe(true);
			expectActive(a1, a1Work!);
		}

		let replacement!: Work;
		await duringConfirmation(a1.session, async () => {
			const confirmed = await createSessionCommands(a1.session, { confirmTeamExit: () => true });
			await confirmed.submit("/team");
			expect(a1.session.getVibeModeState()).toBeUndefined();
			expect(a1.session.getActiveToolNames().toSorted()).toEqual(a1.ordinaryTools);
			expect(a1Work!.job.status).toBe("cancelled");
			expect(a1Work!.screens()).toMatchObject([{ id: workerId, state: "dead", queued: 0 }]);
			expectActive(a2, a2Work!);
			expectActive(b, bWork!);

			await a1Commands!.submit("/team");
			replacement = await startWork(a1);
		});
		expectActive(a1, replacement);

		let switched!: Work;
		await duringConfirmation(a1.session, async () => {
			const previousSessionId = a1.session.sessionId;
			expect(await a1.session.newSession()).toBe(true);
			expect(a1.session.sessionId).not.toBe(previousSessionId);
			expect(a1.session.getVibeModeState()).toBeUndefined();
			expect(replacement.job.status).toBe("cancelled");
			await a1Commands!.submit("/team");
			switched = await startWork(a1);
		});
		expectActive(a1, switched);
		expectActive(a2, a2Work!);
		expectActive(b, bWork!);

		await duringConfirmation(a2.session, () => a2.session.dispose());
		expect(a2.session.isDisposed).toBe(true);
		expect(a2Work!.job.status).toBe("cancelled");
		expectActive(a1, switched);
		expectActive(b, bWork!);
		for (const { calls } of [a1, a2, b]) expect(calls).toHaveLength(0);
	});
});
