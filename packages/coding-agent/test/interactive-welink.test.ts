import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { decodeSixelToPng } from "@oh-my-pi/pi-natives";
import { postmortem } from "@oh-my-pi/pi-utils";
import { encodeArchive } from "@oh-my-pi/pi-utils/ar";
import { AsyncJobManager } from "../src/async/job-manager";
import { parseArgs } from "../src/cli/args";
import { Settings } from "../src/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../src/extensibility/extensions/runner";
import type { Extension } from "../src/extensibility/extensions/types";
import { cfgBareSlashCommands } from "../src/modes/settings";
import { buildSampleImage } from "../src/modes/view-model/apps/debug/protocol-probe";
import { convertToLlm, wrapSteeringForModel } from "../src/session/messages";
import * as listing from "../src/session/session-listing";
import { EventBus } from "../src/utils/event-bus";
import * as windows from "../src/utils/windows-system-program";
import { YellowCommands } from "../src/welink/yellow-commands";
import * as history from "../src/welink/yellow-history";
import * as replies from "../src/welink/yellow-reply";
import * as transfer from "../src/welink/green-trans";
import { mainChatSender, startWeLink } from "../src/welink";
import { ChatBatch, installReplyFormat, startYellowChat } from "../src/welink/yellow-chat";
import { useModeHarness } from "./helpers/tcodingagen19";
import { withEnv } from "./helpers/Ucodingagen4";

function mockChatHistory(dir: string, texts: string[]) {
	vi.spyOn(windows, "windowsSystemDirectory").mockReturnValue(dir);
	vi.spyOn(history, "openHistory").mockResolvedValue({
		account: dir,
		group: "1234",
		groupName: "yellowomp",
		close() {},
		get tail() {
			return texts.length;
		},
		after: cursor => texts.map((_, i) => i + 1).filter(id => id > cursor),
		messages: ids => ids.map(id => ({ id, time: 0, text: texts[id - 1], files: "W10=" })),
	});
	vi.spyOn(replies, "findReplyCli").mockReturnValue(["test"]);
	return vi.spyOn(replies, "sendReply").mockResolvedValue(undefined);
}

