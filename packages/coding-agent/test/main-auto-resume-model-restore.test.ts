import { describe, expect, setDefaultTimeout, test } from "bun:test";
import * as path from "node:path";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { Terminal as VirtualTerminal } from "@oh-my-pi/pi-utils/vterm";

setDefaultTimeout(30_000);

const sourceDir = path.resolve(import.meta.dir, "../src");
const FRESH_MODEL = {
	id: "fresh",
	name: "Fresh",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 131072,
	maxTokens: 1024,
};

/** Child-process env confined to a fixture HOME; the test runtime flag keeps it off the OS keychain. */
function fixtureEnv(home: string, extra: Record<string, string | undefined> = {}) {
	return {
		PATH: process.env.PATH,
		HOME: home,
		USERPROFILE: home,
		PI_CODING_AGENT_DIR: path.join(home, ".omp", "agent"),
		TZ: "Asia/Tokyo",
		PI_TEST_RUNTIME: "1",
		...extra,
	};
}

type Scenario =
	| "auto"
	| "auto-company"
	| "rpc-company"
	| "setup-company"
	| "continue"
	| "resume"
	| "rpc-resume"
	| "headless"
	| "restorable"
	| "override"
	| "unrelated-error"
	| "expired-deadline"
	| "fork-model-offline"
	| "fork-company"
	| "fork-company-explicit";
interface Observation {
	error?: { name: string; message: string };
	startupAttempts: number;
	providerRequests?: number;
	agentError?: unknown;
	session?: { id: string; model?: string; messages: unknown[]; cacheKey?: string };
	forkPolicy?: {
		modelOffline: boolean;
		eager: string;
		roles: Record<string, string | undefined>;
		startupThinking?: string;
		efforts: Record<string, string | undefined>;
		context?: number;
		credentialReused?: boolean;
	};
	/** Protocol frames the launch wrote to stdout, besides the fixture's observation line. */
	notices: unknown[];
	stderr: string;
}

