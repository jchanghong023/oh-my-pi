import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { decodeSixelToPng } from "@oh-my-pi/pi-natives";
import { getProjectDir, postmortem, setProjectDir } from "@oh-my-pi/pi-utils";
import { encodeArchive } from "@oh-my-pi/pi-utils/ar";
import { isFileLockHeld } from "@oh-my-pi/pi-utils/file-lock";
import * as windows from "@oh-my-pi/pi-utils/windows-system-program";
import { AsyncJobManager } from "../src/async/job-manager";
import { parseArgs } from "../src/cli/args";
import { Settings } from "../src/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../src/extensibility/extensions/runner";
import type { Extension } from "../src/extensibility/extensions/types";
import { CommandController } from "../src/modes/controllers/command-controller";
import { cfgBareSlashCommands } from "../src/modes/settings";
import { buildSampleImage } from "../src/modes/view-model/apps/debug/protocol-probe";
import { convertToLlm, wrapSteeringForModel } from "../src/session/messages";
import * as listing from "../src/session/session-listing";
import { EventBus } from "../src/utils/event-bus";
import { parseYellowCommand, YellowCommands } from "../src/welink/yellow-commands";
import * as history from "../src/welink/yellow-history";
import * as replies from "../src/welink/yellow-reply";
import * as transfer from "../src/welink/green-trans";
import { mainChatSender, startWeLink } from "../src/welink";
import { ChatBatch, startYellowChat } from "../src/welink/yellow-chat";
import { stubTool } from "./helpers/agent-session-setup";
import { nativeShell } from "./helpers/native-shell";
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
		// Switch while the old history is still readable, before the listener detects the exit.
		expect(warnings.mock.calls.some(([text]) => text.includes("暂停收发"))).toBe(false);
		await h.mode.handleNewCommand();
		await h.term.waitFor(() => warnings.mock.calls.some(([text]) => text.includes("暂停收发")), 4000);
		texts.push("/help");
		online = true;
		await h.term.waitFor(() => warnings.mock.calls.some(([text]) => text.includes("请重新发送")), 7000);
		texts.push("/pwd");
		await h.term.waitFor(() => sent.length > 3, 3000);
		expect(sent.slice(3).map(call => call[3])).toEqual([h.dir]);
	}, 20000);

	it("skips ambiguous messages when reconnect polling straddles a session switch", async () => {
		const probeStarted = Promise.withResolvers<void>();
		const probe = Promise.withResolvers<string>();
		vi.spyOn(history, "clientPid")
			.mockResolvedValueOnce("123")
			.mockImplementationOnce(() => {
				probeStarted.resolve();
				return probe.promise;
			})
			.mockResolvedValue("456");
		const texts: string[] = [];
		const send = mockChatHistory(h.dir, texts);
		await h.mode.init({ suppressWelcomeIntro: true });
		const warn = vi.spyOn(h.mode, "showWarning");
		await withEnv({ WELINK_DB_KEY: "test" }, () => startYellowChat(h.mode));
		h.mode.yellowChat!.command("on");
		try {
			await probeStarted.promise;
			await h.mode.handleNewCommand();
			texts.push("/help"); // Sent to the old session, only synced to local history after the switch.
		} finally {
			probe.resolve("456");
		}
		await h.term.waitFor(() => warn.mock.calls.some(([text]) => text.includes("请重新发送")), 3000);
		texts.push("/pwd");
		await h.term.waitFor(() => send.mock.calls.some(call => call[3] === h.dir), 3000);
		expect(send.mock.calls.map(call => call[3])).toEqual([h.dir]);
	}, 15000);

	it("receives the first message immediately after Fork from here in the native turn menu", async () => {
		const texts: string[] = [];
		const model = createMockModel({ responses: [{ content: ["ready"] }, { content: ["received"] }] });
		h.session.agent.streamFn = model.stream;
		vi.spyOn(history, "clientPid").mockResolvedValue("123");
		mockChatHistory(h.dir, texts);
		await h.session.prompt("persist this session");
		await h.session.waitForRunEnd();
		await using ui = await nativeShell(h.mode.shell);
		await h.mode.renderInitialMessages();
		const prompt = ui.get(ui.node("row", "tools").parent!);
		expect(prompt.p.actions).toMatchObject({
			hold: expect.arrayContaining([expect.objectContaining({ id: "fork-turn" })]),
		});
		await withEnv({ WELINK_DB_KEY: "test" }, () => startYellowChat(h.mode));
		const status = vi.spyOn(h.mode, "showStatus");
		ui.send({ ev: "action", sf: ui.sf, id: prompt.id, act: "fork-turn" });
		await h.term.waitFor(() => status.mock.calls.some(([text]) => text.startsWith("Forked into a new session")));
		texts.push("first arrival after turn fork");
		await h.term.waitFor(() => model.calls.length === 2, 6000);
		expect(JSON.stringify(model.calls[1].context.messages)).toContain(texts[0]);
	}, 12000);

	it("receives a post-fork message before the next poll in receive-only mode", async () => {
		const texts: string[] = [];
		const model = createMockModel({ responses: [{ content: ["ready"] }, { content: ["received"] }] });
		h.session.agent.streamFn = model.stream;
		vi.spyOn(history, "clientPid").mockResolvedValue("123");
		mockChatHistory(h.dir, texts);
		await h.mode.init({ suppressWelcomeIntro: true });
		await h.session.prompt("persist this session");
		await h.session.waitForRunEnd();
		await withEnv({ WELINK_DB_KEY: "test" }, () => startYellowChat(h.mode));

		const original = h.mode.sessionManager.getSessionId();
		await new CommandController(h.mode, { environment: () => ({}) }).handleForkCommand();
		expect(h.mode.sessionManager.getSessionId()).not.toBe(original);
		texts.push("sent right after fork");
		await h.term.waitFor(() => model.calls.length === 2, 6000);
		expect(JSON.stringify(model.calls[1].context.messages)).toContain("sent right after fork");
	}, 10000);

	it.each([true, false])(
		"keeps queued phone commands only after a cancelled switch (commit=%s)",
		async commit => {
			const pendingList = Promise.withResolvers<listing.ProjectSummary[]>();
			const list = vi.spyOn(listing, "listRecentProjects").mockReturnValue(pendingList.promise);
			const texts: string[] = [];
			vi.spyOn(history, "clientPid").mockResolvedValue("123");
			const send = mockChatHistory(h.dir, texts);
			await h.mode.init({ suppressWelcomeIntro: true });
			await withEnv({ WELINK_DB_KEY: "test" }, () => startYellowChat(h.mode));
			h.mode.yellowChat!.command("on");
			texts.push("/list", "/pwd");
			beforeSwitch = async () => ({ cancel: !commit });
			try {
				await h.term.waitFor(() => list.mock.calls.length > 0, 3000);
				expect(await h.session.newSession()).toBe(commit);
			} finally {
				beforeSwitch = undefined;
				pendingList.resolve([]);
			}
			texts.push("/help");
			await h.term.waitFor(() => send.mock.calls.some(call => call[3].includes("/list 历史项目目录")), 4000);
			expect(send.mock.calls.slice(0, -1).map(call => call[3])).toEqual(commit ? [] : ["暂无历史项目", h.dir]);
		},
		8000,
	);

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

	it.each(["idle", "steer", "settles before admission"])(
		"preserves yellow group text and image order at the model (%s)",
		async mode => {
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

			const run = mode === "idle" ? undefined : h.session.prompt("Initial task");
			let queued = false;
			const stopWatching = h.session.subscribe(event => {
				if (event.type === "queue_update" && event.steering.some(text => text.includes("before image")))
					queued = true;
			});
			try {
				if (run) await entered.promise;
				if (mode === "settles before admission") {
					const send = h.session.sendUserMessage.bind(h.session);
					vi.spyOn(h.session, "sendUserMessage").mockImplementationOnce(async (...args) => {
						finish.resolve();
						await run;
						await h.session.waitForRunEnd();
						await send(...args);
					});
				}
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
				expect(queued).toBe(mode === "steer");
				expect(mock.calls).toHaveLength(mode === "idle" ? 1 : 2);
			} finally {
				stopWatching();
				finish.resolve();
				await run;
			}
		},
	);
});

