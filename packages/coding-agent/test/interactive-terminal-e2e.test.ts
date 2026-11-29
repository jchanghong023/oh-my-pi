import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage, Usage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { cfgDisplayToolActivity, cfgTerminalProgramStatus } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MULTIPLEXER_ENV_KEYS } from "@oh-my-pi/pi-tui/driver/mux/detect";
import { TempDir } from "@oh-my-pi/pi-utils";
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

	it("reserves five rows for compact status and tool output even when idle", async () => {
		await mode.init({ suppressWelcomeIntro: true });
		await term.settle();

		const aboveCompact = mode.shell.rowsBelow("widgetsAbove");
		const belowCompact = mode.shell.rowsBelow("compact");
		expect(aboveCompact).toBe((belowCompact ?? 0) + 5);

		mode.syncDisplayMode("clean");
		await term.settle();
		expect(mode.shell.rowsBelow("widgetsAbove")).toBe(mode.shell.rowsBelow("compact"));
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
		// detailed → concise (one row, the intent only) → clean → compact → detailed.
		for (const display of ["concise", "clean", "compact", "detailed"] as const) {
			term.press("alt+o");
			await term.waitFor(() => {
				const rows = buffer();
				return (
					mode.displayMode === display &&
					rows.some(row => row.includes(TOOL_MARKER)) === (display === "detailed") &&
					(display === "detailed" || rows.some(row => row.includes(TOOL_INTENT)) === (display === "concise"))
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
});