/** Run real CLI/SDK startup in a process whose config, leases and registries cannot escape the fixture. */
async function runScenario(scenario: Scenario): Promise<Observation> {
	using temp = TempDir.createSync("omp-auto-resume-model-");
	const extension = temp.join("provider.ts");
	const claudeDir = temp.join("claude");
	const companyRestore = scenario === "auto-company" || scenario === "rpc-company" || scenario === "setup-company";
	await Bun.write(
		extension,
		`export default pi => pi.registerProvider("resume-fixture", {
			baseUrl: process.env.OMP_TEST_BASE_URL, api: "openai-completions", apiKey: "fixture-only",
			models: [${JSON.stringify(FRESH_MODEL)}]
		});`,
	);
	const script = `
		const scenario = ${JSON.stringify(scenario)};
		const companyRestore = ${companyRestore};
		import { parseArgs } from ${JSON.stringify(path.join(sourceDir, "cli/args.ts"))};
		import { runOnboardingSetup } from ${JSON.stringify(path.join(sourceDir, "commands/setup.ts"))};
		import { runRootCommand } from ${JSON.stringify(path.join(sourceDir, "main.ts"))};
		import { createAgentSession, SessionModelRestoreError } from ${JSON.stringify(path.join(sourceDir, "sdk.ts"))};
		import { Settings } from ${JSON.stringify(path.join(sourceDir, "config/settings.ts"))};
		import { cfgOffline } from ${JSON.stringify(path.join(sourceDir, "config/auxiliary-model-policy.ts"))};
		import { resolveRoleChain } from ${JSON.stringify(path.join(sourceDir, "config/model-resolver.ts"))};
		import { providerRoleCandidatePool } from ${JSON.stringify(path.join(sourceDir, "config/model-roles.ts"))};
		import { cfgTaskEager } from ${JSON.stringify(path.join(sourceDir, "task/settings.ts"))};
		import { AuthStorage } from ${JSON.stringify(path.join(sourceDir, "session/auth-storage.ts"))};
		import { SessionManager } from ${JSON.stringify(path.join(sourceDir, "session/session-manager.ts"))};
		const cwd = process.cwd();
		const fork = scenario.startsWith("fork-");
		const company = scenario.startsWith("fork-company");
		const explicit = scenario === "fork-company-explicit";
		let providerRequests = 0;
		const providerServer = Bun.serve({
			hostname: "127.0.0.1", port: 0,
			fetch() {
				providerRequests++;
				const chunks = [
					{ id: "deadline-probe", choices: [{ index: 0, delta: { role: "assistant", content: "AFTER_DEADLINE_REPLY" }, finish_reason: null }] },
					{ id: "deadline-probe", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }
				];
				return new Response(chunks.map(chunk => "data: " + JSON.stringify(chunk) + "\\n\\n").join("") + "data: [DONE]\\n\\n",
					{ headers: { "Content-Type": "text/event-stream" } });
			}
		});
		process.env.OMP_TEST_BASE_URL = providerServer.url.origin + "/v1";
		const readClock = Date.now;
		const savedModel = companyRestore ? "company/Qwen3.8-27B"
			: scenario === "restorable" ? "resume-fixture/fresh" : "lost/missing";
		const stamp = "2026-10-22T09:00:00+09:00";
		const file = SessionManager.getDefaultSessionDir(cwd) + "/saved.jsonl";
		const rows = [
			{ type: "session", version: 3, id: "saved-session", timestamp: stamp, cwd,
				providerPromptCacheKey: "OLD_CACHE_KEY" },
			{ type: "model_change", id: "model", parentId: null, timestamp: stamp,
				model: savedModel, role: "temporary" },
			{ type: "thinking_level_change", id: "thinking", parentId: "model", timestamp: stamp,
				thinkingLevel: "high" },
			{ type: "message", id: "user", parentId: "thinking", timestamp: stamp,
				message: { role: "user", content: "OLD_PRIVATE_HISTORY", timestamp: Date.parse(stamp) } },
			{ type: "message", id: "assistant", parentId: "user", timestamp: stamp,
				message: { role: "assistant", content: [{ type: "text", text: "OLD_PRIVATE_REPLY" }],
					provider: savedModel.split("/")[0], model: savedModel.split("/")[1],
					api: companyRestore ? "anthropic-messages" : "openai-completions",
					stopReason: "stop", timestamp: Date.parse(stamp),
					usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } }
		];
		if (!fork) await Bun.write(file, rows.map(row => JSON.stringify(row)).join("\\n") + "\\n");
		const args = ["--no-title", "--no-skills", "--no-rules", "--no-lsp",
			"--no-prewalk", "--trusted-extension", ${JSON.stringify(extension)}];
		if (scenario === "continue") args.push("-c");
		if (scenario === "resume") args.push("--resume", file);
		if (scenario === "rpc-resume" || scenario === "rpc-company") args.push("--mode", "rpc", "--resume", file);
		if (scenario === "headless") args.push("-p", "Continue.");
		if (scenario === "override") args.push("--model", "resume-fixture/fresh");
		if (scenario === "expired-deadline") args.push("--max-time", "30");
		if (fork) args.push("--no-session");
		if (scenario === "fork-model-offline" || explicit) args.push("--offline");
		if (explicit) args.push("--model", "company/Qwen3.8-27B:low");
		const claudeSettings = ${JSON.stringify(path.join(claudeDir, "settings.json"))};
		const writeClaudeSettings = token => Bun.write(claudeSettings, JSON.stringify({
			env: {
				ANTHROPIC_BASE_URL: process.env.OMP_TEST_BASE_URL,
				ANTHROPIC_AUTH_TOKEN: token,
			},
		}));
		if (fork || companyRestore) await writeClaudeSettings(companyRestore ? "" : "fixture-token");
		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
		const settings = Settings.isolated({
			autoResume: !fork,
			modelRoles: explicit
				? { smol: "company/GLM-5.3-public", plan: "company/Deepseek-v4.1-Flash:low" }
				: company ? {} : { default: "resume-fixture/fresh" },
			...(explicit ? { "task.eager": "default" } : {}),
			retry: { enabled: false, modelFallback: false }, compaction: { enabled: false },
			marketplace: { autoUpdate: "off" }, telemetry: { otlpExportEnabled: false }
		});
		const authStorage = await AuthStorage.create(":memory:");
		const stop = new Error("fixture captured session before the mode runner");
		const observation = { startupAttempts: 0 };
		let manager;
		try {
			const deps = {
				settings, discoverAuthStorage: async () => authStorage,
				createAgentSession: async options => {
					observation.startupAttempts++;
					manager = options.sessionManager;
					if (scenario === "unrelated-error") throw new Error("UNRELATED_STARTUP_FAILURE");
					let result;
					try {
						result = await createAgentSession(fork ? { ...options, enableMCP: false } : options);
					} catch (error) {
						if (scenario === "expired-deadline" && error instanceof SessionModelRestoreError) {
							if (options.deadline === undefined) throw new Error("Fixture did not receive a startup deadline");
							// Make the launch budget expire during the failed restore, without sleeping.
							Date.now = () => options.deadline + 1;
						}
						throw error;
					}
					const session = result.session;
					try {
						if (scenario === "expired-deadline") {
							await session.agent.prompt("DEADLINE_PROBE");
							observation.agentError = session.agent.state.error ?? null;
						}
						observation.session = {
							id: session.sessionManager.getSessionId(),
							model: session.model && session.model.provider + "/" + session.model.id,
							messages: structuredClone(session.agent.state.messages),
							cacheKey: session.sessionManager.getHeader()?.providerPromptCacheKey
						};
						if (fork) {
							let credentialReused;
							if (company && session.model) {
								const before = await session.modelRegistry.getApiKey(session.model);
								await writeClaudeSettings("edited-token");
								const after = await session.modelRegistry.getApiKey(session.model);
								credentialReused = before === "fixture-token" && after === before;
							}
							const roles = ["default", "plan", "slow", "smol", "task", "vision", "advisor", "tiny", "commit"];
							observation.forkPolicy = {
								modelOffline: cfgOffline.get(settings),
								eager: cfgTaskEager.get(settings),
								roles: Object.fromEntries(roles.map(role => {
									if (!company) return [role, settings.getModelRole(role)];
									const pool = providerRoleCandidatePool(role, settings, session.modelRegistry, "company");
									const model = resolveRoleChain(role, settings, pool)[0]?.model;
									return [role, model && model.provider + "/" + model.id];
								})),
								startupThinking: session.configuredThinkingLevel(),
								efforts: Object.fromEntries(roles.map(role => [
									role, session.resolveRoleModelWithThinking(role).thinkingLevel,
								])),
								context: session.model?.contextWindow,
								credentialReused,
							};
						}
					} finally {
						Date.now = readClock;
						await session.dispose();
					}
					throw stop;
				}
			};
			if (scenario === "setup-company") {
				await runOnboardingSetup({
					stdinIsTTY: true, stdoutIsTTY: true,
					runRoot: (parsed, raw, setup) => runRootCommand(parsed, raw, { ...deps, ...setup }),
				});
			} else {
				await runRootCommand(parseArgs(args), args, deps);
			}
		} catch (error) {
			if (error !== stop) observation.error = { name: error.name, message: error.message };
		} finally {
			Date.now = readClock;
			await manager?.close();
			authStorage.close();
			providerServer.stop(true);
		}
		observation.providerRequests = providerRequests;
		console.log("OBSERVATION_17043:" + JSON.stringify(observation));
		process.exit(0);
	`;
	const proc = Bun.spawn([process.execPath, "--eval", script], {
		cwd: temp.path(),
		env: fixtureEnv(temp.join("home"), {
			TMPDIR: process.env.TMPDIR,
			TMP: process.env.TMP,
			TEMP: process.env.TEMP,
			SystemRoot: process.env.SystemRoot,
			WINDIR: process.env.WINDIR,
			CLAUDE_CONFIG_DIR: scenario.startsWith("fork-") || companyRestore ? claudeDir : undefined,
			OMP_OFFLINE: scenario.startsWith("fork-company") || companyRestore ? "1" : undefined,
			NO_COLOR: "1",
		}),
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		signal: AbortSignal.timeout(20_000),
	});
	try {
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		if (exitCode !== 0) throw new Error(`Startup fixture exited ${exitCode}: ${stderr}\n${stdout}`);
		const result = stdout.split("\n").find(line => line.startsWith("OBSERVATION_17043:"));
		if (!result) throw new Error(`Startup fixture produced no observation: ${stderr}\n${stdout}`);
		const notices = stdout
			.split("\n")
			.filter(line => line.startsWith("{"))
			.map(line => JSON.parse(line) as unknown)
			.filter(frame => isRecord(frame) && frame.type === "notice");
		return {
			...(JSON.parse(result.slice("OBSERVATION_17043:".length)) as Omit<Observation, "notices" | "stderr">),
			notices,
			stderr,
		};
	} finally {
		proc.kill();
		await proc.exited;
	}
}