describe("WeLink session boundaries", () => {
	let runtime: ExtensionRuntime;
	let extension: Extension;
	let beforeSwitch: (() => Promise<{ cancel: boolean }>) | undefined;
	const h = useModeHarness({
		setup: async ({ dir, authStorage }) => {
			authStorage.keys.setRuntime("anthropic", "test-key");
			runtime = new ExtensionRuntime();
			extension = await loadExtensionFromFactory(
				pi => pi.on("session_before_switch", async () => beforeSwitch?.()),
				dir,
				new EventBus(),
				runtime,
				"welink-test-switch",
			);
		},
		session: ({ dir, sessionManager, modelRegistry }) => ({
			providerSessionId: "fixed-provider-id",
			extensionRunner: new ExtensionRunner([extension], runtime, dir, sessionManager, modelRegistry),
		}),
	});

	it("keeps pending input after a rejected fork and skips ambiguous messages after an offline switch", async () => {
		const texts: string[] = [];
		let online = true;
		vi.spyOn(history, "clientPid").mockImplementation(async () => (online ? "123" : undefined));
		const sent = mockChatHistory(h.dir, texts).mock.calls;
		await h.mode.init({ suppressWelcomeIntro: true });
		const warnings = vi.spyOn(h.mode, "showWarning");
		await withEnv({ WELINK_DB_KEY: "test" }, () => startYellowChat(h.mode));
		h.mode.yellowChat!.command("on");
		texts.push("pending", "/status");
		await h.term.waitFor(() => sent.length === 1, 3000);
		expect(sent[0][3]).toContain("忙碌");
		await expect(h.session.fork("missing-entry")).rejects.toThrow("Invalid entry");
		texts.push("/stop");
		await h.term.waitFor(() => sent.length === 2, 3000);
		expect(sent[1][3]).toContain("已取消待提交");
		texts.push("/new");
		await h.term.waitFor(() => sent.length === 3, 3000);
		expect(sent[2][3]).toContain("已新建会话");
		online = false;
		texts.push("/pwd");
		await h.term.waitFor(() => warnings.mock.calls.some(([text]) => text.includes("暂停收发")), 4000);
		await h.mode.handleNewCommand();
		texts.push("/help");
		online = true;
		await h.term.waitFor(() => warnings.mock.calls.some(([text]) => text.includes("请重新发送")), 7000);
		texts.push("/pwd");
		await h.term.waitFor(() => sent.length > 3, 3000);
		expect(sent.slice(3).map(call => call[3])).toEqual([h.dir]);
	}, 20000);

	it.each([true, false])("waits to send remaining segments during a switch (commit=%s)", async commit => {
		const continuing = Promise.withResolvers<void>();
		const finishReply = Promise.withResolvers<void>();
		const finishSegment = Promise.withResolvers<void>();
		const switchEntered = Promise.withResolvers<void>();
		const finishSwitch = Promise.withResolvers<void>();
		const segmentChecked = Promise.withResolvers<void>();
		beforeSwitch = async () => {
			switchEntered.resolve();
			await finishSwitch.promise;
			return { cancel: !commit };
		};
		h.session.agent.streamFn = createMockModel({
			responses: [
				{ content: ["Long reply"] },
				async () => {
					continuing.resolve();
					await finishReply.promise;
					return { content: ["Next reply"] };
				},
				{ content: ["Later reply"] },
			],
		}).stream;
		vi.spyOn(history, "clientPid").mockResolvedValue("123");
		const sent: string[] = [];
		mockChatHistory(h.dir, [])
			.mockImplementationOnce(async (_cli, _env, _group, _text, current) => {
				sent.push("first segment");
				await finishSegment.promise;
				const readiness = current();
				segmentChecked.resolve();
				if (typeof readiness !== "boolean") await readiness;
				if (current() === true) sent.push("remaining segment");
				return undefined;
			})
			.mockImplementation(async (_cli, _env, _group, text) => {
				sent.push(text);
				return undefined;
			});

		let switching: Promise<boolean> | undefined;
		let run: Promise<boolean> | undefined;
		try {
			await h.mode.init({ suppressWelcomeIntro: true });
			await withEnv({ WELINK_DB_KEY: "test" }, () => startYellowChat(h.mode));
			h.mode.yellowChat!.command("on");
			await h.session.prompt("Start");
			await h.session.waitForRunEnd();
			await h.term.waitFor(() => sent.includes("first segment"));
			const id = h.session.sessionManager.getSessionId();
			if (!commit) {
				run = h.session.prompt("Continue in this session");
				await continuing.promise;
			}

			switching = h.session.newSession();
			await switchEntered.promise;
			finishSegment.resolve();
			await segmentChecked.promise;
			expect(sent).toEqual(["first segment"]);

			finishSwitch.resolve();
			expect(await switching).toBe(commit);
			expect(h.session.sessionManager.getSessionId() !== id).toBe(commit);
			if (commit) run = h.session.prompt("Start in the new session");
			finishReply.resolve();
			await run;
			await h.session.waitForRunEnd();
			await h.session.prompt("Send after the boundary");
			await h.session.waitForRunEnd();
			await h.term.waitFor(() => sent.includes("Later reply"));
			expect(sent).toEqual(
				commit
					? ["first segment", "Next reply", "Later reply"]
					: ["first segment", "remaining segment", "Next reply", "Later reply"],
			);
		} finally {
			finishSegment.resolve();
			finishReply.resolve();
			finishSwitch.resolve();
			beforeSwitch = undefined;
			await switching;
			await run;
		}
	});
});

describe("WeLink model input", () => {
	const h = useModeHarness({
		// The bare Agent converter does not project rich text like the coding-agent SDK does.
		agent: {
			convertToLlm,
			transformContext: async messages => wrapSteeringForModel(messages),
		},
		setup: ({ authStorage }) => {
			authStorage.keys.setRuntime("anthropic", "test-key");
		},
	});

	it.each(["idle", "steer"])("preserves yellow group text and image order at the model (%s)", async mode => {
		const entered = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const mock = createMockModel({
			responses:
				mode === "idle"
					? [{ content: ["Done"] }]
					: [
							async () => {
								entered.resolve();
								await finish.promise;
								return { content: ["Initial reply"] };
							},
							{ content: ["Done"] },
						],
		});
		h.session.agent.streamFn = mock.stream;
		await h.mode.init({ suppressWelcomeIntro: true });

		const imageFile = path.join(h.dir, "originalImgfiles", "example.png");
		await Bun.write(imageFile, Buffer.from(buildSampleImage().base64, "base64"));
		const files = Buffer.from(JSON.stringify([{ file_name: "example.png", file_path: imageFile }])).toString(
			"base64",
		);
		const batch = new ChatBatch();
		batch.append(
			[
				{ id: 1, time: 0, text: "before image", files: "" },
				{ id: 2, time: 0, text: "example.png", files },
				{ id: 3, time: 0, text: "after image", files: "" },
			],
			0,
		);

		const run = mode === "steer" ? h.session.prompt("Initial task") : undefined;
		try {
			if (run) await entered.promise;
			await batch.submit(h.mode, h.dir, () => true);
			finish.resolve();
			await run;
			await h.session.waitForRunEnd();
			const call = mock.calls[mode === "idle" ? 0 : 1];
			const input = call?.context.messages.findLast(message => message.role === "user")?.content;
			const order = Array.isArray(input)
				? input.flatMap(part => {
						if (part.type === "image") return ["image"];
						if (part.type === "text") return part.text.match(/before image|after image/g) ?? [];
						return [];
					})
				: input;
			expect(order).toEqual(["before image", "image", "after image"]);
		} finally {
			finish.resolve();
			await run;
		}
	});
});

