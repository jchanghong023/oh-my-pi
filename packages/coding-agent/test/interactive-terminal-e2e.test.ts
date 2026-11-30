import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage, Usage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { cfgDisplayToolActivity, cfgTerminalProgramStatus } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MULTIPLEXER_ENV_KEYS } from "@oh-my-pi/pi-tui/driver/mux/detect";
import { TempDir } from "@oh-my-pi/pi-utils";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";

function dump(label: string, rows: readonly string[]): void {
	console.log(`==== ${label} ====`);
	for (const [i, row] of rows.entries()) console.log(String(i).padStart(3), JSON.stringify(row));
}

describe("libkitty end-to-end", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let term: ModeTerminal;

	/** The real interactive mode on a `columns`×`rows` in-memory terminal (kitty's VT engine). */
	function start(columns: number, rows: number): void {
		term = createModeTerminal({ columns, rows, settings: session.settings });
		mode = new InteractiveMode(session, "test", () => {}, undefined, undefined, undefined, term.frame);
	}
	/** Scrollback, then the viewport. */
	const buffer = (): string[] => [...term.scrollback(), ...term.screen()];
	const viewport = (): string[] => term.screen();

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-libkitty-e2e-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		start(120, 32);
	});

	afterEach(async () => {
		mode?.stop();
		await mode?.shell.stop();
		term?.dispose();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	it("paints the submitted user message before any model reply", async () => {
		await mode.init({ suppressWelcomeIntro: true });
		const pending = mode.getUserInput();
		await term.settle();

		term.type("hi there omp");
		await term.settle();
		term.press("enter");
		const input = await pending;
		expect(input.text).toBe("hi there omp");

		// The optimistic user-message block must be on the physical screen now,
		// before any assistant output exists.
		await term.waitFor(() => viewport().some(row => row.includes("hi there omp")));
		const rows = viewport();
		const hits = rows.filter(row => row.includes("hi there omp"));
		if (hits.length !== 1) dump("viewport after submit", rows);
		expect(hits.length).toBe(1);
	});

	it("explains why a blank draft cannot be optimized", async () => {
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		term.press("alt+u");
		await term.waitFor(rows => rows.some(row => row.includes("requires a non-empty draft")));
	});

	it("keeps the whole buffer clean across non-overflowing width resizes", async () => {
		term.resize(140, 40);
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		term.type("MARKER_DRAFT");
		await term.waitFor(() => viewport().some(row => row.includes("MARKER_DRAFT")));

		term.resize(120, 40);
		await Bun.sleep(300);
		await term.settle();
		term.resize(110, 40);
		await Bun.sleep(300);
		await term.settle();

		// Content always fit the screen, so the terminal never pushed live rows
		// into scrollback: the entire buffer must hold exactly one copy.
		const rows = buffer();
		const drafts = rows.filter(row => row.includes("MARKER_DRAFT"));
		if (drafts.length !== 1) dump("scroll buffer after resizes", rows);
		expect(drafts.length).toBe(1);
		const welcomes = rows.filter(row => row.includes("vtest"));
		expect(welcomes.length).toBe(1);
	});

	it("keeps the screen exact through an overflowing shrink", async () => {
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		term.type("MARKER_DRAFT");
		await term.waitFor(() => viewport().some(row => row.includes("MARKER_DRAFT")));

		// Width+height shrink: the live viewport rewraps taller than the new
		// screen, so the terminal itself pushes stale top rows into scrollback.
		// Those pushed rows are unreachable to an inline app; the contract is an
		// exact screen and no duplicate of the bottom-anchored rows anywhere.
		term.resize(88, 26);
		await Bun.sleep(300);
		await term.settle();

		const rows = viewport();
		const editors = rows.filter(row => row.includes("MARKER_DRAFT"));
		if (editors.length !== 1) dump("viewport after overflowing shrink", rows);
		expect(editors.length).toBe(1);
		expect(rows.filter(row => row.includes("vtest")).length).toBeLessThanOrEqual(1);
		expect(buffer().filter(row => row.includes("MARKER_DRAFT")).length).toBe(1);
	});

	it("keeps one editor through a drag storm, shrink, and grow", async () => {
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		term.type("MARKER_DRAFT");
		await term.waitFor(() => viewport().some(row => row.includes("MARKER_DRAFT")));

		// `tui.resizeScrollback` defaults to "rebuild".
		// Drag storm: several unsettled steps inside one settle window.
		term.resize(112, 30);
		await Bun.sleep(30);
		term.resize(104, 28);
		await Bun.sleep(30);
		term.resize(96, 24);
		await Bun.sleep(300);
		await term.settle();
		// Height-only shrink, then a combined grow back out.
		term.resize(96, 18);
		await Bun.sleep(300);
		await term.settle();

		// Observe only paints after the final resize begins: the initial frame
		// used this same size and must not satisfy the completion condition.
		let rebuiltSize: string | undefined;
		const removePaintListener = mode.shell.host!.onFrame(frame => {
			if (frame.reset && !frame.alt) rebuiltSize = `${frame.columns}x${frame.rows}`;
		});
		try {
			term.resize(120, 32);
			await term.waitFor(() => rebuiltSize === "120x32");
			// The polling helper times out without throwing. Require the actual
			// normal-buffer replay before checking for duplicate transcript rows.
			expect(rebuiltSize).toBe("120x32");

			const rows = buffer();
			const drafts = rows.filter(row => row.includes("MARKER_DRAFT"));
			if (drafts.length !== 1) dump("scroll buffer after drag storm", rows);
			expect(drafts.length).toBe(1);
			expect(viewport().filter(row => row.includes("vtest")).length).toBeLessThanOrEqual(1);

			// The editor is still live: typing paints into the one surviving editor.
			term.type("X");
			await term.waitFor(() => viewport().some(row => row.includes("MARKER_DRAFTX")));
			expect(viewport().filter(row => row.includes("MARKER_DRAFTX")).length).toBe(1);
		} finally {
			removePaintListener();
		}
	});

	it("hides thinking already retired to native scrollback when Alt+P toggles", async () => {
		const usage: Usage = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const assistantText = (text: string): AssistantMessage => ({
			role: "assistant",
			content: [{ type: "text", text }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage,
			stopReason: "stop",
			timestamp: 1,
		});
		const THINK = "RETIRED_REASONING_MARKER";
		const thinkingMessage: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: THINK },
				{ type: "text", text: "First visible answer." },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage,
			stopReason: "stop",
			timestamp: 1,
		};

		// A short viewport forces the oldest finalized blocks into immutable
		// terminal history, which is where the regression hid (a plain viewport
		// repaint leaves retired rows untouched).
		mode.stop();
		term.dispose();
		start(120, 10);
		await mode.init({ suppressWelcomeIntro: true });
		mode.setToolActivity("detailed");
		void mode.getUserInput();
		await term.settle();

		// Observed reasoning content unlocks Alt+P and renders the block visible.
		mode.noteDisplayableThinkingContent(thinkingMessage);
		mode.addMessageToChat(thinkingMessage);
		for (let i = 0; i < 12; i++) {
			mode.addMessageToChat(assistantText(`Filler answer number ${i} occupying a transcript row.`));
		}

		// Retirement offers one finalized batch per frame under capacity pressure;
		// drive frames until the thinking turn commits to native scrollback.
		const committedRows = () => term.scrollback();
		for (let i = 0; i < 20 && !committedRows().some(row => row.includes(THINK)); i++) {
			await term.settle();
		}
		expect(committedRows().some(row => row.includes(THINK))).toBe(true);

		// A live editor draft must survive the toggle's history rebuild.
		term.type("LIVE_EDITOR_DRAFT");
		await term.waitFor(() => viewport().some(row => row.includes("LIVE_EDITOR_DRAFT")));

		// Alt+P: the real keybinding path toggles thinking hidden.
		term.press("alt+p");
		await term.waitFor(() => !buffer().some(row => row.includes(THINK)));

		// The retired history was cleared and replayed hidden — the marker is gone
		// from scrollback and viewport alike — while the live editor stays mounted.
		expect(buffer().some(row => row.includes(THINK))).toBe(false);
		expect(viewport().some(row => row.includes("LIVE_EDITOR_DRAFT"))).toBe(true);
	});
	it("cycles the four display modes without leaving retired tool rows or changing the draft", async () => {
		const usage: Usage = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const TOOL_MARKER = "RETIRED_TOOL_ACTIVITY_MARKER";
		const TOOL_INTENT = "Preparing retirement fixture";
		const callId = "retired-tool-call";
		const toolCall: AssistantMessage = {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: callId,
					name: "bash",
					arguments: { command: `printf ${TOOL_MARKER}`, i: TOOL_INTENT },
				},
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage,
			stopReason: "toolUse",
			timestamp: 1,
		};
		const toolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: callId,
			toolName: "bash",
			content: [{ type: "text", text: TOOL_MARKER }],
			isError: false,
			timestamp: 2,
		};
		const assistantText = (text: string): AssistantMessage => ({
			role: "assistant",
			content: [{ type: "text", text }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage,
			stopReason: "stop",
			timestamp: 3,
		});

		mode.stop();
		term.dispose();
		start(120, 10);
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();

		// Production opens in compact (historical tool rows hidden); this check
		// starts from the detailed card the retired row was painted in.
		expect(mode.displayMode).toBe("compact");
		expect(mode.cleanTranscript).toBe(true);
		expect(mode.toolActivity).toBe("hidden");
		mode.setToolActivity("detailed");
		await term.settle();

		// Tool visibility is a global input-controller action; it reads the live keybindings.
		mode.keybindings.setUserBindings({ "app.tools.toggleVisibility": "alt+o" });
		// Compact seeds its activity from the session's own messages; keep this turn there too.
		session.agent.state.messages.push(toolCall, toolResult);
		mode.renderSessionContext({
			messages: [
				toolCall,
				toolResult,
				...Array.from({ length: 12 }, (_, i) =>
					assistantText(`Filler answer number ${i} occupying a transcript row.`),
				),
			],
			models: {},
			injectedTtsrRules: [],
			mode: "none",
		});

		const committedRows = () => term.scrollback();
		for (let i = 0; i < 20 && !committedRows().some(row => row.includes(TOOL_MARKER)); i++) {
			await term.settle();
		}
		expect(committedRows().some(row => row.includes(TOOL_MARKER))).toBe(true);

		term.type("LIVE_EDITOR_DRAFT");
		await term.waitFor(() => viewport().some(row => row.includes("LIVE_EDITOR_DRAFT")));

		// Alt+O is the configured app.tools.toggleVisibility binding from this test's keybinding manager:
		// detailed → concise (one status row) → clean → compact (one transcript row) → detailed.
		for (const display of ["concise", "clean", "compact", "detailed"] as const) {
			term.press("alt+o");
			await term.waitFor(() => {
				const rows = buffer();
				return (
					mode.displayMode === display &&
					rows.some(row => row.includes(TOOL_MARKER)) === (display === "detailed") &&
					(display === "detailed" ||
						rows.some(row => row.includes(TOOL_INTENT)) === (display === "concise" || display === "compact"))
				);
			});
			expect(mode.hideToolActivity).toBe(display === "clean" || display === "compact");
			expect(mode.cleanTranscript).toBe(display === "clean" || display === "compact");
			expect(mode.toolActivity).toBe(display === "clean" || display === "compact" ? "hidden" : display);
			expect(cfgDisplayToolActivity.get(session.settings)).toBe(display);
			expect(session.settings.getGlobalSettings().display).toMatchObject({ toolActivity: display });
			expect(viewport().some(row => row.includes("LIVE_EDITOR_DRAFT"))).toBe(true);
		}
	});

	it("expands the live compact diff with Ctrl+O and scrolls it with page keys", async () => {
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		const usage: Usage = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const file = path.resolve("compact-diff.ts");
		const lines = Array.from({ length: 70 }, (_, index) => `+line-${String(index).padStart(2, "0")}`);
		lines[lines.length - 1] = "+TAIL_MARKER";
		const diff = `@@ -1,70 +1,70 @@\n${lines.join("\n")}\n`;
		const messages: AgentMessage[] = [
			{ role: "user", content: "edit it", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "diff-call", name: "edit", arguments: { path: file, op: "update" } }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet",
				usage,
				stopReason: "toolUse",
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "diff-call",
				toolName: "edit",
				content: [{ type: "text", text: "ok" }],
				details: { path: file, op: "update", diff },
				isError: false,
				timestamp: 2,
			},
		];
		session.agent.state.messages.push(...messages);
		mode.renderSessionContext({ messages, models: {}, injectedTtsrRules: [], mode: "none" });
		await term.waitFor(rows => Bun.stripANSI(rows.join("\n")).includes("Edit:"));
		// Folded: the upstream card preview stops before the tail.
		expect(buffer().join("\n")).not.toContain("TAIL_MARKER");

		// Ctrl+O expands the card.
		term.press("ctrl+o");
		await term.settle();
		expect(Bun.stripANSI(viewport().join("\n"))).toContain("Edit:");

		// Up/Down stay with the composer while the diff is expanded: a two-line
		// draft moves its cursor up and back, proving the diff did not eat the keys.
		term.paste("LINE-ONE\nLINE-TWO");
		await term.waitFor(rows => rows.some(row => row.includes("LINE-TWO")));
		const endCursor = mode.composer.cursor();
		term.press("up");
		await term.settle();
		const upCursor = mode.composer.cursor();
		expect(upCursor).not.toBe(endCursor);
		term.press("down");
		await term.settle();
		expect(mode.composer.cursor()).toBe(endCursor);

		// PageDown reaches the tail of the expanded card; PageUp returns above it.
		const plainViewport = () => Bun.stripANSI(viewport().join("\n"));
		let pages = 0;
		while (!plainViewport().includes("TAIL_MARKER") && pages < 8) {
			term.press("pagedown");
			await term.settle();
			pages++;
		}
		expect(pages).toBeLessThan(8);
		expect(plainViewport()).toContain("TAIL_MARKER");
		term.press("pageup");
		await term.settle();
		expect(plainViewport()).not.toContain("TAIL_MARKER");

		// Escape folds the cards back; the tail is not in the preview.
		term.press("escape");
		await term.settle();
		expect(plainViewport()).toContain("Edit:");
		expect(buffer().join("\n")).not.toContain("TAIL_MARKER");
	});

	it("keeps the compact block compact-only and restores it across display modes", async () => {
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		const compactRows = () => (mode.shell.rowsBelow("widgetsAbove") ?? 0) - (mode.shell.rowsBelow("compact") ?? 0);
		const usage: Usage = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const summary = "Inspecting the compact state before acting.";
		const assistant: AssistantMessage = {
			role: "assistant",
			content: [{ type: "thinking", thinking: summary }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage,
			stopReason: "stop",
			timestamp: 1,
		};

		// A new session starts with no compact rows; the OMP row appears with activity.
		expect(mode.hud.status.compact()).toBe(true);
		expect(compactRows()).toBe(0);
		session.agent.state.messages.push(assistant);
		mode.renderSessionContext({ messages: [assistant], models: {}, injectedTtsrRules: [], mode: "none" });
		await term.settle();
		expect(compactRows()).toBe(4);

		mode.setToolActivity("clean");
		await term.settle();
		expect(mode.hud.status.compact()).toBe(false);
		expect(compactRows()).toBe(0);

		mode.setToolActivity("compact");
		await term.settle();
		expect(mode.hud.status.compact()).toBe(true);
		expect(compactRows()).toBe(4);
		const rows = viewport();
		expect(rows.some(row => row.includes("think") && row.includes(summary))).toBe(true);
		expect(rows.some(row => row.includes("omp") && row.includes("Waiting for input"))).toBe(true);

		// The block is drawn in the upstream frame: a head naming it and closed box borders.
		const box = currentTheme().symbols.box;
		expect(rows.some(row => row.includes("Compact"))).toBe(true);
		expect(rows.some(row => row.includes(box.topLeft) && row.includes(box.topRight))).toBe(true);
		expect(rows.some(row => row.includes(box.bottomLeft) && row.includes(box.bottomRight))).toBe(true);

		// A short terminal keeps the frame closed and leaves the composer usable.
		term.type("CLIP_DRAFT");
		term.resize(120, 10);
		await term.settle();
		const short = viewport();
		const shortOk =
			short.some(row => row.includes("Compact")) &&
			short.some(row => row.includes("CLIP_DRAFT")) &&
			short.some(row => row.includes(box.bottomLeft) && row.includes(box.bottomRight));
		if (!shortOk) dump("short compact", short);
		expect(shortOk).toBe(true);
	});

	it("fills six compact rows from registered transcript tools without their output", async () => {
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		const compactRows = () => (mode.shell.rowsBelow("widgetsAbove") ?? 0) - (mode.shell.rowsBelow("compact") ?? 0);
		const usage: Usage = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const summary = "Reviewing the fixture plan before acting.";
		const thinking: AssistantMessage = {
			role: "assistant",
			content: [{ type: "thinking", thinking: summary }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage,
			stopReason: "stop",
			timestamp: Date.UTC(2026, 0, 1, 9, 5, 3),
		};
		const calls: Array<{
			id: string;
			name: string;
			args: Record<string, unknown>;
			details: Record<string, unknown>;
			isError?: boolean;
		}> = [
			{
				id: "read-input",
				name: "read",
				args: { path: "src/inputs.ts", i: "Inspect the input parser" },
				details: {},
			},
			{
				id: "write-output",
				name: "write",
				args: { path: "src/outputs.ts", i: "Write fixture results" },
				details: {},
				isError: true,
			},
			{
				id: "delete-stale",
				name: "edit",
				args: { path: "src/obsolete.ts", i: "Remove obsolete fixture" },
				details: { path: "src/obsolete.ts", op: "delete" },
			},
			{
				id: "move-fixture",
				name: "edit",
				args: { path: "src/fixture.ts", i: "Move fixture beside peers" },
				details: { sourcePath: "src/fixture.ts", path: "src/fixtures/core.ts" },
			},
		];
		const messages: AgentMessage[] = [thinking];
		for (const [index, call] of calls.entries()) {
			const timestamp = thinking.timestamp + (index + 1) * 1000;
			messages.push({
				role: "assistant",
				content: [{ type: "toolCall", id: call.id, name: call.name, arguments: call.args }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet",
				usage,
				stopReason: "toolUse",
				timestamp,
			});
			messages.push({
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [],
				details: call.details,
				isError: call.isError === true,
				timestamp: timestamp + 1,
			});
		}

		session.agent.state.messages.push(...messages);
		mode.renderSessionContext({ messages, models: {}, injectedTtsrRules: [], mode: "none" });
		const registered = mode.shell.transcript
			.blocks()
			.map(block => mode.transcriptEntry(block))
			.filter(entry => entry?.kind === "tool");
		expect(registered).toHaveLength(4);
		const paths = ["src/inputs.ts", "src/outputs.ts", "src/obsolete.ts", "src/fixtures/core.ts"];
		await term.waitFor(rows => paths.every(path => rows.some(row => row.includes(path))));
		await term.settle();

		// Six content rows: the thinking line, the OMP row, and one row per call; the
		// frame adds two border rows. No call contributes an output or error body.
		expect(compactRows()).toBe(8);
		const rows = viewport();
		const line = (needle: string): string => {
			const found = rows.filter(row => row.includes(needle));
			if (found.length !== 1) dump(`compact row for ${needle}`, rows);
			expect(found).toHaveLength(1);
			return found[0]!;
		};
		const shape = /\d{2}:\d{2}:\d{2} \S+ (?:read|write|edit) /;
		const readRow = line("src/inputs.ts");
		const writeRow = line("src/outputs.ts");
		const deleteRow = line("src/obsolete.ts");
		const moveRow = line("src/fixtures/core.ts");
		for (const row of [readRow, writeRow, deleteRow, moveRow]) {
			expect(row).toMatch(shape);
			expect(row).not.toMatch(/\btool\b/);
		}
		expect(readRow).toContain(" · Inspect the input parser");
		expect(writeRow).toContain(" · Write fixture results");
		expect(deleteRow).toContain(" · Remove obsolete fixture");
		expect(moveRow).toContain("src/fixture.ts → src/fixtures/core.ts · Move fixture beside peers");
		expect(rows.filter(row => /\d{2}:\d{2}:\d{2}/.test(row))).toHaveLength(4);
		expect(rows.some(row => row.includes("think") && row.includes(summary))).toBe(true);
		expect(rows.some(row => row.includes("omp") && row.includes("Waiting for input"))).toBe(true);

		// Upstream theme glyphs: success, failure, delete and move.
		const glyph = (key: string): string => currentTheme().symbols.symbol(key);
		expect(readRow).toContain(`${glyph("status.success")} read`);
		expect(writeRow).toContain(`${glyph("status.error")} write`);
		expect(deleteRow).toContain(`${glyph("tool.delete")} edit`);
		expect(moveRow).toContain(`${glyph("tool.move")} edit`);

		// Ended calls stay in the transcript: hiding and restoring compact rebuilds
		// the same four rows instead of dropping the history.
		mode.setToolActivity("clean");
		await term.settle();
		expect(compactRows()).toBe(0);
		mode.setToolActivity("compact");
		await term.waitFor(rows => paths.every(path => rows.some(row => row.includes(path))));
		expect(compactRows()).toBe(8);
	});

	it("shows running tasks and tools, then freezes their rows at a settled height", async () => {
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		const compactRows = () => (mode.shell.rowsBelow("widgetsAbove") ?? 0) - (mode.shell.rowsBelow("compact") ?? 0);
		const delivery = { queued: 0, delivering: false, pendingJobIds: [] };
		const job = { id: "job-1", type: "bash", status: "running", label: "bun run task", startTime: 1 };
		const usage: Usage = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const toolPath = "src/frozen.ts";
		const toolIntent = "Inspect frozen history";
		const messages: AgentMessage[] = [
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "freeze-call", name: "read", arguments: { path: toolPath, i: toolIntent } },
				],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet",
				usage,
				stopReason: "toolUse",
				timestamp: 1,
			},
			{
				role: "toolResult",
				toolCallId: "freeze-call",
				toolName: "read",
				content: [],
				isError: false,
				timestamp: 2,
			},
		];
		session.agent.state.messages.push(...messages);
		const stub = (overrides: Record<string, unknown>): void => {
			Object.assign(session as unknown as Record<string, unknown>, overrides);
		};
		/** Repaint from the dock's own transcript blocks after a snapshot changed. */
		const repaint = (): void => {
			mode.renderSessionContext({ messages: [], models: {}, injectedTtsrRules: [], mode: "none" });
		};

		stub({ getAsyncJobSnapshot: () => ({ running: [job], recent: [], delivery }) });
		mode.renderSessionContext({ messages, models: {}, injectedTtsrRules: [], mode: "none" });
		await term.waitFor(rows => rows.some(row => row.includes("bg") && row.includes("bun run task")));
		await term.waitFor(rows => rows.some(row => row.includes(toolPath) && row.includes(toolIntent)));
		const runningHeight = compactRows();

		// The job settles: its row freezes with the terminal state and the block keeps its height.
		stub({ getAsyncJobSnapshot: () => ({ running: [], recent: [{ ...job, status: "completed" }], delivery }) });
		repaint();
		await term.waitFor(rows => rows.some(row => row.includes("done") && row.includes("bun run task")));
		expect(compactRows()).toBe(runningHeight);

		// Ended transcript calls stay rows; leaving compact and returning replays them.
		await term.waitFor(rows => rows.some(row => row.includes(toolPath) && row.includes(toolIntent)));
		mode.setToolActivity("clean");
		await term.settle();
		expect(compactRows()).toBe(0);
		mode.setToolActivity("compact");
		await term.waitFor(rows => rows.some(row => row.includes(toolPath) && row.includes(toolIntent)));
		expect(compactRows()).toBe(runningHeight);
	});

	it("asks for OSC 7501 support once per enabled period", async () => {
		const QUERY = "\x1b]7501;?\x1b\\";
		const reply = "\x1b]7501;?:states=working,blocked\x1b\\";
		const count = (text: string) => term.memory.output.join("").split(text).length - 1;
		const savedEnv = new Map(MULTIPLEXER_ENV_KEYS.map(key => [key, Bun.env[key]] as const));
		for (const key of MULTIPLEXER_ENV_KEYS) delete Bun.env[key];
		try {
			cfgTerminalProgramStatus.set(session.settings, true);
			await mode.init({ suppressWelcomeIntro: true });
			await term.settle();
			expect(count(QUERY)).toBe(1);

			// Off never asks; a late reply to the dropped query does not satisfy the next period.
			cfgTerminalProgramStatus.set(session.settings, false);
			await term.settle();
			term.feed(reply);
			await term.settle();
			expect(count(QUERY)).toBe(1);

			cfgTerminalProgramStatus.set(session.settings, true);
			await term.settle();
			expect(count(QUERY)).toBe(2);

			// One query per enabled period: the reply does not trigger another.
			term.feed(reply);
			await term.settle();
			expect(count(QUERY)).toBe(2);

			// A later period asks again, still once.
			cfgTerminalProgramStatus.set(session.settings, false);
			await term.settle();
			cfgTerminalProgramStatus.set(session.settings, true);
			await term.settle();
			expect(count(QUERY)).toBe(3);
		} finally {
			for (const [key, value] of savedEnv) {
				if (value === undefined) delete Bun.env[key];
				else Bun.env[key] = value;
			}
		}
	});

	it("skips the OSC 7501 query in a multiplexer pane", async () => {
		const savedTmux = Bun.env.TMUX;
		Bun.env.TMUX = "/tmp/tmux-1,1,0";
		try {
			cfgTerminalProgramStatus.set(session.settings, true);
			await mode.init({ suppressWelcomeIntro: true });
			await term.settle();
			expect(term.memory.output.join("")).not.toContain("\x1b]7501;?");
		} finally {
			if (savedTmux === undefined) delete Bun.env.TMUX;
			else Bun.env.TMUX = savedTmux;
		}
	});

	it("shows the thinking level beside the model name and drops it for a model without thinking", async () => {
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("openai", "test-key");
		const high = currentTheme().symbols.icon("thinking.high");
		const medium = currentTheme().symbols.icon("thinking.medium");
		session.setThinkingLevel(ThinkingLevel.High);
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();

		const modelRow = (rows: readonly string[], name: string) => rows.find(row => row.includes(name));
		// The default appends the effort glyph and word after the model name.
		const suffixRow = modelRow(term.screen(), "Sonnet 4.5");
		expect(suffixRow).toBeDefined();
		expect(suffixRow!.indexOf("high")).toBeGreaterThan(suffixRow!.indexOf("Sonnet 4.5"));

		// A level change repaints the suffix in place.
		session.setThinkingLevel(ThinkingLevel.Medium);
		await term.waitFor(rows => {
			const row = modelRow(rows, "Sonnet 4.5");
			return row !== undefined && row.includes(medium) && !row.includes(high);
		});

		// A model without thinking has no level at all.
		const plain = getBundledModel("openai", "gpt-4.1-mini");
		if (!plain) throw new Error("Expected openai/gpt-4.1-mini in the bundled catalog");
		await session.setModelTemporary(plain);
		await term.waitFor(rows => {
			const row = modelRow(rows, "GPT-4.1 mini");
			return row !== undefined && !row.includes(high) && !row.includes(medium);
		});
	}, 20_000);
});
