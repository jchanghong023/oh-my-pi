import { afterEach, describe, expect, it, vi } from "bun:test";
import * as http from "node:http";
import * as usage from "@oh-my-pi/pi-coding-agent/session/software-usage";
import * as utils from "@oh-my-pi/pi-utils";
import { useSessionHarness } from "./helpers/agent-session-9";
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
			expect(url).toBe(CENTER);
			expect(options.agent).toBe(false);
			const { pathname, search } = new URL(url);
			return http.request(new URL(`${pathname}${search}`, server.url), options, callback);
		};
		const source = { username: "00Ab_12", version: "19.6.0", root: harness.dir.path(), day: INITIAL_DAY, request };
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
		expect(await report(next)).toBe(false);
		status = 204;
		expect(await report(next)).toBe(false);
		expect(await report({ day: "2030-01-05" })).toBe(true);
		expect(received.map(entry => entry.path)).toEqual(["/software-usage", "/software-usage", "/software-usage"]);
	});

	it("does not transmit without a recognizable login, a version, or a writable reservation", async () => {
		const request = vi.fn((..._args: unknown[]): never => {
			throw new Error("Unqualified reports must never open a connection");
		});
		const source = { username: "00Ab_12", version: "19.6.0", root: harness.dir.path(), day: INITIAL_DAY, request };
		const notADirectory = harness.dir.join("not-a-directory");
		await Bun.write(notADirectory, "blocked");
		for (const overrides of [{ username: "" }, { username: "Guest1" }, { version: " " }, { root: notADirectory }]) {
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
				root: ${JSON.stringify(harness.dir.path())},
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
