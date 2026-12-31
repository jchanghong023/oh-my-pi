import { afterEach, describe, expect, it, vi } from "bun:test";
import * as http from "node:http";
import type { FetchImpl, Model } from "@oh-my-pi/pi-ai";
import { __providerInFlightForTesting, streamSimple } from "@oh-my-pi/pi-ai/stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentsHubDeps } from "@oh-my-pi/pi-coding-agent/modes/agents-hub-deps";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import * as usage from "@oh-my-pi/pi-coding-agent/session/software-usage";
import * as utils from "@oh-my-pi/pi-utils";
import { captureFetch, createCodexTestToken, createSseTestModel } from "../../ai/test/helpers/tai5";
import { useSessionHarness } from "./helpers/agent-session-9";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { captureFetchBodies, LeanSessionKit } from "./helpers/sdk-lean-session";
import { withEnv } from "./helpers/Ucodingagen4";

const harness = useSessionHarness();
const INITIAL_DAY = "2030-01-03";
const CENTER = "http://10.242.201.214:8317/software-usage";

function afterImmediate(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

afterEach(() => vi.restoreAllMocks());

describe("OMP software usage", () => {
	it("posts only the three agreed fields and reserves each account's local day before attempting delivery", async () => {
		let status = 204;
		const received: Array<{ path: string; method: string; headers: Record<string, string>; body: unknown }> = [];
		const destinations: Array<{ url: string; agent: http.RequestOptions["agent"] }> = [];
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				received.push({
					path: new URL(request.url).pathname,
					method: request.method,
					headers: Object.fromEntries(request.headers),
					body: await request.json(),
				});
				return new Response(null, { status, headers: status === 302 ? { location: "/redirected" } : undefined });
			},
		});
		const request = (url: string, options: http.RequestOptions, callback: (res: http.IncomingMessage) => void) => {
			destinations.push({ url, agent: options.agent });
			const { pathname, search } = new URL(url);
			return http.request(new URL(`${pathname}${search}`, server.url), options, callback);
		};
		const source = { username: "00Ab_12", version: "19.6.0", home: harness.dir.path(), day: INITIAL_DAY, request };
		const report = (overrides = {}) => usage.reportDailyOmpUsage(0, { ...source, ...overrides });

		const attempts = await Promise.all([report(), report()]);
		expect(attempts.filter(Boolean)).toHaveLength(1);
		expect(await report({ username: "00ab_12", version: "19.6.1" })).toBe(false);
		expect(received).toHaveLength(1);
		expect(received[0]).toMatchObject({
			path: "/software-usage",
			method: "POST",
			headers: { "content-type": "application/json" },
		});
		expect(received[0].body).toEqual({ account: "00Ab_12", product: "OMP", version: "19.6.0" });
		expect(received[0].headers.authorization).toBeUndefined();

		status = 302;
		const next = { day: "2030-01-04" };
		await withEnv({ OMP_CONFIG_ROOT: harness.dir.join("config-one") }, async () => {
			expect(await report(next)).toBe(false);
		});
		status = 204;
		await withEnv({ OMP_CONFIG_ROOT: harness.dir.join("config-two"), PI_CONFIG_DIR: ".another-config" }, async () => {
			expect(await report(next)).toBe(false);
			expect(await report({ day: "2030-01-05" })).toBe(true);
		});
		expect(received.map(entry => entry.path)).toEqual(["/software-usage", "/software-usage", "/software-usage"]);
		expect(destinations).toEqual(Array(3).fill({ url: CENTER, agent: false }));
	});

	it("does not transmit without a recognizable login, a version, or a writable reservation", async () => {
		const request = vi.fn((..._args: unknown[]): never => {
			throw new Error("Unqualified reports must never open a connection");
		});
		const source = { username: "00Ab_12", version: "19.6.0", home: harness.dir.path(), day: INITIAL_DAY, request };
		const notADirectory = harness.dir.join("not-a-directory");
		await Bun.write(notADirectory, "blocked");
		for (const overrides of [
			{ username: "" },
			{ username: "Guest1" },
			{ username: "alice" },
			{ username: "alice-42" },
			{ username: "员工42" },
			{ version: " " },
			{ home: notADirectory },
		]) {
			expect(await usage.reportDailyOmpUsage(0, { ...source, ...overrides })).toBe(false);
		}
		expect(request).not.toHaveBeenCalled();
	});

	it("skips reporting whenever OMP_OFFLINE is defined, regardless of its value", async () => {
		const report = vi.spyOn(usage, "reportDailyOmpUsage").mockResolvedValue(false);
		const { session, mock } = harness.create();
		for (const value of ["1", "0", ""]) {
			await withEnv({ OMP_OFFLINE: value }, async () => {
				await session.prompt("User message");
				await afterImmediate();
			});
		}
		expect(mock.calls).toHaveLength(3);
		expect(report).not.toHaveBeenCalled();
	});

	it("reports only new main-session input without OMP_OFFLINE, even with offline models", async () => {
		await withEnv({ OMP_OFFLINE: undefined }, async () => {
			const report = vi.spyOn(usage, "reportDailyOmpUsage").mockResolvedValue(false);
			const child = harness.create({ agentKind: "sub" });
			await child.session.prompt("A child session's message");
			const { session, mock } = harness.create({
				messages: [{ role: "user", content: "Restored prompt", timestamp: 1 }],
				mock: {
					responses: [
						{ content: ["Restored reply"] },
						{ throw: "503 overloaded_error: provider returned error" },
						{ content: ["Retried reply"] },
					],
				},
				settings: {
					"models.offline": true,
					"compaction.enabled": false,
					"retry.baseDelayMs": 1,
					"retry.maxRetries": 1,
				},
			});
			await session.resume();
			await session.waitForIdle();
			expect(await session.prompt("Dropped before sending", { isStillCurrent: () => false })).toBe(false);
			await afterImmediate();
			expect(mock.calls).toHaveLength(1);
			expect(report).not.toHaveBeenCalled();

			await session.prompt("A new main-session message");
			await afterImmediate();
			expect(mock.calls).toHaveLength(3);
			expect(session.messages.at(-1)).toMatchObject({
				role: "assistant",
				content: [{ type: "text", text: "Retried reply" }],
			});
			expect(report).toHaveBeenCalledTimes(1);
		});
	});

	it("does not report a local body refusal and counts the first fitting chat request", async () => {
		await withEnv({ OMP_OFFLINE: undefined }, async () => {
			const report = vi.spyOn(usage, "reportDailyOmpUsage").mockResolvedValue(false);
			const model = createSseTestModel("https://usage-size-test.invalid/v1");
			await using kit = new LeanSessionKit("usage-size-");
			kit.authStorage.keys.setRuntime(model.provider, createCodexTestToken());
			const gateway = captureFetch();
			vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(gateway));
			const start = (customSystemPrompt: string) => {
				const settings = Settings.isolated({ "advisor.enabled": false, "compaction.enabled": false });
				settings.maxContext = 200_000;
				return kit.start({ model, settings, customSystemPrompt, toolNames: [], bindProcessState: false });
			};
			const blocked = await start(" instructions".repeat(10_000));
			await blocked.prompt("Too large to send");
			await afterImmediate();
			expect(blocked.messages.at(-1)).toMatchObject({ errorMessage: expect.stringContaining("100000") });
			expect(gateway.requests).toHaveLength(0);
			expect(report).not.toHaveBeenCalled();

			const fitting = await start("Keep it short.");
			await fitting.prompt("Ready?");
			await afterImmediate();
			expect(gateway.requests).toHaveLength(1);
			expect(gateway.requests[0]!.url).toStartWith(model.baseUrl);
			expect(JSON.stringify(gateway.requests[0]!.body.input)).toContain("Ready?");
			expect(fitting.getLastAssistantMessage()?.content).toContainEqual(expect.objectContaining({ text: "Hello" }));
			expect(report).toHaveBeenCalledTimes(1);
		});
	});

	it("does not count an input aborted during model preparation", async () => {
		await withEnv({ OMP_OFFLINE: undefined }, async () => {
			const preparing = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const report = vi.spyOn(usage, "reportDailyOmpUsage").mockResolvedValue(false);
			const { agent, session, mock } = harness.create();
			agent.setBeforeModelCall(async () => {
				preparing.resolve();
				await release.promise;
			});
			const sending = session.prompt("Esc before sending");
			try {
				await utils.withTimeout(preparing.promise, 2_000, "model preparation did not start");
				const stopping = session.abort({ reason: USER_INTERRUPT_LABEL });
				release.resolve();
				await Promise.all([stopping, sending]);
			} finally {
				release.resolve();
			}
			await afterImmediate();
			expect(mock.calls).toHaveLength(0);
			expect(report).not.toHaveBeenCalled();

			agent.setBeforeModelCall(undefined);
			await session.prompt("Send after cancellation");
			await afterImmediate();
			expect(mock.calls).toHaveLength(1);
			expect(report).toHaveBeenCalledTimes(1);
		});
	});

	it("does not count an agent architect draft as a main-session turn", async () => {
		await withEnv({ OMP_OFFLINE: undefined }, async () => {
			const report = vi.spyOn(usage, "reportDailyOmpUsage").mockResolvedValue(false);
			await using kit = new LeanSessionKit("usage-architect-");
			const baseUrl = "https://architect.invalid/v1";
			const requests = captureFetchBodies(undefined, { url: baseUrl });
			await Bun.write(
				kit.dir.join("models.yml"),
				JSON.stringify({
					providers: {
						architect: { baseUrl, api: "openai-completions", apiKey: "test-key", models: [{ id: "draft" }] },
					},
				}),
			);
			const refresh = kit.modelRegistry.refresh.bind(kit.modelRegistry);
			vi.spyOn(kit.modelRegistry, "refresh").mockImplementation(() => refresh("offline"));
			const settings = Settings.isolated({
				"models.offline": true,
				"advisor.enabled": false,
				"compaction.enabled": false,
				"retry.maxRetries": 0,
			});
			const deps = createAgentsHubDeps(
				kit.dir.path(),
				settings,
				kit.modelRegistry,
				() => ({ explicit: [], configured: [], configuredLevel: "user", mode: "explicit-only" }),
				"architect/draft",
			);
			expect(await deps.generateAgent("Draft a package inspector", () => {})).toBe("ok");
			await afterImmediate();
			expect(requests.some(body => body.includes("Draft a package inspector"))).toBe(true);
			expect(report).not.toHaveBeenCalled();
		});
	});

	it.each(["cancel", "recall", "refuse", "payload"] as const)("does not count an unsent request: %s", async mode => {
		await withEnv({ OMP_OFFLINE: undefined }, async () => {
			const holderStarted = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const waiting = Promise.withResolvers<void>();
			const preparing = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const requests: string[] = [];
			const provider = "daily-usage-slot-test";
			const model: Model<"openai-completions"> = {
				...getBundledModel<"openai-completions">("openai", "gpt-4o-mini"),
				provider,
				api: "openai-completions",
				baseUrl: "https://example.invalid/v1",
			};
			const fetch: FetchImpl = async (_input, init) => {
				requests.push(String(init?.body));
				if (requests.length === 1) {
					holderStarted.resolve();
					await release.promise;
				}
				return new Response(
					'data: {"id":"chat","choices":[{"index":0,"delta":{"content":"Done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
					{ headers: { "content-type": "text/event-stream" } },
				);
			};
			const options = { apiKey: "test-key", maxInFlightRequests: { [provider]: 1 }, fetch };
			harness.auth.keys.setRuntime(provider, options.apiKey);
			const report = vi.spyOn(usage, "reportDailyOmpUsage").mockResolvedValue(false);
			let refuse = false;
			const { session } = harness.create({
				model,
				agent: { streamFnDispatchesPrompt: true },
				streamFn: (model, context, callerOptions) =>
					streamSimple(model, context, {
						...callerOptions,
						...options,
						onPayload: async () => {
							preparing.resolve();
							await resume.promise;
						},
						beforeDispatch: () => {
							if (refuse) throw new Error("Provider dispatch refused");
						},
					}),
				settings: { "compaction.enabled": false, "retry.maxRetries": 0 },
			});
			const occupied = streamSimple(
				model,
				{ messages: [{ role: "user", content: "Occupy provider slot", timestamp: 1 }] },
				options,
			).result();
			try {
				await utils.withTimeout(holderStarted.promise, 2_000, "slot holder did not reach the provider");
				__providerInFlightForTesting.setWaitObserver(id => {
					if (id === provider) waiting.resolve();
				});
				const blocked =
					mode === "recall"
						? session.sendUserMessage("Unsent group steer", { deliverAs: "steer", inputSource: "yellow-welink" })
						: session.prompt("Blocked local input");
				const settled = Promise.allSettled([blocked]);
				await utils.withTimeout(waiting.promise, 2_000, "second request did not wait for the slot");
				await afterImmediate();
				expect(report).not.toHaveBeenCalled();
				expect(requests).toHaveLength(1);
				if (mode === "payload") {
					release.resolve();
					await utils.withTimeout(preparing.promise, 2_000, "provider payload hook did not run");
					const stopping = session.abort({ reason: USER_INTERRUPT_LABEL });
					resume.resolve();
					await stopping;
				} else if (mode === "refuse") {
					refuse = true;
					release.resolve();
				} else {
					if (mode === "recall") {
						await session.sendUserMessage("Keep queued local input", { deliverAs: "steer" });
						expect(session.withdrawUndeliveredSteering("yellow-welink")).toBe(true);
					}
					await session.abort({ reason: USER_INTERRUPT_LABEL });
				}
				await settled;
				if (mode !== "recall") await session.waitForIdle();
				await afterImmediate();
				expect(report).not.toHaveBeenCalled();
				expect(requests).toHaveLength(1);
				if (mode === "recall") {
					expect(session.getQueuedMessages().steering).toEqual(["Keep queued local input"]);
				} else if (mode === "refuse") {
					expect(session.messages.at(-1)).toMatchObject({
						errorMessage: expect.stringContaining("Provider dispatch refused"),
					});
				}
			} finally {
				__providerInFlightForTesting.setWaitObserver(undefined);
				resume.resolve();
				release.resolve();
				await occupied;
			}
			refuse = false;
			if (mode === "recall") await session.waitForIdle();
			else await session.prompt("Send local input after the slot is free");
			await afterImmediate();
			expect(requests).toHaveLength(2);
			expect(requests[1]).not.toContain("Unsent group steer");
			expect(requests[1]).toContain(mode === "recall" ? "Keep queued local input" : "Blocked local input");
			expect(report).toHaveBeenCalledTimes(1);
		});
	});

	it("counts a user message but not an agent-attributed continuation", async () => {
		await withEnv({ OMP_OFFLINE: undefined }, async () => {
			const report = vi.spyOn(usage, "reportDailyOmpUsage").mockResolvedValue(false);
			const { session, mock } = harness.create({
				mock: {
					responses: [{ content: ["Continuation reply"] }, { content: ["User reply"] }],
				},
			});
			await session.sendUserMessage("Automatic continuation", { attribution: "agent" });
			await afterImmediate();
			expect(report).not.toHaveBeenCalled();

			await session.sendUserMessage("Complete my task", { attribution: "user" });
			await afterImmediate();
			expect(mock.calls[1].context.messages).toContainEqual(
				expect.objectContaining({ role: "user", content: [{ type: "text", text: "Complete my task" }] }),
			);
			expect(report).toHaveBeenCalledTimes(1);
		});
	});

	it("serves an external chat prompt and steer without counting either as the local user's use", async () => {
		await withEnv({ OMP_OFFLINE: undefined }, async () => {
			const modelStarted = Promise.withResolvers<void>();
			const releaseModel = Promise.withResolvers<void>();
			const report = vi.spyOn(usage, "reportDailyOmpUsage").mockResolvedValue(false);
			const { session, mock } = harness.create({
				mock: {
					responses: [
						async () => {
							modelStarted.resolve();
							await releaseModel.promise;
							return { content: ["Remote reply"] };
						},
						{ content: ["Remote steer reply"] },
						{ content: ["Local reply"] },
					],
				},
			});
			const remote = session.prompt("A remote submission", { inputSource: "yellow-welink", userInitiated: true });
			try {
				await utils.withTimeout(modelStarted.promise, 2_000, "remote turn did not start");
				await session.sendUserMessage("A remote steer", { deliverAs: "steer", inputSource: "yellow-welink" });
			} finally {
				releaseModel.resolve();
			}
			await remote;
			await session.waitForIdle();
			await afterImmediate();
			expect(mock.calls[1].context.messages).toEqual(
				expect.arrayContaining(
					["A remote submission", "A remote steer"].map(text =>
						expect.objectContaining({ role: "user", content: [{ type: "text", text }] }),
					),
				),
			);
			expect(report).not.toHaveBeenCalled();

			await session.prompt("A local submission");
			await afterImmediate();
			expect(report).toHaveBeenCalledTimes(1);
		});
	});

	it("counts live steering at acknowledgement, not on claim or replay", async () => {
		await withEnv({ OMP_OFFLINE: undefined }, async () => {
			const modelStarted = Promise.withResolvers<void>();
			const claimed = Promise.withResolvers<void>();
			const acknowledge = Promise.withResolvers<void>();
			const acknowledged = Promise.withResolvers<void>();
			const releaseModel = Promise.withResolvers<void>();
			const report = vi.spyOn(usage, "reportDailyOmpUsage").mockResolvedValue(false);
			const { session } = harness.create({
				mock: {
					responses: [
						async (_context, options) => {
							const { liveSteering: live, signal } = options ?? {};
							if (!live || !signal) throw new Error("Live steering was not offered");
							modelStarted.resolve();
							await live.wait(signal);
							const claim = await live.claim(signal);
							if (!claim) throw new Error("Steer was not claimed");
							claimed.resolve();
							await acknowledge.promise;
							claim.accept();
							acknowledged.resolve();
							await releaseModel.promise;
							return { content: ["Steered reply"] };
						},
						{ content: ["Continued reply"] },
					],
				},
			});
			const first = session.prompt("Background continuation", { synthetic: true });
			try {
				await utils.withTimeout(modelStarted.promise, 2_000, "background turn did not start");
				await session.sendUserMessage("Steer the running response", { deliverAs: "steer" });
				await utils.withTimeout(claimed.promise, 2_000, "steer was not claimed");
				await afterImmediate();
				expect(report).not.toHaveBeenCalled();

				acknowledge.resolve();
				await utils.withTimeout(acknowledged.promise, 2_000, "steer was not acknowledged");
				await afterImmediate();
				expect(report).toHaveBeenCalledTimes(1);
			} finally {
				acknowledge.resolve();
				releaseModel.resolve();
			}
			await first;
			await session.waitForIdle();
			await afterImmediate();
			expect(report).toHaveBeenCalledTimes(1);
		});
	});

	it("reports a queued user message only after delivery and never waits for the report", async () => {
		await withEnv({ OMP_OFFLINE: undefined }, async () => {
			const modelStarted = Promise.withResolvers<void>();
			const releaseModel = Promise.withResolvers<void>();
			const reportResult = Promise.withResolvers<boolean>();
			const report = vi.spyOn(usage, "reportDailyOmpUsage").mockReturnValue(reportResult.promise);
			const { session, mock } = harness.create({
				mock: {
					responses: [
						async () => {
							modelStarted.resolve();
							await releaseModel.promise;
							return { content: ["Background reply"] };
						},
						{ content: ["User reply"] },
					],
				},
			});
			const first = session.prompt("Background continuation", { synthetic: true });
			try {
				await utils.withTimeout(modelStarted.promise, 2_000, "background turn did not start");
				await session.prompt("An actual submission", { streamingBehavior: "followUp" });
				await afterImmediate();
				expect(report).not.toHaveBeenCalled();
			} finally {
				releaseModel.resolve();
			}
			await first;
			await session.waitForIdle();
			await afterImmediate();
			expect(mock.calls[1].context.messages).toContainEqual(
				expect.objectContaining({ role: "user", content: [{ type: "text", text: "An actual submission" }] }),
			);
			expect(report).toHaveBeenCalledTimes(1);
			await session.dispose();
			reportResult.resolve(false);
		});
	});

	it("lets a process exit while its report socket is still waiting for a response", async () => {
		const waiting = Promise.withResolvers<Response>();
		using server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => waiting.promise });
		const moduleUrl = new URL("../src/session/software-usage.ts", import.meta.url).href;
		const script = `
			import { request } from "node:http";
			import { reportDailyOmpUsage } from ${JSON.stringify(moduleUrl)};
			// Keep the child's event loop alive until the real socket connects, without waiting on a delay.
			const hold = setInterval(() => {}, 60_000);
			void reportDailyOmpUsage(0, {
				username: "00Ab_12", version: "19.6.0", day: ${JSON.stringify(INITIAL_DAY)},
				home: ${JSON.stringify(harness.dir.path())},
				request: (_, options, cb) => {
					const req = request(${JSON.stringify(server.url.href)}, options, cb);
					req.on("socket", socket => socket.once("connect", () => {
						console.log("connected");
						clearInterval(hold);
					}));
					return req;
				},
			});
		`;
		const child = Bun.spawn([process.execPath, "--eval", script], { stdout: "pipe", stderr: "pipe" });
		try {
			expect(await utils.withTimeout(child.exited, 1_500, "usage request held the process open")).toBe(0);
			expect((await child.stdout.text()).trim()).toBe("connected");
			expect(await child.stderr.text()).toBe("");
		} finally {
			if (child.exitCode === null) child.kill();
			waiting.resolve(new Response(null, { status: 204 }));
			await child.exited;
		}
	});
});