describe("fork model and delegation startup", () => {
	test("fork regression: --offline alone leaves task delegation at the upstream default", async () => {
		const result = await runScenario("fork-model-offline");
		expect(result.error).toBeUndefined();
		expect(result.session?.model).toBe("resume-fixture/fresh");
		expect(result.forkPolicy).toMatchObject({ modelOffline: true, eager: "default" });
		expect(result.forkPolicy?.roles.task).not.toEqual(expect.stringMatching(/^company\//));
	});

	test("fork regression: intranet startup applies company roles and reuses the Claude credential snapshot", async () => {
		const result = await runScenario("fork-company");
		expect(result.error).toBeUndefined();
		expect(result.session?.model).toBe("company/Deepseek-v4.1-Flash");
		expect(result.forkPolicy).toMatchObject({
			modelOffline: false,
			eager: "default",
			startupThinking: "high",
			efforts: {
				plan: "xhigh",
				task: "high",
				slow: "xhigh",
				smol: "low",
				vision: "medium",
				advisor: "xhigh",
				tiny: "off",
				commit: "low",
			},
			context: 548_576,
			credentialReused: true,
			roles: {
				default: "company/Deepseek-v4.1-Flash",
				plan: "company/Deepseek-v4.1-Flash",
				slow: "company/GLM-5.3-public",
				smol: "company/Qwen3.8-27B",
				task: "company/Deepseek-v4.1-Flash",
				vision: "company/Qwen3.8-27B",
				advisor: "company/Qwen3.8-27B",
				tiny: "company/Qwen3.6-35B-A3B",
				commit: "company/Qwen3.6-35B-A3B",
			},
		});
	});

	test("fork regression: explicit intranet roles, model and delegation setting win with both offline switches", async () => {
		const result = await runScenario("fork-company-explicit");
		expect(result.error).toBeUndefined();
		expect(result.session?.model).toBe("company/Qwen3.8-27B");
		expect(result.forkPolicy).toMatchObject({
			modelOffline: true,
			eager: "default",
			startupThinking: "low",
			efforts: { plan: "low" },
			context: 262_144,
			roles: {
				// --model replaces the effective default without rewriting other role selections.
				default: "company/Qwen3.8-27B",
				smol: "company/GLM-5.3-public",
				plan: "company/Deepseek-v4.1-Flash",
			},
		});
	});
});

describe("implicit auto-resume model restoration", () => {
	test("starts clean on the preloaded extension default without inheriting history or cache identity", async () => {
		const result = await runScenario("auto");
		expect(result.error).toBeUndefined();
		expect(result.session?.model).toBe("resume-fixture/fresh");
		expect(result.session?.id).not.toBe("saved-session");
		expect(JSON.stringify(result.session?.messages)).not.toContain("OLD_PRIVATE_HISTORY");
		expect(JSON.stringify(result.session?.messages)).not.toContain("OLD_PRIVATE_REPLY");
		expect(result.session?.cacheKey).not.toBe("OLD_CACHE_KEY");
	});

	test("fails implicit company resume without trying a new session when Claude credentials are unavailable", async () => {
		const result = await runScenario("auto-company");
		expect(result.error).toEqual({
			name: "SessionModelRestoreError",
			message:
				"Could not restore model company/Qwen3.8-27B: Company provider unavailable: " +
				"env.ANTHROPIC_AUTH_TOKEN is missing or invalid in Claude settings. Restart OMP after fixing Claude settings.",
		});
		expect(result.startupAttempts).toBe(1);
		expect(result.session).toBeUndefined();
	});

	test("uses a fresh session for manual setup when the saved company model cannot be restored", async () => {
		const result = await runScenario("setup-company");
		expect(result.error).toBeUndefined();
		expect(result.startupAttempts).toBe(1);
		expect(result.session?.id).toBeDefined();
		expect(result.session?.id).not.toBe("saved-session");
		expect(JSON.stringify(result.session?.messages)).not.toContain("OLD_PRIVATE_HISTORY");
	});

	test("reports the company credentials failure through the RPC notice without an early stderr warning", async () => {
		const result = await runScenario("rpc-company");
		expect(result.error?.name).toBe("SessionModelRestoreError");
		expect(result.error?.message).toContain("env.ANTHROPIC_AUTH_TOKEN is missing or invalid");
		expect(result.session).toBeUndefined();
		expect(result.stderr).not.toContain("env.ANTHROPIC_AUTH_TOKEN");
		expect(result.notices).toEqual([
			{ type: "notice", level: "error", message: result.error?.message, source: "session-model-restore" },
		]);
	});

	test.each(["continue", "resume", "headless"] as const)("keeps %s restoration fail-closed", async scenario => {
		const result = await runScenario(scenario);
		expect(result.error?.name).toBe("SessionModelRestoreError");
		expect(result.session).toBeUndefined();
		expect(result.notices).toEqual([]);
	});

	test("tells an RPC host why a fail-closed startup resume exits before ready", async () => {
		const result = await runScenario("rpc-resume");
		expect(result.error?.name).toBe("SessionModelRestoreError");
		expect(result.session).toBeUndefined();
		expect(result.notices).toEqual([
			{
				type: "notice",
				level: "error",
				message: "Could not restore model lost/missing",
				source: "session-model-restore",
			},
		]);
	});

	test.each(["restorable", "override"] as const)(
		"preserves the selected transcript for %s restoration",
		async scenario => {
			const result = await runScenario(scenario);
			expect(result.error).toBeUndefined();
			expect(result.session?.id).toBe("saved-session");
			expect(result.session?.model).toBe("resume-fixture/fresh");
			expect(JSON.stringify(result.session?.messages)).toContain("OLD_PRIVATE_HISTORY");
		},
	);

	test("does not dispatch a model request after the original launch deadline expired during restore", async () => {
		const result = await runScenario("expired-deadline");
		expect(result.error).toBeUndefined();
		expect(result.agentError).toBeNull();
		expect(JSON.stringify(result.session?.messages)).toContain("DEADLINE_PROBE");
		expect(result.providerRequests).toBe(0);
	});

	test("does not treat unrelated startup errors as permission to start fresh", async () => {
		const result = await runScenario("unrelated-error");
		expect(result.error).toEqual({ name: "Error", message: "UNRELATED_STARTUP_FAILURE" });
		expect(result.session).toBeUndefined();
	});

	test.skipIf(process.platform === "win32")(
		"keeps saved model controls and oversized names out of the startup terminal",
		async () => {
			using temp = TempDir.createSync("omp-auto-resume-warning-");
			const env = fixtureEnv(temp.join("home"), {
				TERM: "xterm-256color",
				OMP_TUI_NATIVE: "0",
				PI_TUI_NATIVE: "0",
				AWS_EC2_METADATA_DISABLED: "true",
			});
			const agentDir = env.PI_CODING_AGENT_DIR;
			await Bun.write(
				path.join(agentDir, "config.yml"),
				JSON.stringify({
					autoResume: true,
					modelRoles: { default: "warning-fixture/fresh" },
					retry: { enabled: false, modelFallback: false },
					compaction: { enabled: false },
					startup: { showSplash: false, setupWizard: false, changelogMode: "hidden" },
					marketplace: { autoUpdate: "off" },
					telemetry: { otlpExportEnabled: false },
				}),
			);
			await Bun.write(
				path.join(agentDir, "models.yml"),
				JSON.stringify({
					providers: {
						"warning-fixture": {
							baseUrl: "http://127.0.0.1:1/v1",
							api: "openai-completions",
							auth: "none",
							models: [FRESH_MODEL],
						},
					},
				}),
			);
			const selector =
				"lost/visible-\x1b[2J\x1b]0;UNTRUSTED_MODEL_TITLE\x07\x1bPUNTRUSTED_MODEL_DCS\x1b\\\r\n\t\x85\x9b2J" +
				"long-model-".repeat(50) +
				"UNTRUSTED_MODEL_TAIL";
			const prepare = Bun.spawn(
				[
					process.execPath,
					"--eval",
					`
						import { SessionManager } from ${JSON.stringify(path.join(sourceDir, "session/session-manager.ts"))};
						const cwd = process.cwd();
						const timestamp = "2026-10-27T00:00:00+09:00";
						const rows = [
							{ type: "session", version: 3, id: "saved-warning", timestamp, cwd },
							{ type: "model_change", id: "model", parentId: null, timestamp, model: ${JSON.stringify(selector)} },
							{ type: "message", id: "user", parentId: "model", timestamp,
								message: { role: "user", content: "OLD_WARNING_HISTORY", timestamp: Date.parse(timestamp) } }
						];
						await Bun.write(SessionManager.getDefaultSessionDir(cwd) + "/saved.jsonl",
							rows.map(row => JSON.stringify(row)).join("\\n") + "\\n");
					`,
				],
				{ cwd: temp.path(), env, stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(10_000) },
			);
			const [prepared, preparationError] = await Promise.all([prepare.exited, new Response(prepare.stderr).text()]);
			if (prepared !== 0) throw new Error(`Could not seed the saved session: ${preparationError}`);

			const screen = new VirtualTerminal({ cols: 160, rows: 50, scrollback: 100 });
			const warningSeen = Promise.withResolvers<void>();
			const closed = Promise.withResolvers<void>();
			const decoder = new TextDecoder();
			let output = "";
			let warningScreen = "";
			let screenWritten = Promise.resolve();
			await using terminal = new Bun.Terminal({
				cols: 160,
				rows: 50,
				data(_terminal, data) {
					output += decoder.decode(data, { stream: true });
					const written = Promise.withResolvers<void>();
					screenWritten = written.promise;
					screen.write(data, () => {
						const buffer = screen.buffer.active;
						const visible = Array.from({ length: buffer.length }, (_, row) =>
							buffer.getLine(row)?.translateToString(true).trim(),
						).join(" ");
						if (visible.includes("Started a new session without the saved history.")) {
							warningScreen = visible;
							warningSeen.resolve();
						}
						written.resolve();
					});
				},
				exit() {
					closed.resolve();
				},
			});
			const proc = Bun.spawn(
				[
					process.execPath,
					path.join(sourceDir, "cli.ts"),
					"--no-title",
					"--no-extensions",
					"--no-skills",
					"--no-rules",
					"--no-tools",
					"--no-lsp",
					"--no-prewalk",
				],
				{ cwd: temp.path(), env, terminal, signal: AbortSignal.timeout(20_000) },
			);
			try {
				await Promise.race([
					warningSeen.promise,
					proc.exited.then(code => {
						throw new Error(`CLI exited before painting the warning (exit ${code}): ${output}`);
					}),
				]);
				terminal.write("\x04");
				expect(await proc.exited).toBe(0);
				terminal.close();
				await closed.promise;
				await screenWritten;
				expect(output).not.toContain("\x1b]0;UNTRUSTED_MODEL_TITLE\x07");
				expect(output).not.toContain("\x1bPUNTRUSTED_MODEL_DCS\x1b\\");
				expect(output).not.toContain("\x9b");
				expect(output).not.toContain("UNTRUSTED_MODEL_TAIL");
				expect(warningScreen).toContain("Could not restore model lost/visible-");
				expect(warningScreen).not.toContain("OLD_WARNING_HISTORY");
			} finally {
				if (proc.exitCode === null) proc.kill();
				await proc.exited;
				terminal.close();
				await closed.promise;
				await screenWritten;
				screen.dispose();
			}
		},
	);
});
