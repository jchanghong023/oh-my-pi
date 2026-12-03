import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import type { ClientBridge } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SpotlightClient } from "@oh-my-pi/pi-coding-agent/spotlight/client";
import { SpotlightExperiment } from "@oh-my-pi/pi-coding-agent/spotlight/session";
import type { LongLogReadScope, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { ReadTool, SNAPSHOT_MAX_BYTES } from "@oh-my-pi/pi-coding-agent/tools/read";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { resultText, toolSession } from "../helpers/Ucodingagen5";

const REPORT = "Coverage: lines 4–5. First error on line 4; final state on line 5 was recovered.";
const PROGRAMMATIC = { programmatic: true };
type ReadContextOverrides = Pick<AgentToolContext, "programmatic" | "editMaterialization">;

function log(count: number, { terminalLf = true, label = "source" } = {}): string {
	const body = Array.from({ length: count }, (_, index) => `${label} event ${index + 1}`).join("\n");
	return terminalLf ? `${body}\n` : body;
}

function bridge(read: () => Promise<string>): ClientBridge {
	return { capabilities: { readTextFile: true }, readTextFile: read };
}

describe("delegated long log reads", () => {
	const authStorage = createInMemoryAuthStorage();
	const modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
	let sessionManager: SessionManager | undefined;
	let cwd: string;
	let file: string;
	let requests: LongLogReadScope[];

	beforeEach(async () => {
		cwd = await fs.mkdtemp(path.join(os.tmpdir(), "read-long-log-"));
		file = path.join(cwd, "run.log");
		requests = [];
	});

	afterEach(async () => {
		await sessionManager?.close();
		sessionManager = undefined;
		await fs.rm(cwd, { recursive: true, force: true });
	});

	afterAll(() => authStorage.close());

	function session(overrides: Partial<ToolSession> = {}): ToolSession {
		return toolSession(cwd, {
			settings: Settings.isolated({ "read.defaultLimit": 20, "read.summarize.enabled": false }),
			getLongLogSummarizer: () => async request => {
				requests.push(request);
				return REPORT;
			},
			...overrides,
		});
	}

	function read(s: ToolSession, target = "run.log", overrides?: ReadContextOverrides, signal?: AbortSignal) {
		const context: AgentToolContext | undefined = overrides && {
			sessionManager: (sessionManager ??= SessionManager.inMemory(s.cwd)),
			modelRegistry,
			model: undefined,
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
			...overrides,
		};
		return new ReadTool(s).execute("read-log", { path: target }, signal, undefined, context);
	}

	it.each([
		[1_000, true, false],
		[1_000, false, false],
		[1_001, true, true],
		[1_001, false, true],
	])("uses the actual line count for %i lines, terminal LF %s", async (count, terminalLf, delegated) => {
		await Bun.write(file, log(count, { terminalLf }));
		const result = await read(session());
		if (delegated) {
			expect(requests).toEqual([{ path: file }]);
			expect(resultText(result)).toBe(REPORT);
		} else {
			expect(requests).toEqual([]);
			expect(resultText(result)).toContain("source event 1");
		}
	});

	it("distinguishes a final LF from the start of line 1001 on the streaming path", async () => {
		const line = "x".repeat(Math.ceil(SNAPSHOT_MAX_BYTES / 1_000));
		const atThreshold = `${line}\n`.repeat(1_000);
		await Bun.write(file, atThreshold);
		const s = session();
		const ordinary = await read(s, "run.log:1:raw");
		expect(resultText(ordinary)).toBe(`${line}\n`);
		expect(ordinary.details?.fileSize).toBe(Buffer.byteLength(atThreshold));
		expect(ordinary.details?.totalLines).toBe(1_000);
		expect(requests).toEqual([]);

		await Bun.write(file, `${atThreshold}final event`);
		const delegated = await read(s, "run.log:-1");
		expect(resultText(delegated)).toBe(REPORT);
		expect(delegated.details?.totalLines).toBe(1_001);
		expect(requests).toEqual([{ path: file, selector: ":1001-1001:raw" }]);
	});

	it.each([
		[":raw", undefined],
		[":4-5", ":4-5:raw"],
		[":raw:L4+2", ":4-5:raw"],
		[":4-", ":4-:raw"],
		[":4-5:raw,8:raw", ":4-5,8-8:raw"],
		[":raw:4-5,-2", ":4-5,1000-1001:raw"],
	])("passes exact resolved scope for %s", async (suffix, selector) => {
		await Bun.write(file, log(1_001));
		const result = await read(session(), `run.log${suffix}`);
		expect(requests).toEqual([selector === undefined ? { path: file } : { path: file, selector }]);
		expect(resultText(result)).toBe(REPORT);
	});

	it("lets Scout reopen only the exact selected lines, not adjacent context", async () => {
		const body = log(1_001);
		await Bun.write(file, body);
		let selected: string | undefined;
		const s = session({
			getLongLogSummarizer: () => async request => {
				const scout = toolSession(cwd, { longLogReadScope: request });
				selected = resultText(await read(scout, `${request.path}${request.selector ?? ""}`));
				return REPORT;
			},
		});
		const result = await read(s, "run.log:4-5");
		expect(selected).toBe("source event 4\nsource event 5\n");
		expect(resultText(result)).toBe(REPORT);
		expect(result.details?.logSummary).toBe(true);
		expect(result.details?.fileSize).toBe(Buffer.byteLength(body));
		expect(result.details?.totalLines).toBe(1_001);
		expect(result.details?.displayContent).toBeUndefined();
		expect(result.details?.meta?.source).toBeUndefined();
		expect(getEditStore(s).headHash(file)).toBeNull();
	});

	it("pages disjoint Scout grants independently without exposing the gap or another file", async () => {
		await Bun.write(file, log(25));
		await Bun.write(path.join(cwd, "private.log"), "private source bytes\n");
		const scout = toolSession(cwd, { longLogReadScope: { path: file, selector: ":1-4,20-23:raw" } });
		expect(resultText(await read(scout, `${file}:2-3:raw`))).toBe("source event 2\nsource event 3\n");
		expect(resultText(await read(scout, "run.log:raw:21"))).toBe("source event 21\n");
		for (const target of [
			"run.log",
			"run.log:raw",
			"run.log:2-3",
			"run.log:3-",
			"run.log:4-20:raw",
			"run.log:1-4,20-23:raw",
			"run.log:5:raw",
			"run.log:-1:raw",
			"run.log:conflicts",
			"run.log:img",
			"run.log:unknown",
			"run.log?q=.payload",
			"private.log:2-3:raw",
			"run.log:2-3:raw;private.log",
			"local://run.log:2-3:raw",
			`${pathToFileURL(file)}:2-3:raw`,
		]) {
			await expect(read(scout, target)).rejects.toThrow("Read is outside the Scout log read scope.");
		}
	});

	it("allows whole and line reads of the single full Scout grant", async () => {
		const body = log(5);
		await Bun.write(file, body);
		const scout = toolSession(cwd, {
			longLogReadScope: { path: file },
			getClientBridge: () => bridge(async () => "not the granted disk file\n"),
		});
		expect(resultText(await read(scout))).toContain("source event 5");
		expect(resultText(await read(scout, "run.log:3-4"))).toContain("source event 3");
		expect(resultText(await read(scout, "run.log:raw"))).toBe(body);
		expect(resultText(await read(scout, "run.log:-1:raw"))).toBe("source event 5\n");
		await expect(read(scout, "elsewhere/run.log")).rejects.toThrow("Read is outside the Scout log read scope.");
		await expect(read(scout, "run.log:conflicts")).rejects.toThrow("Read is outside the Scout log read scope.");
	});

	it("delegates ordinary programmatic raw from disk, but skips edit materialization", async () => {
		const body = log(1_001).replaceAll("\n", "\r\n");
		await Bun.write(file, body);
		const s = session({ getClientBridge: () => bridge(async () => "short editor version\n") });
		const summary = await read(s, "run.log:raw", PROGRAMMATIC);
		expect(resultText(summary)).toBe(REPORT);
		expect(requests).toEqual([{ path: file }]);

		const materialized = await read(s, "run.log:raw", { ...PROGRAMMATIC, editMaterialization: true });
		expect(resultText(materialized)).toBe(body);
		expect(requests).toEqual([{ path: file }]);
	});

	it("does not delegate non-log, binary, URL-backed, or disabled reads", async () => {
		const body = log(1_001);
		const artifactDir = path.join(cwd, "session");
		await Bun.write(path.join(cwd, "run.txt"), body);
		await Bun.write(file, `\0${body}`);
		await Bun.write(path.join(artifactDir, "local", "0.log"), body);
		const s = session({ getArtifactsDir: () => artifactDir, getSessionFile: () => path.join(cwd, "session.jsonl") });
		expect(resultText(await read(s, "run.txt:1:raw"))).toBe("source event 1\n");
		expect(resultText(await read(s, "run.log:1:raw", PROGRAMMATIC))).toBe("\0source event 1\n");
		expect(resultText(await read(s, "local://0.log:1:raw"))).toBe("source event 1\n");
		await Bun.write(file, body);
		const disabled = await read(session({ getLongLogSummarizer: () => undefined }), "run.log:raw", PROGRAMMATIC);
		expect(resultText(disabled)).toBe(body);
		expect(requests).toEqual([]);
	});

	it("does not use a long disk version to trigger on short authoritative ACP text", async () => {
		await Bun.write(file, log(1_001));
		const s = session({ getClientBridge: () => bridge(async () => "editor event\n") });
		const result = await read(s, "run.log:1:raw");
		expect(resultText(result)).toBe("editor event\n");
		expect(requests).toEqual([]);
	});

	it("retains ACP text and the ordinary tail read when Scout cannot reopen the same text", async () => {
		await Bun.write(file, log(1_001));
		const getClientBridge = () => bridge(async () => log(1_005, { label: "editor" }));
		const ordinary = await read(session({ getClientBridge, getLongLogSummarizer: undefined }), "run.log:raw:-2");
		const result = await read(session({ getClientBridge }), "run.log:raw:-2");
		const expected = "editor event 1004\neditor event 1005\n";
		expect(resultText(ordinary)).toBe(expected);
		expect(result).toEqual(ordinary);
		expect(result.details?.totalLines).toBe(1_005);
		expect(requests).toEqual([]);
	});

	it("delegates same-source ACP text with its actual tail bounds", async () => {
		const body = log(1_001, { terminalLf: false, label: "editor" });
		await Bun.write(file, body);
		const result = await read(session({ getClientBridge: () => bridge(async () => body) }), "run.log:4-5,-2");
		expect(resultText(result)).toBe(REPORT);
		expect(requests).toEqual([{ path: file, selector: ":4-5,1000-1001:raw" }]);
	});

	it.each(["append", "rotate"] as const)(
		"rejects a report when the disk log changes during Scout (%s)",
		async change => {
			const body = log(1_001, { label: "editor" });
			await Bun.write(file, body);
			let scoutText: string | undefined;
			const s = session({
				getClientBridge: () => bridge(async () => body),
				getLongLogSummarizer: () => async request => {
					requests.push(request);
					if (change === "append") await fs.appendFile(file, "outside the editor buffer\n");
					else {
						await fs.rename(file, path.join(cwd, "rotated.log"));
						await Bun.write(file, log(1_001, { label: "replacement" }));
					}
					const scout = toolSession(cwd, { longLogReadScope: request });
					scoutText = resultText(await read(scout, `${request.path}:1000-1001:raw`));
					return REPORT;
				},
			});
			const result = await read(s, "run.log:raw:-2");
			expect(requests).toEqual([{ path: file, selector: ":1000-1001:raw" }]);
			expect(scoutText).toBe(
				change === "append"
					? "editor event 1000\neditor event 1001\n"
					: "replacement event 1000\nreplacement event 1001\n",
			);
			expect(resultText(result)).toBe("editor event 1000\neditor event 1001\n");
			expect(result.details?.logSummary).toBeUndefined();
			expect(result.details?.fileSize).toBe(Buffer.byteLength(body));
			expect(result.details?.totalLines).toBe(1_001);
		},
	);

	it("does not dispatch when disk changes after the parent buffers it but before the ACP comparison", async () => {
		const body = log(1_001, { label: "editor" });
		await Bun.write(file, body);
		const s = session({
			getClientBridge: () =>
				bridge(async () => {
					await fs.appendFile(file, "outside the editor buffer\n");
					return body;
				}),
		});
		const result = await read(s, "run.log:1001:raw");
		expect(requests).toEqual([]);
		expect(resultText(result)).toBe("editor event 1001\n");
	});

	it.each([undefined, "  \n"])(
		"keeps the ordinary programmatic raw result without a usable report (%s)",
		async report => {
			const body = log(1_001, { terminalLf: false }).replaceAll("\n", "\r\n");
			await Bun.write(file, body);
			const s = session({ getLongLogSummarizer: () => async () => report });
			const raw = await read(s, "run.log:raw", PROGRAMMATIC);
			const ordinary = await read(session({ getLongLogSummarizer: undefined }), "run.log:raw", PROGRAMMATIC);
			expect(resultText(raw)).toBe(body);
			expect(raw).toEqual(ordinary);
		},
	);

	it("keeps the ordinary Spotlight page without repeating a failed dispatch", async () => {
		await Bun.write(file, log(1_001));
		const client = new SpotlightClient({
			url: "http://spotlight.test/v1/spotlight",
			timeoutMs: 2_000,
			fetch: asGlobalFetch(() => new Response(null, { status: 503 })),
		});
		try {
			const spot = new SpotlightExperiment(client, "low", SessionManager.inMemory(cwd), { holdout: 1 });
			const s = session({
				spotlight: spot,
				getLongLogSummarizer: () => async request => {
					requests.push(request);
					throw new Error("Scout unavailable");
				},
			});
			const tool = wrapToolWithMetaNotice(new ReadTool(s));
			const ordinary = wrapToolWithMetaNotice(
				new ReadTool(session({ spotlight: spot, getLongLogSummarizer: undefined })),
			);
			const text = resultText(await tool.execute("read-log", { path: "run.log" }));
			expect(requests).toEqual([{ path: file }]);
			expect(text).toContain("source event 20");
			expect(text).not.toContain("source event 21");
			expect(text).toContain("Use :21- to continue");
			expect(text).toBe(resultText(await ordinary.execute("ordinary-read-log", { path: "run.log" })));
		} finally {
			client.close();
		}
	});

	it("forwards parent cancellation and does not materialize a fallback snapshot", async () => {
		await Bun.write(file, log(1_001));
		const controller = new AbortController();
		const started = Promise.withResolvers<AbortSignal | undefined>();
		const aborted = Promise.withResolvers<undefined>();
		const s = session({
			getLongLogSummarizer: () => async (_request, signal) => {
				signal?.addEventListener("abort", () => aborted.resolve(undefined), { once: true });
				started.resolve(signal);
				return aborted.promise;
			},
		});
		const result = read(s, "run.log:raw", PROGRAMMATIC, controller.signal);
		expect(await started.promise).toBe(controller.signal);
		controller.abort();
		await expect(result).rejects.toThrow(ToolAbortError);
		expect(getEditStore(s).headHash(file)).toBeNull();
	});
});
