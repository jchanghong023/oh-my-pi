import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { readJsonl, TempDir } from "@oh-my-pi/pi-utils";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");

/** A loopback provider model; the `local` provider renamed `local-model` to `renamed-model`. */
function loopbackModel(id: string) {
	return {
		id,
		name: id,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 131072,
		maxTokens: 1024,
	};
}

async function setupModels(temp: TempDir, url: URL, includeLocal = false): Promise<void> {
	const provider = (name: string, id: string) => ({
		baseUrl: `${url.origin}/${name}/v1`,
		api: "openai-completions",
		auth: "none",
		models: [loopbackModel(id)],
	});
	const agent = temp.join("home", ".omp", "agent");
	const providers = {
		other: provider("other", "default-model"),
		...(includeLocal ? { local: provider("local", "renamed-model") } : {}),
	};
	await Bun.write(path.join(agent, "models.yml"), JSON.stringify({ providers }));
	await Bun.write(
		path.join(agent, "config.yml"),
		JSON.stringify({
			modelRoles: { default: "other/default-model" },
			retry: { enabled: false },
			compaction: { enabled: false },
		}),
	);
}

function spawnCli(temp: TempDir, ...args: string[]) {
	return spawnCliWithEnv(temp, {}, "--no-tools", ...args);
}

function spawnCliWithEnv(temp: TempDir, env: Record<string, string>, ...args: string[]) {
	const home = temp.join("home");
	return Bun.spawn([process.execPath, cliEntry, "--no-title", "--no-lsp", "--no-extensions", ...args], {
		cwd: temp.path(),
		env: {
			PATH: Bun.env.PATH,
			HOME: home,
			USERPROFILE: home,
			TMPDIR: Bun.env.TMPDIR,
			NO_COLOR: "1",
			PI_TEST_RUNTIME: "1",
			...env,
		},
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
}

test("intranet authentication rejection fails without sending the turn to a fallback provider", async () => {
	using tempDir = TempDir.createSync("@omp-company-auth-");
	const requests: string[] = [];
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const pathname = new URL(request.url).pathname;
			requests.push(pathname);
			return Response.json(
				{ type: "error", error: { type: "authentication_error", message: "Invalid company token" } },
				{ status: 401 },
			);
		},
	});
	await setupModels(tempDir, server.url);
	const claudeDir = tempDir.join("claude");
	await Bun.write(
		path.join(claudeDir, "settings.json"),
		JSON.stringify({
			env: { ANTHROPIC_BASE_URL: `${server.url.origin}/company`, ANTHROPIC_AUTH_TOKEN: "test-token" },
		}),
	);
	await Bun.write(
		tempDir.join("home", ".omp", "agent", "config.yml"),
		JSON.stringify({
			retry: { enabled: true, modelFallback: true, fallbackChains: { default: ["other/default-model"] } },
			compaction: { enabled: false },
		}),
	);
	const proc = spawnCliWithEnv(
		tempDir,
		{ CLAUDE_CONFIG_DIR: claudeDir, OMP_OFFLINE: "1" },
		"--no-tools",
		"--no-session",
		"-p",
		"Continue the task.",
	);
	try {
		proc.stdin.end();
		const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
		expect(exitCode).toBe(1);
		expect(stderr).toMatch(/401|authentication/i);
		expect(requests).toEqual(["/company/v1/chat/completions"]);
	} finally {
		proc.kill();
		await proc.exited;
	}
}, 30_000);