describe("WeLink main chat", () => {
	const h = useModeHarness({
		setup: ({ authStorage }) => {
			authStorage.keys.setRuntime("anthropic", "test-key");
		},
	});
	it("pauses while a close awaits confirmation, resumes on refusal, and stops on confirmation", async () => {
		const mock = createMockModel({ responses: [{ content: ["still listening"] }] });
		h.session.agent.streamFn = mock.stream;
		const texts: string[] = [];
		vi.spyOn(history, "clientPid").mockResolvedValue("123");
		mockChatHistory(h.dir, texts);
		await h.mode.init({ suppressWelcomeIntro: true });
		await withEnv({ WELINK_DB_KEY: "test" }, () => startYellowChat(h.mode));
		const entered = Promise.withResolvers<void>();
		const close = Promise.withResolvers<boolean>();
		vi.spyOn(h.session, "confirmClose")
			.mockImplementationOnce(async () => {
				entered.resolve();
				return close.promise;
			})
			.mockResolvedValueOnce(true);
		vi.spyOn(postmortem, "quit").mockResolvedValue(undefined);
		const closing = h.mode.shutdown();
		try {
			await entered.promise;
			texts.push("still listening");
			// Let a real Bun.sleep-based poll tick observe the pending close before refusal.
			await Bun.sleep(1500);
			expect(mock.calls).toHaveLength(0);
			close.resolve(false);
			await closing;
			await h.term.waitFor(() => mock.calls.length === 1, 6000);
			expect(JSON.stringify(mock.calls[0].context.messages)).toContain("still listening");
			await h.session.waitForRunEnd();
		} finally {
			close.resolve(false);
			await closing;
		}

		await h.mode.shutdown();
		await h.term.waitFor(() => !h.mode.yellowChat, 3000);
	}, 20000);

	it("handles phone commands only during takeover and never submits them to the model", async () => {
		const mock = createMockModel({ responses: [{ content: ["ordinary input"] }] });
		h.session.agent.streamFn = mock.stream;
		const texts: string[] = [];
		vi.spyOn(history, "clientPid").mockResolvedValue("123");
		const send = mockChatHistory(h.dir, texts);
		await h.mode.init({ suppressWelcomeIntro: true });
		await withEnv({ WELINK_DB_KEY: "test" }, () => startYellowChat(h.mode));
		h.mode.yellowChat!.command("on");
		const id = h.session.sessionId;
		texts.push("【OMP】\n/new", "/help", "/pwd", "/status", "/stop", "/new extra", "/move 1");
		await h.term.waitFor(() => send.mock.calls.length >= 6, 3000);
		const results = send.mock.calls.map(call => call[3]);
		expect(results[0]).toContain("/move");
		expect(results[1]).toBe(h.dir);
		expect(results[2]).toContain(h.model.id);
		expect(results[3]).toContain("没有运行");
		expect(results[4]).toContain("不接受参数");
		expect(results[4]).toContain("用法：/new");
		expect(results[5]).toContain("/list");
		expect(h.session.sessionId).toBe(id);
		texts.push("待取消", "/stop");
		await h.term.waitFor(() => send.mock.calls.length >= 7, 3000);
		expect(send.mock.calls[6][3]).toContain("已取消待提交");
		texts.push("/new");
		await h.term.waitFor(() => send.mock.calls.length >= 8, 3000);
		expect(h.session.sessionId).not.toBe(id);
		expect(h.mode.yellowChat?.on).toBe(true);
		expect(mock.calls).toHaveLength(0);
		h.mode.yellowChat!.command("off");
		texts.push("/new");
		await h.term.waitFor(() => mock.calls.length === 1, 5000);
		expect(JSON.stringify(mock.calls[0].context.messages)).toContain("/new");
		expect(send.mock.calls).toHaveLength(8);
		expect(JSON.stringify(mock.calls[0].context.messages)).not.toContain("待取消");
	}, 15000);

	it("sends only messages completed during takeover, without replay on re-enable", async () => {
		h.session.agent.streamFn = createMockModel({
			responses: ["local", "first", "private", "last"].map(text => ({ content: [text] })),
		}).stream;
		vi.spyOn(history, "clientPid").mockResolvedValue("123");
		const send = mockChatHistory(h.dir, []);
		await h.mode.init({ suppressWelcomeIntro: true });
		await withEnv(
			{ WELINK_DB_KEY: "synthetic-key", weLink_Db_Key: "synthetic-key", WELINK_TEST_MARKER: "keep" },
			async () => {
				await startYellowChat(h.mode);
				expect(process.env.WELINK_DB_KEY).toBe("synthetic-key");
			},
		);
		for (const state of ["off", "on", "off", "on"]) {
			h.mode.yellowChat!.command(state);
			await h.session.prompt("start");
			await h.session.waitForRunEnd();
		}
		await h.term.waitFor(() => send.mock.calls.some(call => call[3] === "last"));
		expect(send.mock.calls.map(call => call[3])).toEqual(["first", "last"]);
		for (const [, env] of send.mock.calls) {
			expect(env.WELINK_TEST_MARKER).toBe("keep");
			expect(Object.keys(env).some(key => key.toUpperCase() === "WELINK_DB_KEY")).toBe(false);
		}
	});

	it("resumes intake without replaying a failed reply", async () => {
		const mock = createMockModel({
			responses: [{ content: ["First answer"] }, { content: ["Next answer"] }],
		});
		h.session.agent.streamFn = mock.stream;
		const texts: string[] = [];
		vi.spyOn(history, "clientPid").mockResolvedValue("123");
		const send = mockChatHistory(h.dir, texts).mockResolvedValueOnce("timeout");
		await h.mode.init({ suppressWelcomeIntro: true });
		const warnings = vi.spyOn(h.mode, "showWarning");
		await withEnv({ WELINK_DB_KEY: "test" }, () => startYellowChat(h.mode));
		h.mode.yellowChat!.command("on");

		await h.session.prompt("First question");
		await h.session.waitForRunEnd();
		await h.term.waitFor(() => warnings.mock.calls.some(([text]) => text.includes("回复超时")));

		texts.push("Next question, from WeLink");
		await h.term.waitFor(() => send.mock.calls.some(call => call[3] === "Next answer"), 5000);
		await h.session.waitForRunEnd();
		expect(mock.calls).toHaveLength(2);
		expect(JSON.stringify(mock.calls[1].context.messages)).toContain("Next question, from WeLink");
		expect(send.mock.calls.map(call => call[3])).toEqual(["First answer", "Next answer"]);
		expect(warnings.mock.calls.map(([text]) => text)).toContain("WeLink 回复超时，未自动重发");
	}, 10000);

	it("rejects /new while running and interrupts the active answer with /stop", async () => {
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		h.session.agent.streamFn = createMockModel({
			responses: [
				async () => {
					started.resolve();
					await finish.promise;
					return { content: ["cancelled"] };
				},
			],
		}).stream;
		await h.mode.init({ suppressWelcomeIntro: true });
		const commands = new YellowCommands(["test"]);
		const clear = vi.fn();
		h.mode.yellowChat = { on: true, command() {}, clear };
		const run = (text: string, files = "") => commands.run(h.mode, { id: 1, time: 0, text, files }, true, () => true);
		const task = h.session.prompt("working");
		try {
			await started.promise;
			expect(await run("/status")).toContain("忙碌");
			expect(await run("/new")).toContain("忙碌");
			expect(await run("/stop", Buffer.from("[{").toString("base64"))).toBeUndefined();
			expect(clear).not.toHaveBeenCalled();
			const stopping = run("/stop");
			finish.resolve();
			expect(await stopping).toContain("已中断");
			expect(clear).toHaveBeenCalledTimes(1);
		} finally {
			finish.resolve();
			await task;
		}
		expect(h.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
	});

	it.each(["queued", "preparing the next request"])(
		"/stop cancels a group steer while %s without discarding a local steer",
		async stage => {
			const started = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			const preparing = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const groupText = "补充群消息";
			const localText = "Keep this local input";
			const mock = createMockModel({
				responses: [
					async () => {
						started.resolve();
						await finish.promise;
						return { content: ["Initial reply"] };
					},
					{ content: ["Local reply"] },
				],
			});
			h.session.agent.streamFn = mock.stream;
			await h.mode.init({ suppressWelcomeIntro: true });
			const removeHook =
				stage === "preparing the next request"
					? h.session.agent.addBeforeModelCall(async context => {
							if (!JSON.stringify(context.messages).includes(groupText)) return;
							preparing.resolve();
							await release.promise;
						})
					: undefined;
			const run = h.session.prompt("Initial task");
			try {
				await started.promise;
				const batch = new ChatBatch();
				batch.append([{ id: 1, time: 0, text: groupText, files: "" }], 0);
				await batch.submit(h.mode, h.dir, () => true);
				expect(batch.messages).toEqual([]);
				await h.session.sendUserMessage(localText, { deliverAs: "steer" });
				if (removeHook) {
					finish.resolve();
					await preparing.promise;
				}
				const stopping = new YellowCommands(["test"]).run(
					h.mode,
					{ id: 2, time: 0, text: "/stop", files: "" },
					false,
					() => true,
				);
				finish.resolve();
				release.resolve();
				expect(await stopping).toContain("已中断");
				await h.term.waitFor(() => mock.calls.length >= 2);
				await h.session.waitForRunEnd();
				expect(mock.calls).toHaveLength(2);
				const sent = JSON.stringify(mock.calls[1].context.messages);
				expect(sent).toContain(localText);
				expect(sent).not.toContain(groupText);
			} finally {
				removeHook?.();
				finish.resolve();
				release.resolve();
				await run;
			}
		},
	);

	it("moves only to a valid number from this takeover's directory list while idle", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		const dir = path.join(h.dir, "project");
		await Bun.write(path.join(dir, "file"), "");
		const sessionsRoot = path.join(h.dir, "history");
		await Bun.write(
			path.join(sessionsRoot, "bucket", "history.jsonl"),
			[
				JSON.stringify({ type: "session", id: "test", timestamp: new Date().toISOString(), cwd: dir }),
				JSON.stringify({ type: "message", id: "1", message: { role: "user", content: "test", timestamp: 1 } }),
			].join("\n"),
		);
		const projects = await listing.listRecentProjects(Infinity, { sessionsRoot });
		vi.spyOn(listing, "listRecentProjects")
			.mockResolvedValueOnce(projects)
			.mockResolvedValueOnce([{ ...projects[0], cwd: h.dir }])
			.mockResolvedValue([]);
		const move = vi.spyOn(h.mode, "handleMoveCommand").mockResolvedValue(undefined);
		const commands = new YellowCommands(["test"]);
		const run = (text: string, pending = false, files = "") =>
			commands.run(h.mode, { id: 1, time: 0, text, files }, pending, () => true);
		expect(await run("/list")).toContain(dir);
		for (const arg of ["", "0", "-1", "1.5", "1 2", dir, "2"]) await run("/move " + arg);
		await run("/move 1", true);
		expect(await run("/move 1", false, Buffer.from('[{"file_name":"a.png"}]').toString("base64"))).toBeUndefined();
		expect(await run("/welink off")).toBeUndefined();
		expect(move).not.toHaveBeenCalled();
		await run("/move 1");
		expect(move).toHaveBeenCalledWith(dir);
		await run("/list");
		expect(await run("/move 1", true)).toContain("忙碌");
		expect(await run("/move 1")).toContain("已在当前目录");
		await run("/list");
		await run("/move 1");
		expect(move).toHaveBeenCalledTimes(1);
	});

	it("backs off rejected chat inputs, warns once and resumes after admission", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		const warn = vi.spyOn(h.mode, "showWarning");
		const prompt = vi
			.spyOn(h.session, "prompt")
			.mockRejectedValueOnce(new Error("offline"))
			.mockRejectedValueOnce(new Error("offline"))
			.mockImplementationOnce(async (_, options) => {
				options?.onGoalQueueDelivered?.();
				return true;
			});
		const batch = new ChatBatch();
		batch.append([{ id: 1, time: 0, files: "", text: "retry" }], 0);
		const submit = () => batch.submit(h.mode, h.dir, () => true);
		await submit();
		expect(batch.ready(Date.now() + 1000)).toBe(false);
		expect(batch.ready(Date.now() + 10000)).toBe(true);
		await submit();
		expect(warn).toHaveBeenCalledTimes(1);
		await submit();
		expect(prompt).toHaveBeenCalledTimes(3);
		expect(batch.messages).toHaveLength(0);
		batch.append([{ id: 2, time: 0, files: "", text: "new" }], 0);
		expect(batch.ready(2000)).toBe(true);
	});

	it("adds a single request-only developer message while WeLink takeover is on", async () => {
		const mock = createMockModel({ responses: Array.from({ length: 4 }, () => ({ content: ["Done"] })) });
		h.session.agent.streamFn = mock.stream;
		let on = false;
		const remove = installReplyFormat(h.session.agent, () => on);
		try {
			for (const enabled of [false, true, true, false]) {
				on = enabled;
				await h.session.prompt("hello");
			}
			const reminder = mock.calls[1].context.messages.at(-1)!;
			expect(reminder.role).toBe("developer");
			const matches = (m: { role: string; content?: unknown }) =>
				m.role === "developer" && m.content === reminder.content;
			expect(mock.calls.map(call => call.context.messages.filter(matches).length)).toEqual([0, 1, 1, 0]);
			expect(h.session.messages.some(matches)).toBe(false);
		} finally {
			remove();
		}
	});

	it("keeps /welink local from the first submission even when connection setup fails", async () => {
		const mock = createMockModel({ responses: [{ content: ["unexpected model reply"] }] });
		h.session.agent.streamFn = mock.stream;
		await withEnv({ WELINK_DB_KEY: undefined }, () =>
			h.mode.init({ suppressWelcomeIntro: true, beforeSubmitReady: () => startYellowChat(h.mode) }),
		);
		const warn = vi.spyOn(h.mode, "showWarning");
		h.mode.composer.setText("/welink on");
		h.term.press("enter");
		await h.term.waitFor(() => warn.mock.calls.some(([message]) => message.includes("WELINK_DB_KEY")));
		expect(mock.calls).toHaveLength(0);
	});

	it("preserves bare exit and confirmation without letting local tasks through takeover", async () => {
		const mock = createMockModel({ responses: [{ content: ["ready"] }] });
		h.session.agent.streamFn = mock.stream;
		await h.mode.init({ suppressWelcomeIntro: true });
		const quit = vi.spyOn(h.mode, "shutdown").mockResolvedValue(undefined);
		const enter = async (text: string) => {
			h.mode.composer.setText(text);
			h.term.press("enter");
			await h.term.settle();
		};
		await enter("exit");
		expect(quit).toHaveBeenCalledTimes(1);
		h.mode.yellowChat = { on: true, command() {} };
		await enter(" exit");
		expect(quit).toHaveBeenCalledTimes(1);
		await enter("q");
		expect(quit).toHaveBeenCalledTimes(2);
		await h.session.prompt("first turn");
		cfgBareSlashCommands.set(Settings.instance, true);
		await enter("queue");
		await enter("queue");
		expect(h.mode.composer.text()).toBe("queue");
		await enter("quit");
		expect(quit).toHaveBeenCalledTimes(2);
		expect(h.term.text()).toContain("Enter again to run /quit");
		await enter("quit");
		expect(quit).toHaveBeenCalledTimes(3);
		expect(mock.calls).toHaveLength(1);
	});

	it("keeps local queue requests in the editor during takeover without blocking controls", async () => {
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const mock = createMockModel({
			responses: [
				async () => {
					started.resolve();
					await finish.promise;
					return { content: ["First answer"] };
				},
				{ content: ["Follow-up answer"] },
			],
		});
		h.session.agent.streamFn = mock.stream;
		let takeover = true;
		h.mode.yellowChat = {
			get on() {
				return takeover;
			},
			command(args) {
				if (args === "off") takeover = false;
			},
			clear() {},
		};
		await h.mode.init({ suppressWelcomeIntro: true });
		const run = h.session.prompt("Already running");
		try {
			await started.promise;
			const request = "/queue Local follow-up";
			for (const key of ["enter", "ctrl+q"]) {
				h.mode.composer.setText(request);
				h.term.press(key);
				await h.term.settle();
				expect(h.mode.composer.text()).toBe(request);
				expect(h.session.agent.peekFollowUpQueue()).toHaveLength(0);
			}
			expect(h.term.text()).toContain("/welink off");

			h.mode.composer.setText("/display clean");
			h.term.press("enter");
			await h.term.waitFor(() => h.mode.displayMode === "clean");

			h.mode.composer.setText("/settings unexpected");
			h.term.press("enter");
			await h.term.settle();
			expect(h.mode.composer.text()).toBe("/settings unexpected");
			expect(h.session.agent.peekSteeringQueue()).toHaveLength(0);

			h.mode.composer.setText("/switch");
			h.term.press("enter");
			await h.term.waitFor(rows => rows.some(row => /switch model/i.test(row)));
			h.term.press("escape");
			await h.term.settle();

			h.mode.composer.setText("/welink off");
			h.term.press("enter");
			await h.term.waitFor(() => !takeover);
			h.mode.composer.setText(request);
			h.term.press("enter");
			await h.term.waitFor(() => h.session.agent.peekFollowUpQueue().length > 0);
			expect(JSON.stringify(h.session.agent.peekFollowUpQueue())).toContain("Local follow-up");
		} finally {
			finish.resolve();
			await run;
		}
	});

	it("keeps the receiver through a refused close but stops it before shutdown waits for cleanup", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		const started = Promise.withResolvers<AbortSignal>();
		vi.spyOn(transfer, "createCollector").mockReturnValue(async signal => {
			started.resolve(signal);
			const stopped = Promise.withResolvers<void>();
			signal.addEventListener("abort", () => stopped.resolve(), { once: true });
			await stopped.promise;
		});
		vi.spyOn(postmortem, "quit").mockResolvedValue(undefined);
		vi.spyOn(h.session, "confirmClose").mockResolvedValueOnce(false).mockResolvedValueOnce(true);
		startWeLink(h.mode);
		const signal = await started.promise;
		await h.mode.shutdown();
		expect(signal.aborted).toBe(false);
		const closing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(h.mode.collabController, "shutdown").mockImplementation(async () => {
			closing.resolve();
			await release.promise;
		});
		const quit = h.mode.shutdown();
		try {
			await closing.promise;
			expect(signal.aborted).toBe(true);
		} finally {
			release.resolve();
			await quit;
		}
	});

	it("submits the received task to the main model while preserving the local draft", async () => {
		const mock = createMockModel({ responses: [{ content: ["WeLink test completed"] }] });
		h.session.agent.streamFn = mock.stream;
		await h.mode.init({ suppressWelcomeIntro: true });
		h.mode.composer.setText("unfinished local draft");
		vi.spyOn(h.session.settings, "getAgentDir").mockReturnValue(h.dir);
		const zip = Buffer.from(await encodeArchive("zip", [["task.md", "WeLink test request"]]));
		vi.spyOn(transfer, "createCollector").mockReturnValue(async (_, save) => save(zip));
		startWeLink(h.mode);
		await h.term.waitFor(rows => rows.join("\n").includes("WeLink test completed"));
		expect(mock.calls).toHaveLength(1);
		expect(JSON.stringify(mock.calls[0].context.messages)).toContain("WeLink test request");
		expect(h.mode.composer.text()).toBe("unfinished local draft");
	});
	it("renders an image-only WeLink message with a numbered chip and a decodable SIXEL preview", async () => {
		Object.assign(h.term.memory.options.env!, { PI_FORCE_IMAGE_PROTOCOL: "sixel" });
		h.session.agent.streamFn = createMockModel({ responses: [{ content: ["Done"] }] }).stream;
		await h.mode.init({ suppressWelcomeIntro: true });
		const { base64, mimeType } = buildSampleImage();
		await mainChatSender(h.mode, () => true)({ text: "", images: [{ type: "image", data: base64, mimeType }] }, () =>
			h.mode.showStatus("WeLink 收到新消息"),
		);
		const preview = () => /\x1bP[^\x1b]*?q[^\x1b]*\x1b\\/.exec(h.term.memory.output.join(""))?.[0];
		await h.term.waitFor(() => !!preview());
		expect(h.term.text()).toContain("#1");
		const png = decodeSixelToPng(Buffer.from(preview()!));
		const { width, height } = await new Bun.Image(png).metadata();
		expect(width / height).toBeCloseTo(192 / 128, 1);
	});

	it("steers a running main turn without waiting for its response", async () => {
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const mock = createMockModel({
			responses: [
				async () => {
					started.resolve();
					await finish.promise;
					return { content: ["First answer"] };
				},
				{ content: ["Steer accepted"] },
			],
		});
		h.session.agent.streamFn = mock.stream;
		await h.mode.init({ suppressWelcomeIntro: true });
		vi.spyOn(h.session.settings, "getAgentDir").mockReturnValue(h.dir);
		const zip = Buffer.from(await encodeArchive("zip", [["task.md", "Change direction"]]));
		vi.spyOn(transfer, "createCollector").mockReturnValue(async (_, save) => save(zip));
		const run = h.session.prompt("Initial task");
		try {
			await started.promise;
			startWeLink(h.mode);
			await h.term.waitFor(() => h.session.agent.peekSteeringQueue().length > 0);
			expect(JSON.stringify(h.session.agent.peekSteeringQueue())).toContain("Change direction");
			expect(h.session.agent.peekFollowUpQueue()).toHaveLength(0);
		} finally {
			finish.resolve();
			await run;
		}
	});
});

