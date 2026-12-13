import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Message } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { compactCapture } from "./helpers/compact-capture";
import { replayCompact } from "./helpers/compact-replay";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { interactiveFixture } from "./helpers/ucodingagen25";

const editSequence = [
	"edit",
	"edit",
	"edit",
	"edit",
	"write",
	"read",
	"read",
	"read",
	"read",
	"read",
	"edit",
	"edit",
	"edit",
	"edit",
	"edit",
];
const editedFiles = ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"];

describe("recorded compact terminal", () => {
	const fixture = interactiveFixture("compact-tui-replay-", { columns: 160, rows: 60 });

	const main = "session.jsonl";
	const sizes = [
		[200, 60],
		[160, 60],
		[120, 40],
		[100, 30],
		[80, 24],
		[60, 20],
		[40, 12],
	] as const;
	for (const recording of [main, "session/ToolcovAgentA.jsonl", "session/ToolcovAgentB.jsonl"]) {
		for (const [columns, rows] of recording === main ? sizes : [[160, 60] as const]) {
			it(`keeps the live activity, edits and input visible during ${recording} at ${columns}x${rows}`, async () => {
				if (columns !== 160) fixture.start({ columns, rows });
				const { mode, term } = fixture;
				const capture = compactCapture(term, `${path.basename(recording, ".jsonl")}-${columns}x${rows}`);
				let height = 0;
				let batch = 0;
				let summarySeen = false;
				let inputRow: number | undefined;
				const draft = "草稿-42";
				let previous = "";
				let failure: unknown;
				try {
					await replayCompact(fixture, recording, async frame => {
						const { phase, name, message } = frame;
						if (phase === "user" && inputRow === undefined) {
							term.paste(draft);
							await term.waitFor(lines => lines.some(line => line.includes(draft)));
						}
						const label = `${phase} ${name} #${frame.completed}`;
						capture.frame(label, frame.time);
						if (failure) throw failure;
						const screen = term.screen();
						const current = screen.join("\n");
						const bottom = mode.shell.rowsBelow("compact");
						const above = mode.shell.rowsBelow("widgetsAbove");
						try {
							if (phase === "user" && height === 0) {
								expect(current).toContain(draft);
								return;
							}
							if (bottom == null || above == null) throw new Error("missing compact layout");
							const status = screen.slice(Math.max(0, screen.length - above), screen.length - bottom);
							const toolRows = status.filter(row => /\b\d\d:\d\d:\d\d\s+\S+ /.test(row));
							expect(status.length).toBeLessThanOrEqual(8);
							expect(toolRows.length).toBeLessThanOrEqual(4);
							expect(status.join("\n")).not.toMatch(/[+-]\d+\|.*edited[12]/);
							if (rows === 12) {
								expect(status.length).toBeLessThanOrEqual(5);
								if (status.length) {
									expect(status[0]).toContain(currentTheme().symbols.box.topLeft);
									expect(status.at(-1)).toContain(currentTheme().symbols.box.bottomLeft);
								}
							} else {
								expect(status.length).toBeGreaterThanOrEqual(3);
								height = status.length;
								expect(status.filter(row => /\bomp\s/.test(row))).toHaveLength(1);
								if (status.some(row => /\bthink\b/.test(row))) summarySeen = true;
								if (summarySeen && phase !== "idle")
									expect(status.filter(row => /\bthink\b/.test(row))).toHaveLength(1);
								for (const row of status) expect(Bun.stringWidth(row)).toBe(Bun.stringWidth(status[0]!));
								if (phase === "idle") {
									expect(status.join("\n")).toContain("Completed");
									expect(status).toHaveLength(4);
									expect(status.join("\n")).not.toMatch(/\bthink\b/);
								}
							}
							expect(bottom).toBeGreaterThan(0);
							const position = screen.findIndex(row => row.includes(draft));
							expect(position).toBeGreaterThanOrEqual(screen.length - bottom);
							// Until the viewport fills, inline output grows down the page.
							// Once full, new transcript rows must not displace the input.
							if (screen.length === rows) {
								inputRow ??= position;
								expect(position).toBe(inputRow);
							}
							if (phase === "start" && name === "read" && batch === 5 && columns >= 100) {
								const firstRead = toolRows.find(row => row.includes(" read ") && row.includes("a.txt"));
								expect(firstRead).toBeDefined();
								expect(currentTheme().symbols.spinnerFrames.some(icon => firstRead?.includes(icon))).toBe(true);
							}
							if (phase === "job" && name === "task" && columns >= 100) {
								expect(
									toolRows.some(row =>
										row.includes(`${currentTheme().symbols.symbol("status.success")} task `),
									),
								).toBe(true);
							}
							if (phase === "result" && message?.role === "toolResult") {
								if (name === "todo" && isRecord(message.details) && message.details.op === "init" && rows >= 30)
									expect(current).toContain("建临时根目录 main/agent-a/agent-b");
								if (
									!batch &&
									name === "edit" &&
									isRecord(message.details) &&
									String(message.details.newText).startsWith("alpha edited1")
								)
									batch = 1;
								else if (batch && batch <= editSequence.length) batch++;
								if (batch >= 1 && batch <= editSequence.length) {
									expect(name).toBe(editSequence[batch - 1]);
									const file = editedFiles[(batch - 1) % 5]!;
									if (columns >= 60) {
										const row = status.find(
											row => row.includes(` ${name} `) && row.includes(file) && !row.includes("omp "),
										);
										expect(row).toContain(currentTheme().symbols.symbol("status.success"));
										if (recording === main) expect(row).toContain(`S${String(batch).padStart(2, "0")}`);
									}
									if (batch === 5 && rows === 20) expect(current).toMatch(/Write:.*e\.txt/);
									if (rows >= 20 && (batch === 4 || batch === 10 || batch === 15)) {
										expect(status.join("\n")).toContain(`${name} ×${batch === 4 ? 4 : 5}`);
										expect(status.length).toBeLessThanOrEqual(rows === 20 ? 6 : 8);
									}
								}
							}
							if (batch >= 1 && batch <= 15 && rows === 60) {
								const headers = screen.flatMap(
									row => row.match(/(?:Edit|Create|Write):.*?([a-e]\.txt)/)?.[1] ?? [],
								);
								expect(headers).toEqual(editedFiles.slice(0, batch > 10 ? batch - 10 : Math.min(5, batch)));
								if (batch >= 5 && batch <= 10) {
									expect(current).toMatch(/Write:.*e\.txt.*3 lines/);
									expect(current).toMatch(/\b1\s+echo sample E/);
									expect(current).toContain("Submitted text");
								}
								expect(current.includes("alpha edited2")).toBe(batch > 10);
								expect(term.scrollback().join("\n")).not.toMatch(/(?:Edit|Create|Write):.*?[a-e]\.txt/);
							}
							if (phase === "idle") {
								expect(batch).toBeGreaterThanOrEqual(15);
								if (recording === main && rows >= 20) expect(summarySeen).toBe(true);
							}
						} catch (error) {
							// Keep the following frame too: a transient disappearance is otherwise hard to diagnose.
							failure = new Error(`${label} ${frame.id}\nBefore:\n${previous}\nAt failure:\n${current}`, {
								cause: error,
							});
						}
						previous = current;
					});
					if (failure) throw failure;
				} finally {
					await capture.save(failure);
				}
			}, 30_000);
		}
	}

	it("restores a home-relative legacy write and labels its truncated submitted text", async () => {
		const { mode, session, term } = fixture;
		const filePath = path.join(os.homedir(), "legacy-write.txt");
		const messages: Message[] = [
			{ role: "user", content: "Write an example", timestamp: 1 },
			{
				...createAssistantMessage(""),
				content: [
					{
						type: "toolCall",
						id: "legacy-write",
						name: "write",
						arguments: { path: "~/legacy-write.txt", content: "first submitted line\n" + "x".repeat(52 * 1024) },
					},
				],
				stopReason: "toolUse",
			},
			{
				role: "toolResult",
				toolCallId: "legacy-write",
				toolName: "write",
				content: [],
				isError: false,
				details: { resolvedPath: filePath },
				timestamp: 3,
			},
		];
		for (const message of messages) {
			session.agent.appendMessage(message);
			session.sessionManager.appendMessage(message);
		}
		await mode.init({ suppressWelcomeIntro: true });
		mode.setToolActivity("compact");
		await mode.renderInitialMessages({ clearTerminalHistory: true });
		await mode.shell.nextFrame();
		const screen = term.screen().join("\n");
		expect(screen).toMatch(/Write:.*legacy-write\.txt.*1 line/);
		expect(screen).toMatch(/\b1\s+first submitted line/);
		expect(screen).toContain("Submitted text");
		expect(screen).toContain("truncated");
	});

	it("replays the delivered custom message but not the rebuilt context snapshot", async () => {
		const { mode } = fixture;
		const pairs: string[] = [];
		const customFrames: string[] = [];
		const dispatch = mode.eventController.dispatchSessionEvent.bind(mode.eventController);
		const spy = spyOn(mode.eventController, "dispatchSessionEvent").mockImplementation(async (...args) => {
			const event = args[0];
			if (event.type === "message_start" || event.type === "message_end") {
				const customType = (event.message as { customType?: string }).customType;
				if (customType) pairs.push(`${event.type}:${customType}`);
			}
			await dispatch(...args);
		});
		try {
			await replayCompact(fixture, "session.jsonl", async frame => {
				if (frame.phase === "custom") customFrames.push(frame.name);
			});
		} finally {
			spy.mockRestore();
		}
		expect(customFrames).toEqual(["async-result"]);
		for (const customType of customFrames) {
			expect(pairs.filter(pair => pair === `message_start:${customType}`)).toHaveLength(1);
			expect(pairs.filter(pair => pair === `message_end:${customType}`)).toHaveLength(1);
		}
		expect(pairs.filter(pair => pair.endsWith(":eval-state-context"))).toHaveLength(0);
	}, 30_000);

	it("settles the synthesized retry end before the recovered message's end frame", async () => {
		const { mode } = fixture;
		const dispatched: string[] = [];
		const dispatch = mode.eventController.dispatchSessionEvent.bind(mode.eventController);
		const spy = spyOn(mode.eventController, "dispatchSessionEvent").mockImplementation(async (...args) => {
			dispatched.push(args[0].type);
			await dispatch(...args);
		});
		let backoffSeen = false;
		let recoveredEnds = 0;
		let endedBeforeSettled = 0;
		try {
			await replayCompact(fixture, "session.jsonl", async frame => {
				if (frame.phase === "retry" && frame.name === "simulated backoff") backoffSeen = true;
				if (backoffSeen && frame.phase === "end" && frame.name === "assistant") {
					recoveredEnds++;
					if (dispatched.filter(type => type === "auto_retry_end").length !== 1) endedBeforeSettled++;
				}
			});
		} finally {
			spy.mockRestore();
		}
		expect(backoffSeen).toBe(true);
		expect(recoveredEnds).toBeGreaterThan(0);
		expect(endedBeforeSettled).toBe(0);
	}, 30_000);

	it("ignores extension custom metadata as a class", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "compact-unknown-custom-"));
		const name = "session-unknown-custom.jsonl";
		const file = path.join(dir, name);
		const stamp = "2026-01-01T00:00:00.000Z";
		await Bun.write(
			file,
			[
				{ type: "session", version: 3, id: name, timestamp: stamp, cwd: "/" },
				{ type: "custom", customType: "unseen-metadata", data: {}, id: "x", parentId: null, timestamp: stamp },
			]
				.map(entry => JSON.stringify(entry))
				.join("\n") + "\n",
		);
		try {
			await replayCompact(fixture, file, async () => {});
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	}, 30_000);

	it("fails loudly on an unrecognized custom message", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "compact-unknown-custom-"));
		const name = "session-unknown-custom-message.jsonl";
		const file = path.join(dir, name);
		const stamp = "2026-01-01T00:00:00.000Z";
		await Bun.write(
			file,
			[
				{ type: "session", version: 3, id: name, timestamp: stamp, cwd: "/" },
				{
					type: "custom_message",
					customType: "unseen-message",
					content: "test",
					display: true,
					id: "x",
					parentId: null,
					timestamp: stamp,
				},
			]
				.map(entry => JSON.stringify(entry))
				.join("\n") + "\n",
		);
		try {
			await expect(replayCompact(fixture, file, async () => {})).rejects.toThrow(
				"unrecognized custom_message unseen-message",
			);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	}, 30_000);
});