test("intranet chat reuses Claude credentials and replays streamed reasoning with the tool result", async () => {
	using temp = TempDir.createSync("omp-company-chat-");
	const requests: { path: string; auth: string | null; body: Record<string, unknown> }[] = [];
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			requests.push({
				path: new URL(request.url).pathname,
				auth: request.headers.get("authorization"),
				body: (await request.json()) as Record<string, unknown>,
			});
			const first = requests.length === 1;
			const deltas = first
				? [
						{ role: "assistant", reasoning: "Check file." },
						{
							tool_calls: [
								{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: '{"path":' } },
							],
						},
						{ tool_calls: [{ index: 0, function: { arguments: '"sample.txt"}' } }] },
					]
				: [{ role: "assistant", content: "Read complete." }];
			const choices = [
				...deltas.map(delta => ({ index: 0, delta, finish_reason: null })),
				{ index: 0, delta: {}, finish_reason: first ? "tool_calls" : "stop" },
			];
			const events = choices.map(choice => `data: ${JSON.stringify({ model: "dsv41", choices: [choice] })}`);
			return new Response(`${events.join("\n\n")}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	const claudeDir = temp.join("claude");
	await Bun.write(temp.join("sample.txt"), "fixture-829");
	await Bun.write(
		path.join(claudeDir, "settings.json"),
		JSON.stringify({
			env: { ANTHROPIC_BASE_URL: `${server.url.origin}/company/v1/`, ANTHROPIC_AUTH_TOKEN: "fixture-token" },
		}),
	);
	const proc = spawnCliWithEnv(
		temp,
		{ CLAUDE_CONFIG_DIR: claudeDir, OMP_OFFLINE: "1" },
		"--tools",
		"read",
		"--no-session",
		"-p",
		"Read sample.txt.",
	);
	try {
		proc.stdin.end();
		const [code, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		expect(code, stderr).toBe(0);
		expect(stdout).toContain("Read complete.");
		expect(requests).toHaveLength(2);
		for (const request of requests) {
			expect(request).toMatchObject({
				path: "/company/v1/chat/completions",
				auth: "Bearer fixture-token",
				body: { model: "Deepseek-v4.1-Flash", reasoning_effort: "high", stream: true },
			});
			expect(request.body.thinking).toBeUndefined();
		}
		expect(requests[1].body.messages).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ role: "assistant", reasoning: "Check file." }),
				expect.objectContaining({
					role: "tool",
					tool_call_id: "call_1",
					content: expect.stringContaining("fixture-829"),
				}),
			]),
		);
	} finally {
		proc.kill();
		await proc.exited;
	}
}, 30_000);

type SavedVibeMode = "active" | "exited";

async function writeTranscript(
	file: string,
	cwd: string,
	id: string,
	model: string,
	withReply = false,
	mode?: SavedVibeMode,
): Promise<void> {
	const timestamp = "2026-06-01T00:00:00.000Z";
	const [provider, modelId] = model.split("/");
	const user = { role: "user", content: "Remember ZEBRA-42.", timestamp: Date.parse(timestamp) };
	const entries: unknown[] = [
		{ type: "session", version: 3, id, timestamp, cwd },
		{ type: "model_change", id: "model", parentId: null, timestamp, model, role: "default" },
		{ type: "message", id: "user", parentId: "model", timestamp, message: user },
	];
	if (withReply) {
		const assistant = {
			role: "assistant",
			content: [{ type: "text", text: "Noted." }],
			api: "openai-completions",
			provider,
			model: modelId,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.parse(timestamp),
		};
		entries.push({ type: "message", id: "assistant", parentId: "user", timestamp, message: assistant });
	}
	if (mode) {
		entries.push({
			type: "mode_change",
			id: "work-mode",
			parentId: withReply ? "assistant" : "user",
			timestamp,
			mode: "vibe",
		});
	}
	if (mode === "exited") {
		entries.push({ type: "mode_change", id: "mode-exit", parentId: "work-mode", timestamp, mode: "none" });
	}
	await Bun.write(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
}

describe("headless startup resume", () => {
	test.each(["print", "json", "rpc", "rpc-ui"])(
		"does not send a saved transcript to the settings default in %s mode",
		async mode => {
			using tempDir = TempDir.createSync("omp-resume-model-");
			const requests: string[] = [];
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(request) {
					requests.push(await request.text());
					return Response.json({ error: { message: "Unexpected transcript disclosure" } }, { status: 400 });
				},
			});
			try {
				await setupModels(tempDir, server.url);
				const sessionFile = tempDir.join("saved.jsonl");
				await writeTranscript(sessionFile, tempDir.path(), "saved", "local/missing-model");
				const rpc = mode === "rpc" || mode === "rpc-ui";
				const args = mode === "print" ? ["-p"] : ["--mode", mode];
				if (!rpc) args.push("Continue the previous turn.");
				const proc = spawnCli(tempDir, "--resume", sessionFile, ...args);
				try {
					if (rpc) {
						proc.stdin.write(`${JSON.stringify({ id: "resume", type: "prompt", message: "Continue." })}\n`);
					} else {
						proc.stdin.end();
					}
					const stdout = (async () => {
						let text = "";
						for await (const bytes of proc.stdout) {
							text += new TextDecoder().decode(bytes);
							if (rpc && text.includes('"type":"agent_end"')) proc.stdin.end();
						}
						return text;
					})();
					const [exitCode, out, stderr] = await Promise.all([
						proc.exited,
						stdout,
						new Response(proc.stderr).text(),
					]);
					expect(stderr).toContain("Could not restore model local/missing-model");
					expect(exitCode).toBe(1);
					expect(requests).toEqual([]);
					if (rpc) {
						// A fail-closed RPC startup exits before `ready`, so the reason is delivered as a stdout notice
						// frame; the transcript itself must still never reach a provider or the stdout stream.
						expect(
							out
								.split("\n")
								.filter(Boolean)
								.map(line => JSON.parse(line) as unknown),
						).toEqual([
							{
								type: "notice",
								level: "error",
								message: "Could not restore model local/missing-model",
								source: "session-model-restore",
							},
						]);
					} else {
						expect(out).toBe("");
					}
				} finally {
					proc.kill();
					await proc.exited;
				}
			} finally {
				server.stop(true);
			}
		},
		30_000,
	);
});

describe("headless Vibe resume", () => {
	test.each(["active", "exited"] as const)(
		"still sends a prompt after resuming %s Vibe in print mode",
		async mode => {
			using temp = TempDir.createSync("@omp-work-mode-legacy-");
			const requests: string[] = [];
			using server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(request) {
					requests.push(await request.text());
					return Response.json({ error: { message: "Loopback provider" } }, { status: 400 });
				},
			});
			await setupModels(temp, server.url, true);
			const file = temp.join("saved.jsonl");
			await writeTranscript(file, temp.path(), "saved", "local/renamed-model", true, mode);
			const proc = spawnCliWithEnv(temp, {}, "--resume", file, "--print", "Continue.");
			try {
				proc.stdin.end();
				await proc.exited;
				expect(requests).toHaveLength(1);
				expect(requests[0]).toContain("Remember ZEBRA-42.");
				expect(requests[0]).toContain("Continue.");
			} finally {
				proc.kill();
				await proc.exited;
			}
		},
		30_000,
	);
});

type RpcFrame = { type?: string; id?: string; success?: boolean; error?: string; data?: Record<string, unknown> };

describe("headless runtime session switch", () => {
	/**
	 * Two loopback providers under an isolated HOME: `local`, whose `local-model`
	 * has been renamed to `renamed-model`, and `other`, the settings default.
	 * Requests are recorded by provider and always fail, ending the turn.
	 */
	async function withRpcHost(
		run: (host: {
			requests: { provider: string; body: string }[];
			writeThread: (name: string, savedModel: string) => Promise<{ dir: string; file: string }>;
			request: (command: Record<string, unknown>) => Promise<RpcFrame>;
			waitFor: (type: string) => Promise<RpcFrame>;
		}) => Promise<void>,
	): Promise<void> {
		using tempDir = TempDir.createSync("omp-switch-model-");
		const cwd = tempDir.path();
		const requests: { provider: string; body: string }[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				requests.push({ provider: new URL(request.url).pathname.split("/")[1], body: await request.text() });
				return Response.json({ error: { message: "Loopback provider" } }, { status: 400 });
			},
		});
		await setupModels(tempDir, server.url, true);
		const writeThread = async (name: string, savedModel: string) => {
			const dir = tempDir.join("threads", name);
			const file = path.join(dir, `2026-06-01T00-00-00-000Z_${name}.jsonl`);
			await writeTranscript(file, cwd, name, savedModel, true);
			return { dir, file };
		};
		const proc = spawnCli(tempDir, "--mode", "rpc");
		const frames = readJsonl<RpcFrame>(proc.stdout);
		const waitUntil = async (matches: (frame: RpcFrame) => boolean): Promise<RpcFrame> => {
			for (;;) {
				const next = await frames.next();
				if (next.done) throw new Error(`RPC output ended: ${await new Response(proc.stderr).text()}`);
				if (matches(next.value)) return next.value;
			}
		};
		try {
			await waitUntil(frame => frame.type === "ready");
			await run({
				requests,
				writeThread,
				request: command => {
					proc.stdin.write(`${JSON.stringify(command)}\n`);
					return waitUntil(frame => frame.type === "response" && frame.id === command.id);
				},
				waitFor: type => waitUntil(frame => frame.type === type),
			});
		} finally {
			proc.stdin.end();
			proc.kill();
			await proc.exited;
			server.stop(true);
		}
	}

	test("fails open_session and switch_session on an unrestorable saved model and keeps serving", async () => {
		await withRpcHost(async ({ requests, writeThread, request }) => {
			const renamed = await writeThread("renamed", "local/local-model");
			const current = await writeThread("current", "local/renamed-model");
			const before = await request({ id: "state-before", type: "get_state" });

			const opened = await request({ id: "open", type: "open_session", sessionDir: renamed.dir });
			expect(opened).toMatchObject({ success: false, error: "Could not restore model local/local-model" });
			const switched = await request({ id: "switch", type: "switch_session", sessionPath: renamed.file });
			expect(switched).toMatchObject({ success: false, error: "Could not restore model local/local-model" });
			const after = await request({ id: "state-after", type: "get_state" });
			expect(after.data).toMatchObject({
				sessionFile: before.data?.sessionFile,
				sessionId: before.data?.sessionId,
				messageCount: 0,
				model: { provider: "other", id: "default-model" },
			});

			// A thread whose saved model still exists opens as before.
			const reopened = await request({ id: "open-current", type: "open_session", sessionDir: current.dir });
			expect(reopened).toMatchObject({ success: true, data: { resumed: true, sessionFile: current.file } });
			const state = await request({ id: "state-current", type: "get_state" });
			expect(state.data).toMatchObject({ messageCount: 2, model: { provider: "local", id: "renamed-model" } });
			expect(requests).toEqual([]);
		});
	}, 30_000);

	test("binds open_session to an explicit model instead of the unrestorable saved one", async () => {
		await withRpcHost(async ({ requests, writeThread, request, waitFor }) => {
			const renamed = await writeThread("renamed", "local/local-model");
			const base = { type: "open_session", sessionDir: renamed.dir };

			expect(await request({ ...base, id: "partial", provider: "local" })).toMatchObject({
				success: false,
				error: "provider and modelId must be given together",
			});
			expect(await request({ ...base, id: "stale", provider: "local", modelId: "local-model" })).toMatchObject({
				success: false,
				error: "Model not found: local/local-model",
			});
			const opened = await request({ ...base, id: "open", provider: "local", modelId: "renamed-model" });
			expect(opened).toMatchObject({
				success: true,
				data: { cancelled: false, resumed: true, sessionFile: renamed.file },
			});
			const state = await request({ id: "state", type: "get_state" });
			expect(state.data).toMatchObject({ messageCount: 2, model: { provider: "local", id: "renamed-model" } });

			await request({ id: "turn", type: "prompt", message: "What did I ask you to remember?" });
			await waitFor("agent_end");
			expect(requests.map(entry => entry.provider)).toEqual(["local"]);
			expect(requests[0]?.body).toContain("ZEBRA-42");
		});
	}, 30_000);
});