describe("WeLink main chat", () => {
	const h = useModeHarness({
		setup: ({ authStorage }) => {
			authStorage.keys.setRuntime("anthropic", "test-key");
		},
	});
	it("keeps the chat connection until an in-flight send exits", async () => {
		const sendFinished = Promise.withResolvers<void>();
		const texts: string[] = [];
		vi.spyOn(history, "clientPid").mockResolvedValue("123");
		const send = mockChatHistory(h.dir, texts).mockImplementation(async () => {
			await sendFinished.promise;
			return undefined;
		});
		const lockPath = path.join(h.dir, "omp-yellow-welink-chat");
		await h.mode.init({ suppressWelcomeIntro: true });
		await withEnv({ WELINK_DB_KEY: "test" }, () => startYellowChat(h.mode));
		h.mode.yellowChat!.command("on");
		texts.push("/pwd");
		try {
			await h.term.waitFor(() => send.mock.calls.length > 0, 3000);
			h.mode.stop();
			// Let the real Bun.sleep-based polling loop reach its cleanup while the sender is still blocked.
			await Bun.sleep(1100);
			expect(isFileLockHeld(lockPath)).toBe(true);
		} finally {
			sendFinished.resolve();
		}
		await h.term.waitFor(() => !isFileLockHeld(lockPath), 3000);
	}, 8000);

	it("retries already seen IDs when a later poll omits an unread record", async () => {
		const texts: string[] = [];
		vi.spyOn(history, "clientPid").mockResolvedValue("123");
		const send = mockChatHistory(h.dir, texts);
		const reader = await history.openHistory("test", "yellowomp");
		const list = reader.after;
		let failed = false;
		vi.spyOn(reader, "after").mockImplementation(cursor => list(cursor).filter(id => !failed || id !== 2));
		const messages = reader.messages;
		vi.spyOn(reader, "messages").mockImplementation(ids => {
			if (!failed && ids.includes(2)) {
				failed = true;
				throw new history.TransferError("待发记录缺失，已保留待发编号");
			}
			return messages(ids);
		});
		await h.mode.init({ suppressWelcomeIntro: true });
		await withEnv({ WELINK_DB_KEY: "test" }, () => startYellowChat(h.mode));
		h.mode.yellowChat!.command("on");
		texts.push("/pwd");
		await h.term.waitFor(() => send.mock.calls.length === 1, 3000);
		texts.push("/help", "/status");
		await h.term.waitFor(() => send.mock.calls.some(call => call[3].startsWith("模型：")), 4000);
		expect(send.mock.calls.map(call => call[3])).toEqual([
			h.dir,
			expect.stringContaining("/list 历史项目目录"),
			expect.stringContaining("模型："),
		]);
	}, 8000);

	it("reports a changed identity even after a history read failure during reconnect", async () => {
		const texts: string[] = [];
		const pid = vi.spyOn(history, "clientPid").mockResolvedValue("123");
		const send = mockChatHistory(h.dir, texts);
		const reader = await history.openHistory("test", "yellowomp");
		await h.mode.init({ suppressWelcomeIntro: true });
		const warnings = vi.spyOn(h.mode, "showWarning");
		await withEnv({ WELINK_DB_KEY: "test" }, () => startYellowChat(h.mode));
		h.mode.yellowChat!.command("on");
		pid.mockResolvedValue("456");
		vi.spyOn(history, "openHistory")
			.mockRejectedValueOnce(new history.TransferError("读取 WeLink 历史库失败"))
			.mockResolvedValue({ ...reader, group: "5678" });
		texts.push("/pwd");
		await h.term.waitFor(() => warnings.mock.calls.some(([text]) => text.includes("读取 WeLink 历史库失败")), 7000);
		await h.term.waitFor(() => warnings.mock.calls.some(([text]) => text.includes("账号或群已变更")), 7000);
		expect(send).not.toHaveBeenCalled();
	}, 15000);

	it("keeps replies while a close awaits confirmation, resumes intake on refusal, and stops on confirmation", async () => {
		const generating = Promise.withResolvers<void>();
		const finishReply = Promise.withResolvers<void>();
		const mock = createMockModel({
			responses: [
				async () => {
					generating.resolve();
					await finishReply.promise;
					return { content: ["finished during close"] };
				},
				{ content: ["still listening"] },
			],
		});
		h.session.agent.streamFn = mock.stream;
		const texts: string[] = [];
		vi.spyOn(history, "clientPid").mockResolvedValue("123");
		const send = mockChatHistory(h.dir, texts);
		await h.mode.init({ suppressWelcomeIntro: true });
		await withEnv({ WELINK_DB_KEY: "test" }, () => startYellowChat(h.mode));
		h.mode.yellowChat!.command("on");
		const run = h.session.prompt("in progress");
		await generating.promise;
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
			expect(mock.calls).toHaveLength(1);
			finishReply.resolve();
			await run;
			await h.session.waitForRunEnd();
			close.resolve(false);
			await closing;
			await h.term.waitFor(() => send.mock.calls.length === 2, 6000);
			expect(send.mock.calls.map(call => call[3])).toEqual(["finished during close", "still listening"]);
			expect(JSON.stringify(mock.calls[1].context.messages)).toContain("still listening");
			await h.session.waitForRunEnd();
		} finally {
			finishReply.resolve();
			close.resolve(false);
			await run;
			await closing;
		}

		await h.mode.shutdown();
		await h.term.waitFor(() => !h.mode.yellowChat, 3000);
	}, 20000);

	it("keeps polling, batching and stopping during a slow directory listing", async () => {
		const pendingList = Promise.withResolvers<listing.ProjectSummary[]>();
		const list = vi.spyOn(listing, "listRecentProjects").mockReturnValue(pendingList.promise);
		const mock = createMockModel({ responses: [{ content: ["合批完成"] }] });
		h.session.agent.streamFn = mock.stream;
		const texts: string[] = [];
		vi.spyOn(history, "clientPid").mockResolvedValue("123");
		const send = mockChatHistory(h.dir, texts);
		await h.mode.init({ suppressWelcomeIntro: true });
		await withEnv({ WELINK_DB_KEY: "test" }, () => startYellowChat(h.mode));
		h.mode.yellowChat!.command("on");
		texts.push("第一条", "/list");
		try {
			await h.term.waitFor(() => list.mock.calls.length > 0, 3000);
			texts.push("第二条");
			await h.term.waitFor(() => send.mock.calls.some(call => call[3] === "合批完成"), 5000);
			await h.session.waitForRunEnd();
			expect(mock.calls).toHaveLength(1);
			expect(JSON.stringify(mock.calls[0].context.messages)).toMatch(/第一条.*第二条/);
			texts.push("待取消", "/stop");
			await h.term.waitFor(() => send.mock.calls.some(call => call[3].includes("已取消待提交")), 3000);
			h.mode.yellowChat!.command("off");
			h.mode.yellowChat!.command("on");
		} finally {
			pendingList.resolve([]);
		}
		texts.push("/pwd");
		await h.term.waitFor(() => send.mock.calls.some(call => call[3] === h.dir), 3000);
		expect(send.mock.calls.map(call => call[3])).toEqual(["合批完成", "已取消待提交的群消息", h.dir]);
	}, 16000);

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
		texts.push("【OMP】\n/new", "/stop", "/new extra", "/move 1");
		await h.term.waitFor(() => send.mock.calls.length >= 3, 3000);
		const results = send.mock.calls.map(call => call[3]);
		expect(results[0]).toContain("没有运行");
		expect(results[1]).toContain("不接受参数");
		expect(results[1]).toContain("用法：/new");
		expect(results[2]).toContain("/list");
		expect(h.session.sessionId).toBe(id);
		texts.push("待取消", "/stop");
		await h.term.waitFor(() => send.mock.calls.length >= 4, 3000);
		expect(send.mock.calls[3][3]).toContain("已取消待提交");
		vi.spyOn(listing, "listRecentProjects").mockResolvedValue([]);
		texts.push("/list", "/new", "新建前的旧输入");
		await h.term.waitFor(() => send.mock.calls.some(call => call[3].includes("已新建会话")), 3000);
		const replyCount = send.mock.calls.length;
		expect(h.session.sessionId).not.toBe(id);
		expect(h.mode.yellowChat?.on).toBe(true);
		expect(mock.calls).toHaveLength(0);
		h.mode.yellowChat!.command("off");
		texts.push("/new");
		await h.term.waitFor(() => mock.calls.length === 1, 5000);
		expect(JSON.stringify(mock.calls[0].context.messages)).toContain("/new");
		expect(send.mock.calls).toHaveLength(replyCount);
		expect(JSON.stringify(mock.calls[0].context.messages)).not.toMatch(/待取消|新建前的旧输入/);
	}, 15000);

	it("applies request-only formatting and sends replies only during takeover, without replay on re-enable", async () => {
		const mock = createMockModel({
			responses: ["local", "first", "second", "private", "last"].map(text => ({ content: [text] })),
		});
		h.session.agent.streamFn = mock.stream;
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
		for (const state of ["off", "on", "on", "off", "on"]) {
			h.mode.yellowChat!.command(state);
			await h.session.prompt("start");
			await h.session.waitForRunEnd();
		}
		const reminder = mock.calls[1].context.messages.at(-1)!;
		expect(reminder.role).toBe("developer");
		const matches = (m: { role: string; content?: unknown }) =>
			m.role === "developer" && m.content === reminder.content;
		expect(mock.calls.map(call => call.context.messages.filter(matches).length)).toEqual([0, 1, 1, 0, 1]);
		expect(h.session.messages.some(matches)).toBe(false);
		await h.term.waitFor(() => send.mock.calls.some(call => call[3] === "last"));
		expect(send.mock.calls.map(call => call[3])).toEqual(["first", "second", "last"]);
		for (const [, env] of send.mock.calls) {
			expect(env.WELINK_TEST_MARKER).toBe("keep");
			expect(Object.keys(env).some(key => key.toUpperCase() === "WELINK_DB_KEY")).toBe(false);
		}
	});

	it("sends complete progress before a tool-call approval resolves", async () => {
		const approving = Promise.withResolvers<void>();
		const confirm = Promise.withResolvers<void>();
		const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "tool result" }] }));
		h.session.agent.setTools([stubTool("verify", execute)]);
		h.session.agent.beforeToolCall = async () => {
			approving.resolve();
			await confirm.promise;
		};
		h.session.agent.streamFn = createMockModel({
			responses: [
				{ content: ["Checking now.", { type: "toolCall", name: "verify", arguments: {} }] },
				{ content: ["Done."] },
			],
		}).stream;
		vi.spyOn(history, "clientPid").mockResolvedValue("123");
		const send = mockChatHistory(h.dir, []);
		await h.mode.init({ suppressWelcomeIntro: true });
		await withEnv({ WELINK_DB_KEY: "test" }, () => startYellowChat(h.mode));
		h.mode.yellowChat!.command("on");
		const run = h.session.prompt("verify");
		try {
			await approving.promise;
			await h.term.waitFor(() => send.mock.calls.length === 1);
			expect(send.mock.calls[0][3]).toBe("Checking now.");
			expect(execute).not.toHaveBeenCalled();
		} finally {
			confirm.resolve();
			await run;
		}
		await h.term.waitFor(() => send.mock.calls.length === 2);
		expect(send.mock.calls.map(call => call[3])).toEqual(["Checking now.", "Done."]);
		expect(execute).toHaveBeenCalledTimes(1);
	});

	it("reports an in-flight failure after takeover restarts without replaying the reply", async () => {
		const mock = createMockModel({
			responses: [{ content: ["First answer"] }, { content: ["Next answer"] }],
		});
		h.session.agent.streamFn = mock.stream;
		const texts: string[] = [];
		vi.spyOn(history, "clientPid").mockResolvedValue("123");
		const sending = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const send = mockChatHistory(h.dir, texts).mockImplementationOnce(async (_cli, _env, _group, _text, current) => {
			sending.resolve();
			await finish.promise;
			expect(current()).toBe(false);
			return "timeout";
		});
		await h.mode.init({ suppressWelcomeIntro: true });
		const warnings = vi.spyOn(h.mode, "showWarning");
		await withEnv({ WELINK_DB_KEY: "test" }, () => startYellowChat(h.mode));
		h.mode.yellowChat!.command("on");

		try {
			await h.session.prompt("First question");
			await h.session.waitForRunEnd();
			await sending.promise;
			h.mode.yellowChat!.command("off");
			h.mode.yellowChat!.command("on");
		} finally {
			finish.resolve();
		}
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
		const run = (text: string, files = "") =>
			commands.run(
				h.mode,
				parseYellowCommand({ id: 1, time: 0, text, files }),
				() => true,
				() => true,
			);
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
					parseYellowCommand({ id: 2, time: 0, text: "/stop", files: "" }),
					() => false,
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

	it("moves to the exact numbered directory and keeps commands sent after the move", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		const dir = path.join(h.dir, "my　project");
		await Bun.write(path.join(dir, "file"), "");
		await Bun.write(path.join(h.dir, "my project", "file"), "");
		const sessionsRoot = path.join(h.dir, "history");
		await Bun.write(
			path.join(sessionsRoot, "bucket", "history.jsonl"),
			[
				JSON.stringify({ type: "session", id: "test", timestamp: new Date().toISOString(), cwd: dir }),
				JSON.stringify({ type: "message", id: "1", message: { role: "user", content: "test", timestamp: 1 } }),
			].join("\n"),
		);
		const projects = await listing.listRecentProjects(Infinity, { sessionsRoot });
		const pendingList = Promise.withResolvers<listing.ProjectSummary[]>();
		const slowList = Promise.withResolvers<listing.ProjectSummary[]>();
		vi.spyOn(listing, "listRecentProjects")
			.mockResolvedValueOnce(projects)
			.mockReturnValueOnce(pendingList.promise)
			.mockReturnValueOnce(slowList.promise)
			.mockResolvedValue([]);
		const move = vi.spyOn(h.mode, "moveToExistingDirectory");
		const commands = new YellowCommands(["test"]);
		const run = (text: string, pending = false, files = "") =>
			commands.run(
				h.mode,
				parseYellowCommand({ id: 1, time: 0, text, files }),
				() => pending,
				() => true,
			);
		expect(await run("/list")).toContain(dir);
		for (const arg of ["", "0", "-1", "1.5", "1 2", dir, "2"]) await run("/move " + arg);
		await run("/move 1", true);
		expect(await run("/move 1", false, Buffer.from('[{"file_name":"a.png"}]').toString("base64"))).toBeUndefined();
		expect(await run("/welink off")).toBeUndefined();
		expect(move).not.toHaveBeenCalled();

		const texts: string[] = [];
		vi.spyOn(history, "clientPid").mockResolvedValue("123");
		const replies = mockChatHistory(h.dir, texts).mockImplementation(async (_cli, _env, _group, text) => {
			if (text.startsWith("已切换目录")) texts.push("/pwd");
			return undefined;
		});
		const original = getProjectDir();
		try {
			await withEnv({ WELINK_DB_KEY: "test" }, () => startYellowChat(h.mode));
			h.mode.yellowChat!.command("on");
			const id = h.mode.sessionManager.getSessionId();
			const model = createMockModel({ responses: [{ content: ["unfinished"], delayMs: 30000 }] });
			h.session.agent.streamFn = model.stream;
			const task = h.session.prompt("busy");
			try {
				await h.term.waitFor(() => model.calls.length === 1);
				texts.push("/list", "/move 1", "/new", "/stop");
				await h.term.waitFor(() => replies.mock.calls.some(call => call[3].includes("已中断当前任务")), 3000);
				await task;
				await h.session.waitForRunEnd();
			} finally {
				pendingList.resolve(projects);
			}
			await h.term.waitFor(() => replies.mock.calls.filter(call => call[3].includes("当前忙碌")).length === 2, 3000);
			expect(h.mode.sessionManager.getSessionId()).toBe(id);
			expect(h.mode.sessionManager.getCwd()).toBe(h.dir);
			replies.mockClear();
			const followUp = createMockModel({ responses: [{ content: ["新目录任务完成"] }] });
			const directories: string[] = [];
			h.session.agent.streamFn = (...args) => {
				directories.push(h.mode.sessionManager.getCwd());
				return followUp.stream(...args);
			};
			texts.push("/list", "/move 1", "待取消", "/stop", "检查新目录");
			try {
				await h.term.waitFor(() => replies.mock.calls.some(call => call[3].includes("已取消待提交")), 3000);
				// The real Bun.sleep poll ignores fake timers; cross the two-second quiet window and one poll.
				await Bun.sleep(3200);
				expect(directories).toEqual([]);
			} finally {
				slowList.resolve(projects);
			}
			await h.term.waitFor(() => replies.mock.calls.length >= 5, 5000);
			expect(replies.mock.calls[1][3]).toContain(`1. ${dir}`);
			expect(replies.mock.calls[2][3]).toBe("已切换目录\n" + dir);
			expect(replies.mock.calls.slice(3).map(call => call[3])).toEqual(
				expect.arrayContaining([dir, "新目录任务完成"]),
			);
			await h.session.waitForRunEnd();
			expect(directories).toEqual([dir]);
			const messages = JSON.stringify(followUp.calls[0].context.messages);
			expect(messages.match(/检查新目录/g)).toHaveLength(1);
			expect(messages).not.toContain("待取消");
			expect(h.mode.sessionManager.getCwd()).toBe(dir);
			expect(await run("/move 1", true)).toContain("忙碌");
			expect(await run("/move 1")).toContain("已在当前目录");
			await run("/list");
			expect(await run("/move 1")).toContain("编号无效");
			expect(move).toHaveBeenCalledTimes(1);
		} finally {
			setProjectDir(original);
		}
	}, 20000);

	it("backs off only the failed batch and sends newly quiet text independently", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		const warn = vi.spyOn(h.mode, "showWarning");
		const prompt = vi
			.spyOn(h.session, "prompt")
			.mockRejectedValueOnce(new Error("offline"))
			.mockRejectedValueOnce(new Error("offline"))
			.mockImplementation(async (_, options) => {
				options?.onInputStarted?.();
				return true;
			});
		let now = Date.now();
		const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
		try {
			const batch = new ChatBatch();
			batch.append([{ id: 1, time: 0, files: "", text: "retry" }], now);
			const submit = () => batch.submit(h.mode, h.dir, () => true);
			now += 2000;
			await submit();
			expect(batch.ready(now + 9999)).toBe(false);
			now += 10000;
			await submit();
			expect(warn).toHaveBeenCalledTimes(1);

			batch.append([{ id: 2, time: 0, files: "", text: "new" }], now);
			now += 2000;
			await submit();
			expect(prompt.mock.calls.map(([text]) => text)).toEqual(["retry", "retry", "new"]);
			expect(batch.pending).toBe(true);
			now += 8000;
			await submit();
			expect(prompt.mock.calls.map(([text]) => text)).toEqual(["retry", "retry", "new", "retry"]);
			expect(batch.pending).toBe(false);
		} finally {
			clock.mockRestore();
		}
	});

	it("rejects phone /new while a foreground command runs, and /stop cancels it", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		const commands = new YellowCommands(["test"]);
		const run = (text: string) =>
			commands.run(
				h.mode,
				parseYellowCommand({ id: 1, time: 0, text, files: "" }),
				() => false,
				() => true,
			);
		const previous = h.mode.sessionManager.getSessionId();
		const controller = new AbortController();
		const execution = Promise.withResolvers<void>();
		controller.signal.addEventListener("abort", () => execution.resolve());
		const running = h.session.trackEvalExecution(execution.promise, controller);
		try {
			expect(await run("/new")).toContain("忙碌");
			expect(h.mode.sessionManager.getSessionId()).toBe(previous);
			expect(controller.signal.aborted).toBe(false);
			expect(await run("/stop")).toContain("已中断");
			expect(controller.signal.aborted).toBe(true);
		} finally {
			execution.resolve();
			await running;
		}
	});

	it("reports a committed phone /new even if later initialization fails", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		const oldId = h.mode.sessionManager.getSessionId();
		vi.spyOn(h.session.scheduledPrompts, "reload").mockImplementationOnce(() => {
			throw new Error("scheduled prompts reload failed");
		});
		const result = await new YellowCommands(["test"]).run(
			h.mode,
			parseYellowCommand({ id: 1, time: 0, text: "/new", files: "" }),
			() => false,
			() => true,
		);
		expect(result).toContain("已新建会话");
		expect(h.mode.sessionManager.getSessionId()).not.toBe(oldId);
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
			const job = jobs.register("bash", "background job", () => gate.promise, { ownerId: "Main" });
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
					await h.mode.handleLoopCommand("repeat the task");
					const commands = new YellowCommands(["test"]);
					const runStop = () =>
						commands.run(
							h.mode,
							parseYellowCommand({ id: 1, time: 0, text: stop, files: "" }),
							() => false,
							() => true,
						);
					vi.spyOn(h.session, "abort").mockRejectedValueOnce(new Error("test: wait interruption failed"));
					const failed = await runStop();
					expect(failed).toContain("未能停止等待");
					expect(failed).toContain("已暂停循环");
					expect(h.mode.statusLine.facts().loop?.state).toBe("paused");
					expect(h.mode.eventController.isAwaitingAsyncWork()).toBe(true);
					expect(await runStop()).toContain("已停止等待");
				}
				await h.term.waitFor(() => !h.session.isRunActive);
				expect(jobs.getJob(job)?.status).toBe("running");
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

it("rejects inline WeLink values even when an extension declares a flag of the same name", () => {
	const extensionFlags = new Map([["welink", { type: "string" } as const]]);
	for (const flag of ["--welink=false", "--welink=0", "--welink=", "--welink=true"]) {
		expect(() => parseArgs([flag])).toThrow("--welink does not accept a value");
		expect(() => parseArgs(["--welink", flag], extensionFlags)).toThrow("--welink does not accept a value");
	}
	expect(parseArgs(["--welink", "task"], extensionFlags)).toMatchObject({ welink: true, messages: ["task"] });
	expect(parseArgs(["--", "--welink=false"], extensionFlags).messages).toEqual(["--welink=false"]);
});