describe("WeLink while main waits on background work", () => {
	let jobs: AsyncJobManager;
	const h = useModeHarness({
		setup: ({ authStorage }) => {
			authStorage.keys.setRuntime("anthropic", "test-key");
		},
		session: () => {
			jobs = new AsyncJobManager({});
			return { agentId: "Main", asyncJobManager: jobs };
		},
	});

	it.each(["Esc", "/stop"])(
		"sends progress and a steer reply before background work ends, without replay after %s",
		async stop => {
			const mock = createMockModel({
				responses: [
					{ content: ["Waiting for the job"] },
					{ content: ["Still waiting"] },
					{ content: ["Next answer"] },
				],
			});
			h.session.agent.streamFn = mock.stream;
			await h.mode.init({ suppressWelcomeIntro: true });
			vi.spyOn(history, "clientPid").mockResolvedValue("123");
			const send = mockChatHistory(h.dir, []);
			await withEnv({ WELINK_DB_KEY: "test" }, () => startYellowChat(h.mode));
			h.mode.yellowChat!.command("on");
			const sent = () => send.mock.calls.map(call => call[3]);
			const gate = Promise.withResolvers<string>();
			jobs.register("bash", "background job", () => gate.promise, { ownerId: "Main" });
			try {
				await h.session.prompt("Start work");
				await h.term.waitFor(() => h.mode.eventController.isAwaitingAsyncWork());
				let admissions = 0;
				await h.term.waitFor(() => sent().length === 1);
				expect(sent()).toEqual(["Waiting for the job"]);
				const text = stop === "Esc" ? "/welink off" : "进度";
				await mainChatSender(h.mode, () => true)({ text, images: [] }, () => admissions++);
				await h.term.waitFor(() => sent().length === 2 && h.mode.eventController.isAwaitingAsyncWork());
				expect(admissions).toBe(1);
				expect(JSON.stringify(mock.calls[1].context.messages)).toContain(text);
				expect(sent()).toEqual(["Waiting for the job", "Still waiting"]);
				if (stop === "Esc") h.term.press("escape");
				else {
					const result = await new YellowCommands(["test"]).run(
						h.mode,
						{ id: 1, time: 0, text: stop, files: "" },
						false,
						() => true,
					);
					expect(result).toContain("已停止等待");
				}
				await h.term.waitFor(() => !h.session.isRunActive);
				gate.resolve("finished");
				await jobs.waitForAll();
				await jobs.drainDeliveries();
				await h.session.waitForRunEnd();
				expect(sent()).toEqual(["Waiting for the job", "Still waiting"]);
				await h.session.prompt("Next request");
				await h.session.waitForRunEnd();
				await h.term.waitFor(() => sent().includes("Next answer"));
				expect(sent()).toEqual(["Waiting for the job", "Still waiting", "Next answer"]);
			} finally {
				gate.resolve("finished");
				await jobs.dispose();
			}
		},
	);
});

it("rejects --welink without the company environment, even alongside --offline", async () => {
	const cli = path.resolve(import.meta.dir, "../src/cli.ts");
	const proc = Bun.spawn([process.execPath, cli, "--offline", "--welink"], {
		env: { ...process.env, OMP_OFFLINE: "0" },
		stdin: "ignore",
		stdout: "ignore",
		stderr: "pipe",
	});
	const diagnostic = await new Response(proc.stderr).text();
	expect(await proc.exited).not.toBe(0);
	expect(diagnostic).toContain("OMP_OFFLINE=1");
});

it("rejects inline WeLink values without consuming normal prompts", () => {
	for (const flag of ["--welink=false", "--welink=0", "--welink=", "--welink=true"]) {
		const parsed = parseArgs([flag]);
		expect(parsed.welink).toBeUndefined();
		expect(parsed.invalidFlagValues[0]).toContain("--welink");
	}
	expect(parseArgs(["--welink", "task"])).toMatchObject({ welink: true, messages: ["task"] });
	expect(parseArgs(["--", "--welink=false"]).messages).toEqual(["--welink=false"]);
});
