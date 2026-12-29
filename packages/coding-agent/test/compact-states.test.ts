import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import type { Message } from "@oh-my-pi/pi-ai";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { settings } from "../src/config/settings";
import { cfgDisplayCollapseCompacted } from "../src/modes/settings";
import type { AgentSessionEvent } from "../src/session/agent-session-events";
import type { AsyncJobSnapshot } from "../src/session/agent-session-types";
import { TAN_RESULT_MESSAGE_TYPE } from "../src/session/messages";
import { keyLabel } from "../src/ui/keys/hints";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { compactCapture } from "./helpers/compact-capture";
import { interactiveFixture } from "./helpers/ucodingagen25";

describe("compact terminal states", () => {
	const fixture = interactiveFixture("compact-states-", { columns: 160, rows: 60 });
	const dispatch = (event: AgentSessionEvent) => fixture.mode.eventController.dispatchSessionEvent(event);
	const refresh = () => dispatch({ type: "queue_update", steering: [], followUp: [], liveSteered: 0 });
	const compact = () => {
		const { mode, term } = fixture;
		const rows = term.screen();
		return rows.slice(
			rows.length - (mode.shell.rowsBelow("widgetsAbove") ?? 0),
			rows.length - (mode.shell.rowsBelow("compact") ?? 0),
		);
	};
	const omp = () => compact().find(row => /\bomp\s/.test(row)) ?? "";
	const summary = (marker: string) => compact().some(row => row.includes("思考") && row.includes(marker));
	async function clickCancel() {
		const { mode, term } = fixture;
		mode.shell.setInlineMouse("click");
		await mode.shell.nextFrame();
		const line = omp();
		expect(line).toContain("Esc 取消");
		const y = term.screen().indexOf(line);
		const x = Bun.stringWidth(line.slice(0, line.indexOf("Esc 取消")));
		term.mouse({ x, y });
		term.mouse({ x, y, action: "release" });
	}
	const tool = (needle: string) => compact().find(row => row.includes(needle) && /\d\d:\d\d:\d\d/.test(row)) ?? "";
	it("restores a visible pre-compaction summary on mode switch but never revives it after clear", async () => {
		const { mode, session, term } = fixture;
		cfgDisplayCollapseCompacted.set(settings, false);
		const marker = "Reviewing the earlier facts.";
		const request = { role: "user", content: "Earlier request.", timestamp: 1 } as const;
		const prior = {
			...createAssistantMessage(""),
			content: [
				{ type: "thinking", thinking: marker },
				{ type: "text", text: "Earlier answer." },
			],
		} satisfies Message;
		const current = { role: "user", content: "Current request.", timestamp: 2 } as const;
		session.sessionManager.appendMessage(request);
		session.sessionManager.appendMessage(prior);
		const kept = session.sessionManager.appendMessage(current);
		session.sessionManager.appendCompaction("Earlier history summarized", undefined, kept, 100);
		session.agent.appendMessage(current);
		mode.setToolActivity("detailed");
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await mode.renderInitialMessages({ clearTerminalHistory: true, resetCompactActivity: "session" });
		await term.settle();
		expect(term.text()).toContain("Earlier answer.");
		term.paste("/display compact");
		term.press("enter");
		await term.waitFor(() => summary(marker));

		await mode.handleResetContextCommand();
		await mode.renderInitialMessages({ clearTerminalHistory: true, resetCompactActivity: "session" });
		await term.settle();
		expect(term.text()).toContain("Earlier answer.");
		expect(summary(marker)).toBe(false);
		await dispatch({ type: "agent_start" });
		await term.settle();
		expect(summary(marker)).toBe(false);
	});
	const glyph = (name: string) => currentTheme().symbols.symbol(name);
	const color = (line: string, token: string) => {
		const x = line.indexOf(token);
		const y = fixture.term.screen().indexOf(line);
		if (x < 0 || y < 0) throw new Error(`Missing ${token} in ${line}`);
		const fg = fixture.term.engine.cell(Bun.stringWidth(line.slice(0, x)), y)?.fg;
		expect(fg).toBeDefined();
		return fg;
	};
	async function begin(name: string, args: Record<string, unknown>) {
		await dispatch({ type: "turn_start" });
		const id = `${name}-${fixture.session.agent.state.messages.length}`;
		const message: Message = {
			...createAssistantMessage(""),
			content: [{ type: "toolCall", name, id, arguments: args }],
			stopReason: "toolUse",
		};
		await dispatch({ type: "message_start", message });
		fixture.session.agent.appendMessage(message);
		fixture.session.sessionManager.appendMessage(message);
		await dispatch({ type: "message_end", message });
		const call = { toolName: name, toolCallId: id };
		await dispatch({ type: "tool_execution_start", ...call, args });
		return async (details: unknown, error?: string) => {
			const result: Message = {
				role: "toolResult",
				...call,
				content: error ? [{ type: "text", text: error }] : [],
				details,
				isError: !!error,
				timestamp: Date.now(),
			};
			await dispatch({ type: "tool_execution_end", ...call, result, isError: !!error });
			fixture.session.agent.appendMessage(result);
			fixture.session.sessionManager.appendMessage(result);
			await dispatch({ type: "message_end", message: result });
		};
	}
	afterEach(() => setSystemTime());
	function scenario(name: string, run: (mark: (label: string) => Promise<void>) => Promise<void>) {
		it(name, async () => {
			const { mode, term } = fixture;
			const capture = compactCapture(term, `states-${name.split(" ")[0]}`);
			try {
				await mode.init({ suppressWelcomeIntro: true });
				mode.setToolActivity("compact");
				void mode.getUserInput();
				await run(async label => {
					await mode.shell.nextFrame();
					capture.frame(label);
				});
			} finally {
				await capture.save();
			}
		});
	}
	scenario("failure keeps error details out of the tool row and shows the failed turn", async mark => {
		const finish = await begin("write", { path: "out.ts", content: "x" });
		await finish({ resolvedPath: "out.ts" }, "disk full");
		await mark("tool failure");
		const failed = tool("out.ts");
		expect(failed).toContain(glyph("status.error"));
		expect(failed).not.toContain("disk full");
		expect(color(failed, "write")).toEqual(color(failed, glyph("status.error")));
		await dispatch({
			type: "agent_end",
			messages: [{ ...createAssistantMessage(""), stopReason: "error", errorMessage: "boom" }],
		});
		await mark("turn failure");
		expect(omp()).toContain("失败：boom");
		expect(color(omp(), "omp")).toEqual(color(tool("out.ts"), glyph("status.error")));
	});
	scenario("Home and End browse individual tool records and Escape returns to the intact draft", async mark => {
		const { mode, term } = fixture;
		const files = ["oldest.ts", "second.ts", "third.ts", "fourth.ts", "newest.ts"];
		for (const path of files) {
			const finish = await begin("read", { path });
			await finish({});
		}
		await dispatch({ type: "agent_end", messages: [createAssistantMessage("Done.")] });
		term.type("Keep this unsent draft");
		await mark("completed");
		expect(omp()).toContain("已完成");
		expect(mode.composer.text()).toBe("Keep this unsent draft");

		term.feed("\x1bOS"); // F4 opens the individual tool log.
		await mark("newest records");
		expect(tool("newest.ts")).toContain("newest.ts");
		expect(tool("oldest.ts")).toBe("");

		term.press("end");
		await mark("oldest records");
		expect(tool("oldest.ts")).toContain("oldest.ts");
		expect(tool("newest.ts")).toBe("");

		term.press("home");
		await mark("newest records again");
		expect(tool("newest.ts")).toContain("newest.ts");
		expect(tool("oldest.ts")).toBe("");

		term.press("escape");
		await mark("back to the editor");
		expect(omp()).toContain("已完成");
		expect(mode.composer.text()).toBe("Keep this unsent draft");
		term.type("!");
		await mark("draft still editable");
		expect(mode.composer.text()).toBe("Keep this unsent draft!");
	});
	scenario("cancellation stops the tool and offers a retry on an interrupted tail", async mark => {
		const finish = await begin("bash", { command: "sleep 30" });
		await finish({ cancelled: true });
		await mark("cancelled");
		expect(tool("sleep 30")).toContain(glyph("status.pending"));
		const { mode, session } = fixture;
		Object.defineProperty(session, "hasAbortedToolCallTail", { configurable: true, value: true });
		await dispatch({ type: "agent_end", messages: [{ ...createAssistantMessage(""), stopReason: "aborted" }] });
		await mark("interrupted");
		expect(omp()).toContain("已中断");
		expect(omp()).toContain(`${keyLabel(currentTheme(), mode.keybindings.keysFor("app.retry")[0] ?? "f5")} 重试`);
		fixture.term.resize(40, 12);
		await fixture.term.settle();
		expect(omp()).toContain(keyLabel(currentTheme(), mode.keybindings.keysFor("app.retry")[0] ?? "f5"));
		Reflect.deleteProperty(session, "hasAbortedToolCallTail");
		await dispatch({ type: "agent_start" });
		await mark("new run");
		expect(omp()).not.toContain("重试");
	});
	scenario("stopping a background wait never looks like a successful reply", async mark => {
		const { session, term } = fixture;
		const preliminary = createAssistantMessage("I started the background job.");
		const job = { id: "bg_1", type: "bash", label: "Background job", startTime: 1, status: "running" } as const;
		let active = true;
		let running: AsyncJobSnapshot["running"] = [job];
		const restore = [
			vi.spyOn(session, "isRunActive", "get").mockImplementation(() => active),
			vi
				.spyOn(session, "wakeSources", "get")
				.mockImplementation(() => (active ? { jobs: [job.id], agents: [], queued: false } : undefined)),
			vi.spyOn(session, "getAsyncJobSnapshot").mockImplementation(() => ({
				running,
				recent: [],
				delivery: { queued: 0, delivering: false, pendingJobIds: [] },
			})),
			vi.spyOn(session, "abort").mockImplementation(async () => {
				active = false;
				await dispatch({ type: "agent_end", messages: [preliminary] });
			}),
		];
		try {
			await dispatch({ type: "agent_start" });
			await dispatch({ type: "agent_pause", messages: [preliminary], yielded: true, awaiting: true });
			await mark("waiting");
			term.press("escape");
			await term.waitFor(() => omp().includes("已中断"));
			running = [];
			await refresh();
			await mark("job finished");
			expect(omp()).toContain("已中断");
			expect(omp()).not.toContain("已完成");
		} finally {
			for (const spy of restore) spy.mockRestore();
		}
	});
	scenario("clicking the retry stop control cancels backoff", async mark => {
		const { session, term } = fixture;
		const retrying = vi.spyOn(session, "isRetrying", "get").mockReturnValue(true);
		const abort = vi.spyOn(session, "abortRetry").mockImplementation(() => {
			retrying.mockReturnValue(false);
			void dispatch({ type: "auto_retry_end", success: false, attempt: 1, finalError: "Retry cancelled" });
		});
		try {
			await dispatch({
				type: "auto_retry_start",
				attempt: 1,
				maxAttempts: 3,
				delayMs: 3000,
				errorMessage: "Timeout",
			});
			await mark("retrying");
			await clickCancel();
			await term.waitFor(() => omp().includes("已取消重试"), 1000);
			expect(abort).toHaveBeenCalledWith({ userInitiated: true });
			await dispatch({
				type: "agent_end",
				messages: [{ ...createAssistantMessage(""), stopReason: "error", errorMessage: "Timeout" }],
			});
			await mark("retry cancelled after the run settles");
			expect(omp()).toContain("已取消重试");
			expect(omp()).not.toContain("失败");
		} finally {
			abort.mockRestore();
			retrying.mockRestore();
		}
	});
	scenario("retry countdown advances and disappears after recovery", async mark => {
		const now = Date.now();
		setSystemTime(now);
		await dispatch({
			type: "auto_retry_start",
			attempt: 1,
			maxAttempts: 3,
			delayMs: 3000,
			errorMessage: "Stream timed out while waiting for the first event",
		});
		for (const elapsed of [0, 1000, 3000]) {
			setSystemTime(now + elapsed);
			await refresh();
			await mark(`retry +${elapsed}ms`);
			expect(omp()).toContain(elapsed === 3000 ? "正在重试 (1/3)" : `${3 - elapsed / 1000} 秒后重试 (1/3)`);
			expect(omp()).toContain("响应超时");
			expect(omp()).toContain("Esc 取消");
		}
		await dispatch({ type: "auto_retry_start", attempt: 4, maxAttempts: 0, delayMs: 3000, errorMessage: "403" });
		await refresh();
		await mark("continuous retry");
		expect(omp()).toContain("秒后重试 (4)");
		expect(omp()).toContain("403");
		setSystemTime(now + 6000);
		fixture.term.resize(40, 12);
		await fixture.term.settle();
		expect(omp()).toContain("Esc 取消");
		expect(omp()).toContain("正在重试");
		fixture.term.resize(18, 40);
		await fixture.term.settle();
		expect(omp()).toContain("Esc");
		fixture.term.resize(40, 12);
		await dispatch({ type: "auto_retry_end", success: true, attempt: 2 });
		await mark("recovered");
		expect(omp()).not.toContain("重试");
	});
	scenario("retry recovery reports the whole turn, even after a standalone tangent ends", async mark => {
		const { session, mode, term } = fixture;
		const request = { role: "user", content: "Change the file.", timestamp: Date.now() - 3000 } as const;
		session.agent.appendMessage(request);
		session.sessionManager.appendMessage(request);
		const finish = await begin("edit", { path: "example.ts", i: "Fix the example" });
		await finish({ path: "example.ts", op: "update", diff: "@@ -1 +1 @@\n-old\n+new\n" });
		await dispatch({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 1000, errorMessage: "Timeout" });
		await dispatch({ type: "turn_start" });
		const answer = { ...createAssistantMessage("Changed the file."), completedAt: request.timestamp + 3000 };
		session.agent.appendMessage(answer);
		session.sessionManager.appendMessage(answer);
		await dispatch({ type: "message_end", message: answer });
		await dispatch({ type: "auto_retry_end", success: true, attempt: 1 });
		await dispatch({ type: "agent_end", messages: [answer] });
		await mark("resumed answer");
		expect(omp()).toContain("已完成 · 1 次调用 · 3.0s");
		expect(term.screen().some(row => row.includes("修改 example.ts"))).toBe(true);

		await session.sendCustomMessage({
			customType: TAN_RESULT_MESSAGE_TYPE,
			content: "Check a different approach",
			display: true,
			excludeFromContext: true,
			attribution: "agent",
			details: { agentId: "Side", work: "Check a different approach", failed: false, durationMs: 1, report: "Done" },
		});
		await mark("independent tangent finished");
		expect(omp()).toContain("已完成 · 1 次调用 · 3.0s");
		expect(term.screen().some(row => row.includes("修改 example.ts"))).toBe(true);
		await mode.renderInitialMessages({ clearTerminalHistory: true, resetCompactActivity: "session" });
		await mark("restored main history");
		expect(omp()).toContain("已完成 · 1 次调用 · 3.0s");
		expect(term.screen().some(row => row.includes("修改 example.ts"))).toBe(true);
	});

	scenario("a kept truncated answer is not shown as idle", async mark => {
		await dispatch({ type: "agent_start" });
		const message = { ...createAssistantMessage("Here is the partial answer."), stopReason: "length" } as const;
		await dispatch({ type: "message_end", message });
		await dispatch({ type: "agent_end", messages: [message] });
		await mark("partial answer");
		expect(omp()).toContain("回答不完整");
	});

	scenario("thinking skips a partial fence and keeps a fitting conclusion with a version", async mark => {
		const { term } = fixture;
		const thought = (thinking: string) =>
			({
				...createAssistantMessage(""),
				content: [{ type: "thinking", thinking }],
			}) satisfies Message;
		await dispatch({ type: "agent_start" });
		await dispatch({
			type: "message_end",
			message: thought(`${"Verbose reasoning continues ".repeat(6)}Done. Use version 2.1.`),
		});
		term.resize(45, 40);
		await mark("fitting conclusion");
		expect(summary("Use version 2.1.")).toBe(true);
		expect(summary("Verbose")).toBe(false);
		const partial = thought("``");
		await dispatch({
			type: "message_update",
			message: partial,
			assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "``", partial },
		});
		await mark("partial opening fence");
		expect(summary("Use version 2.1.")).toBe(true);
		await dispatch({ type: "message_end", message: thought("```ts\nconst x = 1;\n```") });
		await mark("code-only thought");
		expect(summary("Use version 2.1.")).toBe(true);
	});

	scenario("short windows prefer current work and narrow windows keep the jobs shortcut", async mark => {
		const { session, term } = fixture;
		const background = Array.from(
			{ length: 5 },
			(_, index) =>
				({
					id: `Job${index}`,
					type: "bash",
					label: "Background job",
					startTime: Date.now(),
					status: "running",
				}) as const,
		);
		let running: AsyncJobSnapshot["running"] = [background[0]!];
		const spy = vi.spyOn(session, "getAsyncJobSnapshot").mockImplementation(() => ({
			running,
			recent: [],
			delivery: { queued: 0, delivering: false, pendingJobIds: [] },
		}));
		try {
			await dispatch({
				type: "message_end",
				message: { ...createAssistantMessage(""), content: [{ type: "thinking", thinking: "Earlier thought." }] },
			});
			await begin("read", { path: "working.ts", i: "Read the work" });
			term.resize(100, 16);
			await mark("short window");
			expect(summary("Earlier thought.")).toBe(false);
			expect(compact().some(row => row.includes("Job0"))).toBe(true);
			expect(tool("working.ts")).toContain("working.ts");
			term.resize(100, 40);
			await mark("tall window");
			expect(summary("Earlier thought.")).toBe(true);
			running = background;
			term.resize(24, 40);
			await refresh();
			await mark("narrow window");
			expect(compact().some(row => row.includes("+1 (/jobs)"))).toBe(true);
		} finally {
			spy.mockRestore();
		}
	});

	scenario("named peers are listed ahead of other jobs during explicit and automatic waits", async mark => {
		const { session } = fixture;
		const job = {
			id: "DetachedJob",
			type: "bash",
			label: "Detached command",
			startTime: 1,
			status: "running",
		} as const;
		const active = vi.spyOn(session, "isRunActive", "get").mockReturnValue(false);
		const wake = vi.spyOn(session, "wakeSources", "get").mockReturnValue(undefined);
		const snapshot = vi.spyOn(session, "getAsyncJobSnapshot").mockReturnValue({
			running: [job],
			recent: [],
			delivery: { queued: 0, delivering: false, pendingJobIds: [] },
		});
		const check = (agent: string) => {
			const current = compact();
			const peer = current.findIndex(row => /\bwait\s/.test(row) && row.includes(agent));
			expect(peer).toBeGreaterThan(-1);
			expect(current.findIndex(row => /\bbg\s/.test(row) && row.includes(job.id))).toBeGreaterThan(peer);
		};
		try {
			const finish = await begin("wait", {});
			const call = session.agent.state.messages.at(-1);
			if (call?.role !== "assistant" || call.content[0]?.type !== "toolCall") throw new Error("Missing wait call");
			await dispatch({
				type: "tool_execution_update",
				toolName: "wait",
				toolCallId: call.content[0].id,
				args: {},
				partialResult: { content: [], details: { op: "wait", replyFrom: ["ReplyingPeer"] } },
			});
			await mark("waiting for a reply");
			check("ReplyingPeer");
			await finish({});
			active.mockReturnValue(true);
			wake.mockReturnValue({ jobs: [], agents: ["WakingChild"], queued: false });
			await dispatch({ type: "agent_pause", messages: [], yielded: true, awaiting: true });
			await mark("automatic pause until child wakes");
			check("WakingChild");
			expect(compact().some(row => row.includes("ReplyingPeer"))).toBe(false);
		} finally {
			active.mockRestore();
			wake.mockRestore();
			snapshot.mockRestore();
		}
	});

	scenario("animation follows a running tool, pauses the action on questions and freezes on success", async mark => {
		const { mode, term } = fixture;
		const finish = await begin("read", { path: "await.ts", i: "Inspect parser" });
		await mark("reading");
		expect(omp()).toContain("正在读取");
		const spinner = () => currentTheme().symbols.spinnerFrames.find(frame => tool("await.ts").includes(frame));
		const first = spinner();
		expect(first).toBeDefined();
		await term.waitFor(() => spinner() !== undefined && spinner() !== first);
		await mark("next spinner");
		mode.statusLine.setAwaitingAnswer(true);
		await refresh();
		await mark("question");
		expect(omp()).toContain("等待你回答");
		const waiting = omp();
		const tone = color(waiting, "等待");
		const paused = spinner();
		await term.waitFor(() => spinner() !== paused);
		expect(omp()).toBe(waiting);
		expect(color(omp(), "等待")).toEqual(tone);
		mode.statusLine.setAwaitingAnswer(false);
		await refresh();
		await mark("answered");
		expect(omp()).toContain("正在读取");
		await finish({});
		await mark("success");
		const settled = tool("await.ts");
		expect(settled).toContain(glyph("status.success"));
		await refresh();
		await mark("frozen");
		expect(tool("await.ts")).toBe(settled);
	});
	scenario("file operations retain paths, glyphs and tone after resize", async mark => {
		const { term } = fixture;
		const remove = await begin("edit", { path: "obsolete.ts" });
		await remove({ op: "delete", path: "obsolete.ts" });
		await mark("delete");
		const move = await begin("edit", { path: "old.ts", rename: "new.ts", i: "Rename module" });
		await move({ op: "update", path: "new.ts", sourcePath: "old.ts" });
		await mark("move");
		const moved = tool("old.ts");
		expect(moved).toContain("old.ts → new.ts");
		expect(color(tool("obsolete.ts"), glyph("tool.delete"))).toEqual(color(moved, glyph("tool.move")));
		const path = "长目录/非常长的配置目录/配置0.ts";
		const update = await begin("edit", { path, i: "检查文件" });
		await update({ op: "update", path });
		term.resize(40, 12);
		await term.settle();
		expect(compact().join("\n")).toContain("配置0.ts · 检查文件");
		term.resize(5, 60);
		await term.waitFor(() => compact().length === 0);
		await mark("too narrow");
		term.resize(160, 60);
		await term.waitFor(() => tool("old.ts") === moved);
		await mark("restored");
		expect(tool("obsolete.ts")).toContain(glyph("tool.delete"));
		const batch = await begin("edit", { input: "[a.ts]\nMV b.ts\n[c.ts]\nREM\n[c.ts]\nREM" });
		await mark("multiple source sections");
		expect(tool("a.ts")).toContain("a.ts → b.ts (2 files)");
		await batch({});
	});
	scenario("compaction names the stop key and reports cancellation", async mark => {
		await dispatch({ type: "auto_compaction_start", action: "context-full", reason: "threshold" });
		await mark("compacting");
		expect(omp()).toContain("正在压缩上下文");
		expect(omp()).toContain("取消");
		fixture.term.resize(40, 12);
		await fixture.term.settle();
		expect(omp()).toContain("Esc 取消");
		fixture.term.resize(160, 60);
		await fixture.term.settle();
		await dispatch({
			type: "auto_compaction_end",
			action: "context-full",
			aborted: true,
			willRetry: false,
			result: undefined,
		});
		await mark("cancelled");
		expect(omp()).toContain("已取消压缩");
	});
	scenario("clicking the compaction stop control cancels compaction", async mark => {
		const { session, term } = fixture;
		const compacting = vi.spyOn(session, "isCompacting", "get").mockReturnValue(true);
		const abort = vi.spyOn(session, "abortCompaction").mockImplementation(() => {
			compacting.mockReturnValue(false);
			void dispatch({
				type: "auto_compaction_end",
				action: "context-full",
				aborted: true,
				willRetry: false,
				result: undefined,
			});
		});
		try {
			await dispatch({ type: "auto_compaction_start", action: "context-full", reason: "threshold" });
			await mark("compacting");
			await clickCancel();
			await term.waitFor(() => omp().includes("已取消压缩"), 1000);
			await mark("cancelled");
		} finally {
			abort.mockRestore();
			compacting.mockRestore();
		}
	});
	scenario("ask row counts multiple questions and clears after close", async mark => {
		const { mode, term } = fixture;
		const finish = await begin("read", { path: "waiting.ts", i: "Inspect parser" });
		await mark("reading");
		const running = omp();
		const ui = mode.getToolUIContext();
		if (!ui?.askDialog) throw new Error("Expected the interactive ask dialog");
		const abort = new AbortController();
		const pending = ui.askDialog(
			[
				{ id: "first", question: "Keep the cache?", options: [{ label: "Yes" }, { label: "No" }] },
				{ id: "second", question: "Drop the stale index?", options: [{ label: "Yes" }, { label: "No" }] },
			],
			{ signal: abort.signal },
		);
		try {
			await term.waitFor(() => {
				const row = omp();
				return row.includes("等待你回答") && row.includes("2") && row.includes("问题");
			});
			await mark("ask waiting");
			expect(omp()).not.toContain("正在读取");
		} finally {
			abort.abort();
			await pending.catch(() => {});
		}
		await term.waitFor(() => omp() === running);
		await mark("ask closed");
		expect(omp()).not.toContain("等待你回答");
		expect(omp()).not.toContain("问题");
		await finish({});
	});
	scenario("approval row names the tool and clears after close", async mark => {
		const { mode, term } = fixture;
		const finish = await begin("read", { path: "waiting.ts", i: "Inspect parser" });
		await mark("reading");
		const running = omp();
		const ui = mode.getToolUIContext();
		if (!ui?.approve) throw new Error("Expected the interactive approval dialog");
		for (const { tool, prompt } of [
			{
				tool: "write",
				prompt: {
					full: "Allow tool: write\nPath: out.ts",
					compact: "Allow tool: write\nPath: out.ts",
					toolName: "write",
				},
			},
			{
				tool: "bash",
				prompt: {
					full: "Allow tool: bash\nCommand: rm -rf build",
					compact: "Allow tool: bash\nCommand: rm -rf build",
					shellCommand: "rm -rf build",
				},
			},
		]) {
			const abort = new AbortController();
			const pending = ui.approve(prompt, { signal: abort.signal });
			try {
				await term.waitFor(() => omp().includes("等待你批准") && omp().includes(tool));
				expect(mode.statusLine.activityState().awaiting).toBe(true);
				mode.syncDisplayMode("detailed");
				expect(mode.statusLine.activityState().awaiting).toBe(false);
				mode.syncDisplayMode("compact");
				expect(mode.statusLine.activityState().awaiting).toBe(true);
				await mark(`approval ${tool}`);
				expect(omp()).not.toContain("正在读取");
			} finally {
				abort.abort();
				await pending.catch(() => {});
			}
			await term.waitFor(() => omp() === running);
			expect(mode.statusLine.activityState().awaiting).toBe(false);
			await mark(`approval ${tool} closed`);
			expect(omp()).not.toContain("等待你批准");
			expect(omp()).not.toContain(tool);
		}
		await finish({});
	});
});
