import { describe, expect, it, spyOn } from "bun:test";
import { type AgentMessage, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	cfgDisplayCollapseCompacted,
	cfgDisplaySmoothStreaming,
	cfgDisplayToolActivity,
	cfgTerminalProgramStatus,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import { insideMultiplexer } from "@oh-my-pi/pi-tui/driver/mux/detect";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { createRoot, resolveChildren } from "@oh-my-pi/pi-tui";
import * as piUtils from "@oh-my-pi/pi-utils";
import { getSettingDef } from "../src/config/settings-defs";
import { createSettingsHost } from "../src/config/settings-ui";
import { reportTextView } from "../src/modes/controllers/command-views";
import { buildTuiBuiltinSlashCommands, executeBuiltinSlashCommand } from "../src/slash-commands/builtin-registry";
import { ZERO_USAGE } from "./helpers/agent-session-9";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { pressKey } from "./helpers/mode-terminal";
import { nativeShell } from "./helpers/native-shell";
import { interactiveFixture } from "./helpers/ucodingagen25";
import { withEnv } from "./helpers/Ucodingagen4";

function dump(label: string, rows: readonly string[]): void {
	console.log(`==== ${label} ====`);
	for (const [i, row] of rows.entries()) console.log(String(i).padStart(3), JSON.stringify(row));
}

function directTerminalEnv(): Record<string, undefined> {
	const overrides: Record<string, undefined> = {};
	if (!insideMultiplexer(Bun.env)) return overrides;
	// Grid-owning muxes are detected by standalone markers, including the TERM fallback.
	for (const key of Object.keys(Bun.env)) {
		const probeKey = process.platform === "win32" ? key.toUpperCase() : key;
		if (insideMultiplexer({ [probeKey]: Bun.env[key] })) overrides[key] = undefined;
	}
	return overrides;
}

describe("Tern startup display", () => {
	const fixture = interactiveFixture("pi-tern-display-", { columns: 120, rows: 32 });

	function seedToolResult() {
		const manager = fixture.session.sessionManager;
		manager.appendMessage({ role: "user", content: "List the project files", timestamp: 1 });
		manager.appendMessage({
			...createAssistantMessage(""),
			content: [{ type: "toolCall", id: "list-files", name: "bash", arguments: { command: "ls" } }],
			stopReason: "toolUse",
		});
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "list-files",
			toolName: "bash",
			content: [{ type: "text", text: "release-notes.txt" }],
			isError: false,
			timestamp: 3,
		});
	}

	it.each(["auto", "compact"] as const)("shows full tool cards in Tern with %s configured", async preference => {
		const { mode, session, term } = fixture;
		if (preference !== "auto") cfgDisplayToolActivity.set(session.settings, preference);
		seedToolResult();
		const start = term.frame.start.bind(term.frame);
		await using ui = await nativeShell(mode.shell, {
			features: ["inline"],
			start: async driver => {
				using _start = spyOn(term.frame, "start").mockImplementation(options =>
					start({ ...options, driver, native: true }),
				);
				await mode.init({ suppressWelcomeIntro: true });
			},
		});
		await mode.renderInitialMessages();
		const bashVisible = () =>
			ui.surface("inline")?.main.some(node => node.p.role === "omp.tool.bash" && node.p.hidden !== true);
		expect(mode.displayMode).toBe("detailed");
		expect(ui.surface("inline")?.role).toBe("omp.session");
		expect(bashVisible()).toBe(true);
		expect(cfgDisplayToolActivity.get(session.settings)).toBe(preference);
		if (preference === "compact") return;

		const menu = getSettingDef(createSettingsHost().entries, cfgDisplayToolActivity.id);
		expect(menu?.type === "submenu" && menu.options.map(option => option.value)).toEqual([
			"auto",
			"detailed",
			"concise",
			"clean",
		]);
		const runtime = { ctx: mode, draftDetached: true };
		const display = buildTuiBuiltinSlashCommands(runtime).find(command => command.name === "display");
		expect((await display?.getArgumentCompletions?.("c"))?.map(item => item.label)).toEqual(["concise", "clean"]);
		await executeBuiltinSlashCommand("/display compact", runtime);
		expect(cfgDisplayToolActivity.isConfigured(session.settings)).toBe(false);
		expect(mode.displayMode).toBe("detailed");
		await executeBuiltinSlashCommand("/display clean", runtime);
		expect(mode.displayMode).toBe("clean");
		pressKey(mode.shell, "ctrl+shift+o");
		expect(mode.displayMode).toBe("detailed");
		await executeBuiltinSlashCommand("/display clean", runtime);
		await executeBuiltinSlashCommand("/display", runtime);
		expect(mode.displayMode).toBe("detailed");
		expect(bashVisible()).toBe(true);
	});

	it("keeps compact mode if an inherited Tern marker gets no native reply", async () => {
		const { mode, term } = fixture;
		seedToolResult();
		const start = term.frame.start.bind(term.frame);
		using _start = spyOn(term.frame, "start").mockImplementation(options =>
			start({ ...options, native: true, driver: { env: { TERM_PROGRAM: "tern" } } }),
		);
		await mode.init({ suppressWelcomeIntro: true });
		await mode.renderInitialMessages();
		await term.waitFor(() => term.text().includes("List the project files"));
		expect(mode.shell.native()).toBe(false);
		expect(mode.displayMode).toBe("compact");
		expect(term.text()).not.toContain("release-notes.txt");
	});
});

describe("libkitty end-to-end", () => {
	const fixture = interactiveFixture("pi-libkitty-e2e-", { columns: 120, rows: 32 });
	const compactRows = (mode: typeof fixture.mode) =>
		(mode.shell.rowsBelow("widgetsAbove") ?? 0) - (mode.shell.rowsBelow("compact") ?? 0);

	const buffer = (): string[] => [...fixture.term.scrollback(), ...fixture.term.screen()];
	const viewport = (): string[] => fixture.term.screen();

	async function draft(text: string) {
		await fixture.mode.init({ suppressWelcomeIntro: true });
		void fixture.mode.getUserInput();
		await fixture.term.settle();
		fixture.term.type(text);
		await fixture.term.waitFor(() => viewport().some(row => row.includes(text)));
	}

	it("paints the submitted user message before any model reply", async () => {
		await fixture.mode.init({ suppressWelcomeIntro: true });
		const pending = fixture.mode.getUserInput();
		await fixture.term.settle();

		fixture.term.type("hi there omp");
		await fixture.term.settle();
		fixture.term.press("enter");
		const input = await pending;
		expect(input.text).toBe("hi there omp");

		// The optimistic user-message block must be on the physical screen now,
		// before any assistant output exists.
		await fixture.term.waitFor(() => viewport().some(row => row.includes("hi there omp")));
		const rows = viewport();
		const hits = rows.filter(row => row.includes("hi there omp"));
		if (hits.length !== 1) dump("viewport after submit", rows);
		expect(hits.length).toBe(1);
	});

	it("keeps the whole buffer clean across non-overflowing width resizes", async () => {
		fixture.term.resize(140, 40);
		await draft("MARKER_DRAFT");

		fixture.term.resize(120, 40);
		await Bun.sleep(300);
		await fixture.term.settle();
		fixture.term.resize(110, 40);
		await Bun.sleep(300);
		await fixture.term.settle();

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
		await draft("MARKER_DRAFT");

		// Width+height shrink: the live viewport rewraps taller than the new
		// screen, so the terminal itself pushes stale top rows into scrollback.
		// Those pushed rows are unreachable to an inline app; the contract is an
		// exact screen and no duplicate of the bottom-anchored rows anywhere.
		fixture.term.resize(88, 26);
		await Bun.sleep(300);
		await fixture.term.settle();

		const rows = viewport();
		const editors = rows.filter(row => row.includes("MARKER_DRAFT"));
		if (editors.length !== 1) dump("viewport after overflowing shrink", rows);
		expect(editors.length).toBe(1);
		expect(rows.filter(row => row.includes("vtest")).length).toBeLessThanOrEqual(1);
		expect(buffer().filter(row => row.includes("MARKER_DRAFT")).length).toBe(1);
	});

	it("keeps one editor through a drag storm, shrink, and grow", async () => {
		await draft("MARKER_DRAFT");

		// `tui.resizeScrollback` defaults to "rebuild".
		// Drag storm: several unsettled steps inside one settle window.
		fixture.term.resize(112, 30);
		await Bun.sleep(30);
		fixture.term.resize(104, 28);
		await Bun.sleep(30);
		fixture.term.resize(96, 24);
		await Bun.sleep(300);
		await fixture.term.settle();
		// Height-only shrink, then a combined grow back out.
		fixture.term.resize(96, 18);
		await Bun.sleep(300);
		await fixture.term.settle();

		// Observe only paints after the final resize begins: the initial frame
		// used this same size and must not satisfy the completion condition.
		let rebuiltSize: string | undefined;
		const removePaintListener = fixture.mode.shell.host!.onFrame(frame => {
			if (frame.reset && !frame.alt) rebuiltSize = `${frame.columns}x${frame.rows}`;
		});
		try {
			fixture.term.resize(120, 32);
			await fixture.term.waitFor(() => rebuiltSize === "120x32");
			// The polling helper times out without throwing. Require the actual
			// normal-buffer replay before checking for duplicate transcript rows.
			expect(rebuiltSize).toBe("120x32");

			const rows = buffer();
			const drafts = rows.filter(row => row.includes("MARKER_DRAFT"));
			if (drafts.length !== 1) dump("scroll buffer after drag storm", rows);
			expect(drafts.length).toBe(1);
			expect(viewport().filter(row => row.includes("vtest")).length).toBeLessThanOrEqual(1);

			// The editor is still live: typing paints into the one surviving editor.
			fixture.term.type("X");
			await fixture.term.waitFor(() => viewport().some(row => row.includes("MARKER_DRAFTX")));
			expect(viewport().filter(row => row.includes("MARKER_DRAFTX")).length).toBe(1);
		} finally {
			removePaintListener();
		}
	});

	const assistant = (
		content: AssistantMessage["content"],
		stopReason: AssistantMessage["stopReason"] = "stop",
	): AssistantMessage => ({
		...createAssistantMessage(""),
		content,
		stopReason,
		model: "claude-sonnet",
		timestamp: 1,
	});
	const filler = () =>
		Array.from({ length: 12 }, (_, i) => assistant([{ type: "text", text: `Filler answer ${i}.` }]));
	const dispatch = (
		tool: string,
		inner: Record<string, unknown> = {},
		exitCode = 0,
		mode: "execute" | "help" = "execute",
	) => ({ tool, mode, exitCode, inner });
	const bashMessages = (
		calls: ReadonlyArray<{
			id: string;
			args: Record<string, unknown>;
			details?: Record<string, unknown>;
			output?: string;
			isError?: boolean;
		}>,
	): AgentMessage[] => {
		const messages: AgentMessage[] = [];
		for (const [index, call] of calls.entries()) {
			const timestamp = Date.UTC(2026, 0, 1, 9, 10, 0) + index * 2000;
			messages.push(
				{
					...assistant([{ type: "toolCall", id: call.id, name: "bash", arguments: call.args }], "toolUse"),
					timestamp,
				},
				{
					role: "toolResult",
					toolCallId: call.id,
					toolName: "bash",
					content: [{ type: "text", text: call.output ?? "" }],
					details: call.details ?? {},
					isError: call.isError === true,
					timestamp: timestamp + 1,
				},
			);
		}
		return messages;
	};
	const showCompact = async (messages: AgentMessage[], ready: (rows: readonly string[]) => boolean) => {
		const { mode, term, session } = fixture;
		await mode.init({ suppressWelcomeIntro: true });
		mode.setToolActivity("compact");
		void mode.getUserInput();
		await term.settle();
		session.agent.state.messages.push(...messages);
		mode.renderSessionContext({ messages, models: {}, injectedTtsrRules: [], mode: "none" });
		await term.waitFor(ready);
		await term.settle();
	};

	it.each(["thinking", "tool activity"])(
		"hides retired %s through the real shortcut and preserves the draft",
		async kind => {
			fixture.start({ columns: 120, rows: 10 });
			const { mode, term } = fixture;
			await mode.init({ suppressWelcomeIntro: true });
			void mode.getUserInput();
			await term.settle();

			// Compact hides retired transcript rows by default; start from the
			// detailed card the retired content was painted in.
			mode.setToolActivity("detailed");
			await term.settle();

			const marker = "RETIRED_CONTENT_MARKER";
			if (kind === "thinking") {
				const first = assistant([
					{ type: "thinking", thinking: marker },
					{ type: "text", text: "First visible answer." },
				]);
				mode.noteDisplayableThinkingContent(first);
				mode.addMessageToChat(first);
				for (const reply of filler()) mode.addMessageToChat(reply);
			} else {
				const id = "retired-tool-call";
				const call = assistant(
					[{ type: "toolCall", id, name: "bash", arguments: { command: `printf ${marker}` } }],
					"toolUse",
				);
				const result: ToolResultMessage = {
					role: "toolResult",
					toolCallId: id,
					toolName: "bash",
					content: [{ type: "text", text: marker }],
					isError: false,
					timestamp: 2,
				};
				mode.keybindings.setUserBindings({ "app.tools.toggleVisibility": "alt+o" });
				mode.renderSessionContext({
					messages: [call, result, ...filler()],
					models: {},
					injectedTtsrRules: [],
					mode: "none",
				});
			}

			// Force the initial content into committed scrollback, not just the live viewport.
			const retired = () => term.scrollback().some(row => row.includes(marker));
			for (let i = 0; i < 20 && !retired(); i++) await term.settle();
			expect(retired()).toBe(true);
			const draft = "LIVE_EDITOR_DRAFT";
			term.type(draft);
			await term.waitFor(() => viewport().some(row => row.includes(draft)));

			if (kind === "thinking") term.press("alt+p");
			else {
				term.press("alt+o");
				await term.waitFor(() => mode.toolActivity === "concise");
				term.press("alt+o");
			}
			const hidden = () => !buffer().some(row => row.includes(marker));
			await term.waitFor(hidden);
			expect(hidden()).toBe(true);
			if (kind === "tool activity") expect(mode.toolActivity).toBe("hidden");
			expect(viewport().some(row => row.includes(draft))).toBe(true);
		},
	);

	it("cycles the four display modes without leaving retired tool rows or changing the draft", async () => {
		fixture.start({ columns: 120, rows: 10 });
		const { mode, term } = fixture;
		const session = fixture.session;
		const usage = ZERO_USAGE;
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

	it("orders the live compact diff before todos and restores it only once after a display toggle", async () => {
		const { mode, term, session } = fixture;
		const prompt = "Update the release example";
		const file = "release-example.ts";
		const change = "ORDERED_EDIT_BODY";
		const todo = "Review the updated example";
		const draft = "ORDERED_DRAFT";
		const messages: AgentMessage[] = [
			{ role: "user", content: prompt, timestamp: 0 },
			assistant([{ type: "toolCall", id: "ordered-edit", name: "edit", arguments: { path: file } }], "toolUse"),
			{
				role: "toolResult",
				toolCallId: "ordered-edit",
				toolName: "edit",
				content: [],
				details: { path: file, op: "update", diff: `@@ -1 +1 @@\n-old\n+${change}\n` },
				isError: false,
				timestamp: 2,
			},
		];

		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		session.agent.state.messages.push(...messages);
		mode.renderSessionContext({ messages, models: {}, injectedTtsrRules: [], mode: "none" });
		mode.setTodos([{ content: todo, status: "in_progress" }]);
		term.paste(draft);
		await term.waitFor(rows => rows.some(row => row.includes(draft)));
		await term.settle();

		const expectOrdered = () => {
			const rows = viewport();
			expect(rows.join("\n")).toContain(`${currentTheme().symbols.symbol("nav.cursor")} ${todo}`);
			let previous = -1;
			for (const marker of [prompt, change, todo, "等待输入", draft]) {
				const next = rows.findIndex(row => row.includes(marker));
				expect(next).toBeGreaterThan(previous);
				previous = next;
			}
			const header = rows.findIndex(row => row.includes("Edit:") && row.includes(file));
			expect(header).toBeGreaterThan(0);
			expect(Bun.stripANSI(rows[header - 1]!).trim()).toBe("");
			// Include scrollback: the live card must not also be replayed into the transcript.
			expect(buffer().filter(row => row.includes("Edit:") && row.includes(file))).toHaveLength(1);
		};
		expectOrdered();

		for (const display of ["detailed", "concise", "clean"] as const) {
			mode.setToolActivity(display);
			await term.settle();
			expect(term.text()).toContain(`${currentTheme().symbols.symbol("checkbox.unchecked")} ${todo}`);
			expect(term.text()).toContain(draft);
		}
		expect(term.text()).not.toContain(change);
		mode.keybindings.setUserBindings({ "app.tools.toggleVisibility": "alt+o" });
		term.press("alt+o");
		await term.waitFor(rows => rows.some(row => row.includes(change)));
		await term.settle();
		expectOrdered();
	});

	const diffBody = "COMPACT_DIFF_BODY_";
	const diffTail = `${diffBody}69`;

	async function showLongCompactDiff(file: string) {
		const { mode, term, session } = fixture;
		const isHeader = (row: string) => row.includes("Edit:") && row.includes(file);
		const isBody = (row: string) => row.includes(diffBody);
		const diff = Array.from({ length: 70 }, (_, index) => `+${index + 1}| ${diffBody}${index}`).join("\n");
		const messages: AgentMessage[] = [
			{ role: "user", content: "Edit the example", timestamp: 0 },
			assistant([{ type: "toolCall", id: "diff-call", name: "edit", arguments: { path: file } }], "toolUse"),
			{
				role: "toolResult",
				toolCallId: "diff-call",
				toolName: "edit",
				content: [],
				details: { path: file, op: "update", diff },
				isError: false,
				timestamp: 2,
			},
		];
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		session.agent.state.messages.push(...messages);
		mode.renderSessionContext({ messages, models: {}, injectedTtsrRules: [], mode: "none" });
		await term.waitFor(rows => rows.some(isHeader) && rows.some(isBody));
		return { isHeader, isBody, isDiffRow: (row: string) => isHeader(row) || isBody(row) };
	}

	it("expands the live compact diff with Ctrl+O and scrolls it with page keys", async () => {
		const { mode, term } = fixture;
		const { isHeader } = await showLongCompactDiff("compact-diff.ts");
		// Folded: the upstream card preview stops before the tail.
		expect(buffer().join("\n")).not.toContain(diffTail);

		// Ctrl+O expands the card.
		term.press("ctrl+o");
		await term.settle();
		expect(viewport().some(isHeader)).toBe(true);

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
		const plainViewport = () => viewport().join("\n");
		let pages = 0;
		while (!plainViewport().includes(diffTail) && pages < 8) {
			term.press("pagedown");
			await term.settle();
			pages++;
		}
		expect(pages).toBeLessThan(8);
		expect(plainViewport()).toContain(diffTail);
		term.press("pageup");
		await term.settle();
		expect(plainViewport()).not.toContain(diffTail);

		// Escape folds the cards back; the tail is not in the preview.
		term.press("escape");
		await term.settle();
		expect(viewport().some(isHeader)).toBe(true);
		expect(buffer().join("\n")).not.toContain(diffTail);
	});

	it("restores the compact diff when Ctrl+O folds a fitted Ask at the same terminal size", async () => {
		const { mode, term } = fixture;
		const { isHeader, isBody, isDiffRow } = await showLongCompactDiff("ask-diff.ts");
		const ui = mode.getToolUIContext();
		if (!ui?.askDialog) throw new Error("Expected the interactive Ask UI");

		// Keep fixed space below Ask so expanding it needs terminal fitting, not just its own height cap.
		const widgetRows = Array.from({ length: 10 }, (_, index) => `Ask footer ${index + 1}`);
		ui.setWidget("ask-footer", widgetRows, { placement: "belowEditor" });
		const question = "Which change should we keep?";
		const choice = "Keep this change";
		const expandedDetail = "ASK-DETAIL-2";
		const description = Array.from({ length: 40 }, (_, index) => `ASK-DETAIL-${index} ${"x".repeat(92)}`).join(" ");
		const abort = new AbortController();
		const pending = ui.askDialog([{ id: "keep-change", question, options: [{ label: choice, description }] }], {
			signal: abort.signal,
		});
		try {
			const shows = (rows: readonly string[], marker: string) => rows.some(row => row.includes(marker));
			const showsFooter = (rows: readonly string[]) => widgetRows.every(line => shows(rows, line));
			const folded = (rows: readonly string[]) =>
				shows(rows, question) && shows(rows, choice) && !shows(rows, expandedDetail);
			await term.waitFor(rows => folded(rows) && showsFooter(rows) && rows.some(isHeader) && rows.some(isBody));

			term.press("ctrl+o");
			await term.waitFor(rows => shows(rows, expandedDetail) && !rows.some(isDiffRow));
			const expanded = viewport();
			const box = currentTheme().symbols.box;
			const top = expanded.findIndex(row => row.startsWith(box.topLeft) && row.includes(" Ask "));
			const bottom = expanded.findIndex((row, index) => index > top && row.startsWith(box.bottomLeft));
			expect(top).toBeGreaterThanOrEqual(0);
			expect(bottom).toBeGreaterThan(top);
			expect(bottom - top + 1).toBeLessThan(Math.floor(term.engine.rows * 0.7));
			expect(showsFooter(expanded)).toBe(true);

			// This key alone must bring the diff back; the same Ask and footer stay on screen.
			term.press("ctrl+o");
			await term.waitFor(rows => folded(rows) && showsFooter(rows) && rows.some(isHeader) && rows.some(isBody));
		} finally {
			abort.abort();
			await pending;
		}
	});

	it("pages into the compact diff after expanding its one-row terminal preview", async () => {
		const { mode, term } = fixture;
		const { isHeader, isBody, isDiffRow } = await showLongCompactDiff("one-row-diff.ts");
		const room = mode.commandReportRows();
		if (room === undefined) throw new Error("Expected an inline terminal row budget");
		// The short layout also releases the editor gap. Fit exactly one change row.
		term.resize(term.engine.columns, term.engine.rows - room);
		await term.waitFor(rows => rows.some(row => row.includes("one-row-diff.ts") && row.includes("+70/-0")));
		expect(viewport().some(isHeader)).toBe(false);
		expect(viewport().some(isBody)).toBe(false);
		expect(mode.commandReportRows()).toBe(1);

		term.press("ctrl+o");
		await term.settle();
		term.press("pagedown");
		await term.waitFor(rows => rows.some(isBody));
		expect(viewport().filter(isDiffRow)).toHaveLength(1);
	});

	it("closes an inline report with one Escape and restores the expanded diff's paging", async () => {
		const { mode, term } = fixture;
		const { isHeader, isBody, isDiffRow } = await showLongCompactDiff("report-diff.ts");
		const draft = "KEEP_REPORT_DRAFT";
		term.paste(draft);
		await term.waitFor(rows => rows.some(row => row.includes(draft)));
		term.press("ctrl+o");
		await term.settle();
		term.press("pagedown");
		await term.waitFor(rows => rows.some(isBody) && !rows.some(isHeader));
		term.press("pageup");
		await term.waitFor(rows => rows.some(isHeader) && rows.some(isBody));

		// Fill the inline room exactly: a taller report would open in the alternate screen instead.
		const room = mode.commandReportRows();
		if (room === undefined || room <= 5) throw new Error("Expected room for an inline report body");
		const title = "Review report";
		const reportLines = Array.from({ length: room - 5 }, (_, index) => `Review item ${index + 1}`);
		const reportTail = reportLines.at(-1)!;
		mode.showCommandReport({ title, body: () => reportTextView(reportLines.join("\n")) });
		const hasReport = (rows: readonly string[]) => rows.some(row => row.includes(title));
		await term.waitFor(
			rows => hasReport(rows) && rows.some(row => row.includes(reportTail)) && rows.some(row => row.includes(draft)),
		);
		expect(viewport().some(isDiffRow)).toBe(false);

		term.press("escape");
		await term.waitFor(rows => !hasReport(rows) && rows.some(isHeader) && rows.some(isBody));
		expect(viewport().join("\n")).not.toContain(diffTail);
		// No second Ctrl+O: reaching the tail proves the recovered diff is still expanded.
		for (let page = 0; page < 8 && !viewport().some(row => row.includes(diffTail)); page++) {
			term.press("pagedown");
			await term.settle();
		}
		expect(viewport().join("\n")).toContain(diffTail);
		expect(viewport().join("\n")).toContain(draft);
	});

	it("gives expanded compact diff rows to growing and wrapping todos, then restores paging after a short resize", async () => {
		const columns = 100;
		const rows = 30;
		fixture.start({ columns, rows });
		const { mode, term, session } = fixture;
		const files = ["budget-first.ts", "budget-second.ts"];
		const tail = "BUDGET_CHANGE_TAIL";
		const summary = "Reviewing the edit and its callers.";
		const activityPaths = Array.from({ length: 4 }, (_, index) => `caller-${index}.ts`);
		const draft = ["BUDGET_DRAFT_ONE", "BUDGET_DRAFT_TWO"] as const;
		const messages: AgentMessage[] = [
			{ role: "user", content: "Edit both files and verify their callers", timestamp: 0 },
			assistant([{ type: "thinking", thinking: summary }]),
			assistant([{ type: "toolCall", id: "budget-edit", name: "edit", arguments: {} }], "toolUse"),
			{
				role: "toolResult",
				toolCallId: "budget-edit",
				toolName: "edit",
				content: [],
				details: {
					perFileResults: files.map((path, index) => ({
						path,
						op: "update",
						diff:
							index === 0
								? "+1| BUDGET_CHANGE_FIRST\n"
								: [
										...Array.from({ length: 36 }, (_, line) => `+${line + 1}| BUDGET_CHANGE_${line}`),
										`+37| ${tail}`,
									].join("\n"),
					})),
				},
				isError: false,
				timestamp: 2,
			},
		];
		for (const [index, path] of activityPaths.entries()) {
			const id = `budget-read-${index}`;
			const timestamp = 3 + index * 2;
			messages.push(
				{ ...assistant([{ type: "toolCall", id, name: "read", arguments: { path } }], "toolUse"), timestamp },
				{
					role: "toolResult",
					toolCallId: id,
					toolName: "read",
					content: [],
					isError: false,
					timestamp: timestamp + 1,
				},
			);
		}

		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		session.agent.state.messages.push(...messages);
		mode.renderSessionContext({ messages, models: {}, injectedTtsrRules: [], mode: "none" });
		const active = { content: "Verify the updated callers", status: "in_progress" } as const;
		const extra = { content: "Review generated output", status: "pending" } as const;
		const last = { content: "Record verification", status: "pending" } as const;
		mode.setTodos([active]);
		term.paste(draft.join("\n"));
		await term.waitFor(screen => screen.some(row => row.includes(draft[1])));
		await term.settle();

		const showsBothFiles = (screen: readonly string[]) =>
			files.every(file => screen.some(row => row.includes("Edit:") && row.includes(file)));
		const diffRows = (screen: readonly string[]) => screen.filter(row => row.includes("BUDGET_CHANGE_")).length;
		const expectProtected = (screen: readonly string[], firstDraftLine: string = draft[0]) => {
			const text = screen.join("\n");
			for (const marker of [summary, "等待输入", "read ×4", activityPaths[3]!, firstDraftLine, draft[1]]) {
				expect(text).toContain(marker);
			}
		};
		expect(showsBothFiles(viewport())).toBe(true);
		expectProtected(viewport());
		term.press("ctrl+o");
		await term.settle();
		expect(showsBothFiles(viewport())).toBe(true);
		const initialDiffRows = diffRows(viewport());

		mode.setTodos([active, extra, last]);
		await term.waitFor(screen => screen.some(row => row.includes(last.content)));
		const grownDiffRows = diffRows(viewport());
		expect(grownDiffRows).toBeLessThan(initialDiffRows);
		expectProtected(viewport());

		const wrapEnd = "WRAPPED_TODO_END";
		mode.setTodos([
			active,
			extra,
			{ ...last, content: `${last.content} ${"check another case ".repeat(12)}${wrapEnd}` },
		]);
		await term.waitFor(screen => screen.some(row => row.includes(wrapEnd)));
		const wrapped = viewport();
		expect(wrapped.join("\n")).toContain(last.content);
		expect(wrapped.findIndex(row => row.includes(wrapEnd))).toBeGreaterThan(
			wrapped.findIndex(row => row.includes(last.content)),
		);
		const wrappedDiffRows = diffRows(wrapped);
		expect(wrappedDiffRows).toBeGreaterThan(0);
		expect(wrappedDiffRows).toBeLessThan(grownDiffRows);
		expectProtected(wrapped);

		const foldedRows = 17;
		const isSummary = (row: string) => row.includes("TODO 0/3") && row.includes(active.content);
		term.resize(columns, foldedRows);
		await term.waitFor(screen => screen.some(isSummary));
		await term.settle();
		const folded = viewport();
		expect(folded.join("\n")).not.toContain(wrapEnd);
		for (const marker of [summary, "等待输入", activityPaths[3]!, ...draft])
			expect(folded.join("\n")).toContain(marker);
		expect(folded.join("\n")).not.toContain(activityPaths[0]!);

		// The shortest layout also releases the thinking line. Leave no room for a diff.
		const summaryRow = folded.findIndex(isSummary);
		expect(summaryRow).toBeGreaterThan(0);
		term.resize(columns, foldedRows - summaryRow - 1);
		await term.settle();
		const shortest = viewport();
		expect(shortest.some(isSummary)).toBe(true);
		expect(shortest.join("\n")).not.toContain("Edit:");
		expect(diffRows(shortest)).toBe(0);
		for (const marker of ["等待输入", activityPaths[3]!, ...draft]) expect(shortest.join("\n")).toContain(marker);

		// The hidden diff must let PageUp move the caret into the first draft line.
		term.press("pageup");
		term.type("!");
		const editedDraftLine = `${draft[0]}!`;
		await term.waitFor(screen => screen.some(row => row.includes(editedDraftLine)));
		expect(viewport().join("\n")).not.toContain(`${draft[1]}!`);

		term.resize(columns, rows);
		await term.waitFor(screen => diffRows(screen) === wrappedDiffRows && screen.some(row => row.includes(wrapEnd)));
		expect(viewport().join("\n")).not.toContain(tail);
		expectProtected(viewport(), editedDraftLine);
		// Nothing replayed the edit or re-expanded the diff; PageDown reaches its retained tail.
		for (let page = 0; page < 12 && !viewport().some(row => row.includes(tail)); page++) {
			term.press("pagedown");
			await term.settle();
		}
		expect(viewport().join("\n")).toContain(tail);
		expectProtected(viewport(), editedDraftLine);
	});

	it("keeps reply space, file identity and a usable draft across compact breakpoints", async () => {
		const profileSpy = spyOn(piUtils, "getActiveProfile").mockReturnValue(undefined);
		try {
			const { mode, term, session } = fixture;
			const messages: AgentMessage[] = [
				{ role: "user", content: "Review the files", timestamp: 0 },
				assistant([{ type: "thinking", thinking: "Inspecting changes" }]),
			];
			const root = `${session.sessionManager.getCwd()}/long-parent-directory/extra-long-component`;
			for (const [i, path] of ["left/config.ts", "right/config.ts", "old.ts", "last.ts"].entries()) {
				const source = `${root}/${path}`;
				const move = i === 2 ? `${root}/new.ts` : undefined;
				const id = `layout-${i}`;
				messages.push(
					assistant(
						[{ type: "toolCall", id, name: "edit", arguments: { path: source, i: "Verify configuration" } }],
						"toolUse",
					),
					{
						role: "toolResult",
						toolName: "edit",
						toolCallId: id,
						isError: false,
						timestamp: 10 + i,
						content: [],
						details: { path: move ?? source, sourcePath: move && source, op: "update", diff: "+1| configured" },
					},
				);
			}
			const answer = Array.from({ length: 30 }, (_, i) => `ANSWER-${i}`).join("\n\n");
			messages.push(assistant([{ type: "text", text: answer }]));
			await mode.init({ suppressWelcomeIntro: true });
			void mode.getUserInput();
			session.agent.state.messages.push(...messages);
			mode.renderSessionContext({ messages, models: {}, injectedTtsrRules: [], mode: "none" });
			mode.setTodos([{ content: "Check config", status: "in_progress" }]);
			term.paste("KEEP_DRAFT");
			await term.waitFor(rows => rows.some(row => row.includes("KEEP_DRAFT")));
			for (const [width, height, minimum] of [
				[120, 40, 12],
				[60, 30, 10],
				[80, 24, 8],
				[60, 20, 5],
				[40, 12, 3],
				[40, 10, 0],
				[120, 40, 12],
			] as const) {
				term.resize(width, height);
				await term.settle();
				const text = viewport().join("\n");
				expect(text).toContain("KEEP_DRAFT");
				expect(height - (mode.shell.rowsBelow("pendingMessages") ?? height)).toBeGreaterThanOrEqual(minimum);
				if (minimum) expect(text).toContain("ANSWER-29");
				if (height >= 20) {
					expect(text).toContain("Check config");
					expect(text).toContain("4 项变更");
					expect(text).not.toContain("configured");
				}
				expect(text).toContain("已完成");
				if (width < 60) {
					expect(text).toContain("Sonnet");
					expect(text).not.toContain("git main");
					expect(mode.shell.rowsBelow("compact")).toBeLessThanOrEqual(3);
				}
				if (height >= 24) {
					expect(text).toContain("修改 3 · 移动 1");
					term.feed("\x1bOS");
					await term.waitFor(rows => rows.some(row => row.includes("工具 1/")));
					const history = viewport().join("\n");
					expect(history).toMatch(/left[\\/]config\.ts/);
					expect(history).toMatch(/right[\\/]config\.ts/);
					expect(history).toMatch(/old\.ts → .*new\.ts/);
					term.press("escape");
					await term.waitFor(rows => rows.some(row => row.includes("已完成")));
				}
			}
			mode.setTodos([{ content: "Check config", status: "completed" }]);
			await term.settle();
			expect(viewport().join("\n")).not.toContain("TODO");
			term.press("ctrl+o");
			await term.waitFor(rows => rows.some(row => row.includes("configured")));
			expect(viewport().join("\n")).toMatch(/config\.ts · 1\/4 · 1–\d+\/\d+ · 整批 1–\d+\/\d+ · PgUp\/PgDn · Esc/);
			term.press("escape");
			await term.waitFor(rows => rows.some(row => row.includes("4 项变更")));
		} finally {
			profileSpy.mockRestore();
		}
	});

	it("pages a manually expanded plan in a short window and returns to the draft on Escape", async () => {
		fixture.start({ columns: 60, rows: 12 });
		const { mode, term } = fixture;
		await draft("KEEP_PLAN_DRAFT");
		mode.setTodos(Array.from({ length: 20 }, (_, i) => ({ content: `step-${i + 1}`, status: "pending" as const })));
		await mode.handleTodoCommand("expand");
		await term.waitFor(rows => rows.some(row => row.includes("PgUp/PgDn")));
		expect(viewport().join("\n")).toContain("step-1");
		term.press("end");
		await term.waitFor(rows => rows.some(row => row.includes("step-20")));
		term.press("pageup");
		await term.settle();
		expect(viewport().join("\n")).not.toContain("step-20");
		term.press("pagedown");
		await term.waitFor(rows => rows.some(row => row.includes("step-20")));
		term.press("home");
		await term.waitFor(rows => rows.some(row => /\bstep-1\b/.test(row)));
		term.press("escape");
		await term.waitFor(rows => rows.some(row => row.includes("TODO 0/20")));
		expect(viewport().join("\n")).toContain("KEEP_PLAN_DRAFT");
		expect(mode.todoExpanded).toBe(false);
	});

	it("previews and expands only the latest compact edit batch on the same screen", async () => {
		fixture.start({ columns: 100, rows: 24 });
		const { mode, session, term } = fixture;
		const prompt = { role: "user", content: "Edit several files, then follow up", timestamp: 0 } as const;
		session.agent.appendMessage(prompt);
		session.sessionManager.appendMessage(prompt);
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		const controller = mode.eventController;
		const tool = async (
			id: string,
			name: string,
			args: Record<string, unknown>,
			details?: ToolResultMessage["details"],
		) => {
			const message = assistant([{ type: "toolCall", id, name, arguments: args }], "toolUse");
			await controller.dispatchSessionEvent({ type: "message_start", message });
			session.agent.appendMessage(message);
			session.sessionManager.appendMessage(message);
			await controller.dispatchSessionEvent({ type: "message_end", message });
			const result: ToolResultMessage = {
				role: "toolResult",
				toolCallId: id,
				toolName: name,
				content: [],
				details,
				isError: false,
				timestamp: 2,
			};
			await controller.dispatchSessionEvent({
				type: "tool_execution_end",
				toolCallId: id,
				toolName: name,
				result: { content: result.content, details },
				isError: result.isError,
			});
			session.agent.appendMessage(result);
			session.sessionManager.appendMessage(result);
			await controller.dispatchSessionEvent({ type: "message_end", message: result });
			await term.settle();
		};
		const shortDiff = "@@ -1 +1 @@\n-old\n+new\n";
		const longDiff = (marker: string) => Array.from({ length: 40 }, (_, i) => `+${i + 1}| ${marker}${i}`).join("\n");
		const edit = (path: string, diff = shortDiff) => tool(path, "edit", { path }, { path, op: "update", diff });
		const oldBatch = ["first.ts", "second.ts", "third.ts", "fourth.ts", "fifth.ts"];
		const newBatch = ["latest-first.ts", "latest-second.ts", "latest-third.ts"];
		const changedFiles = () => viewport().flatMap(row => Bun.stripANSI(row).match(/Edit:.*?([\w-]+\.ts)/)?.[1] ?? []);
		const shows = (marker: string) => viewport().some(row => row.includes(marker));
		const key = async (name: string) => {
			term.press(name);
			await term.settle();
		};

		await edit(oldBatch[0]!, longDiff("OLD_BATCH_BODY_"));
		for (const path of oldBatch.slice(1, -1)) await edit(path);
		const thinking = "Checking whether one more file needs an edit.";
		const message = assistant([{ type: "thinking", thinking }]);
		await controller.dispatchSessionEvent({ type: "message_start", message });
		await controller.dispatchSessionEvent({
			type: "message_update",
			message,
			assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: thinking, partial: message },
		});
		await controller.dispatchSessionEvent({ type: "message_end", message });
		await term.waitFor(rows => rows.some(row => row.includes(thinking)));
		await edit(oldBatch[4]!);
		// The oversized first card must not crowd out the other filenames or reorder them.
		expect(changedFiles()).toEqual(oldBatch);
		expect(shows("OLD_BATCH_BODY_39")).toBe(false);

		await tool("find-callers", "grep", { pattern: "caller" });
		expect(changedFiles()).toEqual(oldBatch);
		await tool("unchanged", "edit", { path: "unchanged.ts" }, { path: "unchanged.ts", op: "update", diff: "" });
		expect(changedFiles()).toEqual(oldBatch);

		await key("ctrl+o");
		expect(changedFiles()).toEqual([oldBatch[0]]);
		await key("end");
		expect(changedFiles()).toContain(oldBatch[4]!);
		expect(changedFiles()).not.toContain(oldBatch[0]!);

		// Both first cards are tall enough to scroll. The new header must appear
		// without folding the card or inheriting the old batch's scroll position.
		await edit(newBatch[0]!, longDiff("NEW_BATCH_BODY_"));
		expect(changedFiles()).toEqual([newBatch[0]]);
		expect(shows("OLD_BATCH_BODY_")).toBe(false);
		expect(shows("NEW_BATCH_BODY_39")).toBe(false);
		await key("end");
		expect(shows("NEW_BATCH_BODY_39")).toBe(true);
		await key("home");

		for (const path of newBatch.slice(1)) await edit(path);
		expect(changedFiles()).toEqual([newBatch[0]]);
		await key("end");
		expect(changedFiles()).toEqual(newBatch.slice(1));
		await key("escape");
		expect(changedFiles()).toEqual(newBatch);
		expect(shows("NEW_BATCH_BODY_39")).toBe(false);

		mode.keybindings.setUserBindings({ "app.tools.toggleVisibility": "alt+o" });
		for (const display of ["detailed", "concise", "clean", "compact"] as const) {
			await key("alt+o");
			expect(mode.displayMode).toBe(display);
		}
		expect(changedFiles()).toEqual(newBatch);
	});

	it("keeps only the selected branch's compact diff after /tree navigation", async () => {
		const { mode, term, session } = fixture;
		const journal = session.sessionManager;
		const answer = (text: string) => journal.appendMessage(assistant([{ type: "text", text }]));
		const persistedTool = (file: string, toolName: "edit" | "read" = "edit") => {
			const toolCallId = `${toolName}-${file}`;
			journal.appendMessage(
				assistant([{ type: "toolCall", id: toolCallId, name: toolName, arguments: { path: file } }], "toolUse"),
			);
			journal.appendMessage({
				role: "toolResult",
				toolCallId,
				toolName,
				content: [],
				details: toolName === "edit" ? { path: file, op: "update", diff: "@@ -1 +1 @@\n-old\n+historical\n" } : {},
				isError: false,
				timestamp: 2,
			});
		};
		journal.appendMessage({ role: "user", content: "Historical request", timestamp: 1 });
		persistedTool("older-turn.ts");
		const olderLeaf = answer("Historical tree destination");
		const sharedPrompt = journal.appendMessage({ role: "user", content: "Shared branch request", timestamp: 3 });
		persistedTool("stale-edit.ts");
		persistedTool("inspect.ts", "read");
		persistedTool("sibling.ts");
		const siblingLeaf = answer("Sibling tree destination");
		journal.branch(sharedPrompt);
		answer("Latest branch response");
		session.replaceMessagesFromSessionContext(journal.buildSessionContext().messages);

		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await mode.renderInitialMessages({ clearTerminalHistory: true });

		const showsCard = (rows: readonly string[], file: string) =>
			rows.some(row => row.includes("+1/-1 · Ctrl+O") && row.includes(file));
		const liveEdit = async (file: string) => {
			await mode.eventController.handleEvent({
				type: "tool_execution_end",
				toolCallId: `call-${file}`,
				toolName: "edit",
				result: { content: [], details: { path: file, op: "update", diff: "@@ -1 +1 @@\n-old\n+live\n" } },
				isError: false,
			});
			// A late edit can extend the restored batch. Inspect the files, not just its count.
			await term.settle();
			term.press("ctrl+o");
			await term.waitFor(rows => rows.some(row => row.includes("Edit:") && row.includes(file)));
			term.press("escape");
			await term.settle();
		};
		const jump = async (label: string, leaf: string, file: string, options?: { entryTab: boolean }) => {
			term.type("/tree");
			term.press("enter");
			await term.waitFor(rows => rows.some(row => row.includes("Session Tree")));
			if (options?.entryTab) term.press("alt+d");
			term.type(label);
			await term.settle();
			term.press("enter");
			await term.waitFor(
				rows =>
					journal.getLeafId() === leaf &&
					rows.some(row => row.includes("Navigated to selected point")) &&
					showsCard(rows, file),
			);
		};

		await liveEdit("abandoned-branch.ts");
		await jump("Sibling tree destination", siblingLeaf, "sibling.ts");
		expect(showsCard(viewport(), "abandoned-branch.ts")).toBe(false);
		expect(showsCard(viewport(), "stale-edit.ts")).toBe(false);
		expect(viewport().join("\n")).not.toContain("个文件");

		await liveEdit("abandoned-turn.ts");
		await jump("Historical tree destination", olderLeaf, "older-turn.ts", { entryTab: true });
		expect(showsCard(viewport(), "abandoned-turn.ts")).toBe(false);
		expect(viewport().join("\n")).not.toContain("个文件");
	});

	it("shows Bash-dispatched diffs live and once after a same-turn restore", async () => {
		const { mode, term, session } = fixture;
		const prompt = { role: "user", content: "Edit files through Bash", timestamp: 1 } as const;
		const command = assistant(
			[{ type: "toolCall", id: "bash-diff", name: "bash", arguments: { command: "edit; edit; false" } }],
			"toolUse",
		);
		for (const message of [prompt, command]) {
			session.sessionManager.appendMessage(message);
			session.agent.appendMessage(message);
		}

		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await mode.renderInitialMessages({ clearTerminalHistory: true });
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "bash-diff",
			toolName: "bash",
			content: [{ type: "text", text: "Shell exited with status 1" }],
			isError: true,
			timestamp: 2,
			details: {
				exitCode: 1,
				toolCommands: [
					{
						tool: "edit",
						mode: "execute",
						exitCode: 0,
						inner: { path: "nested-success.ts", op: "update", diff: "@@ -1 +1 @@\n-old\n+success\n" },
					},
					{
						tool: "edit",
						mode: "execute",
						exitCode: 1,
						inner: { path: "nested-failure.ts", op: "update", diff: "@@ -1 +1 @@\n-old\n+failure\n" },
					},
				],
			},
		};
		await mode.eventController.handleEvent({
			type: "tool_execution_end",
			toolCallId: result.toolCallId,
			toolName: result.toolName,
			result: { content: result.content, details: result.details },
			isError: result.isError,
		});

		const editRows = (rows: readonly string[], file: string) =>
			rows.filter(row => row.includes("Edit:") && row.includes(file));
		const expectOneEdit = async () => {
			await term.waitFor(rows => editRows(rows, "nested-success.ts").length > 0);
			expect(editRows(viewport(), "nested-success.ts")).toHaveLength(1);
			expect(editRows(viewport(), "nested-failure.ts")).toHaveLength(0);
			expect(viewport().join("\n")).not.toContain("个文件");
		};
		await expectOneEdit();

		// The first repaint sees no recorded tool result yet.
		await mode.renderInitialMessages({ clearTerminalHistory: true });
		await expectOneEdit();

		session.sessionManager.appendMessage(result);
		session.agent.appendMessage(result);
		await mode.renderInitialMessages({ clearTerminalHistory: true });
		await expectOneEdit();
	});

	it("does not carry a delayed edit completion into the next authored turn", async () => {
		const { mode, session, term } = fixture;
		const oldPrompt = { role: "user", content: "Change the old file", timestamp: 1 } as const;
		const newPrompt = { role: "user", content: "Start a separate task", timestamp: 3 } as const;
		const oldFile = "previous-turn.ts";
		const call = assistant(
			[{ type: "toolCall", id: "previous-edit", name: "edit", arguments: { path: oldFile } }],
			"toolUse",
		);
		const append = (message: Message) => {
			session.agent.appendMessage(message);
			session.sessionManager.appendMessage(message);
		};
		append(oldPrompt);
		append(call);
		await mode.init({ suppressWelcomeIntro: true });
		mode.setToolActivity("compact");
		await mode.renderInitialMessages({ clearTerminalHistory: true });

		const release = Promise.withResolvers<void>();
		const controller = mode.eventController;
		const waiting = controller.runSerialized(() => release.promise);
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "previous-edit",
			toolName: "edit",
			content: [],
			details: { path: oldFile, op: "update", diff: "@@ -1 +1 @@\n-old\n+changed\n" },
			isError: false,
			timestamp: 2,
		};
		const completion = controller.dispatchSessionEvent({
			type: "tool_execution_end",
			toolCallId: result.toolCallId,
			toolName: result.toolName,
			result: { content: result.content, details: result.details },
			isError: result.isError,
		});
		append(result);
		append(newPrompt);
		const nextStart = controller.dispatchSessionEvent({ type: "message_start", message: newPrompt });
		release.resolve();
		await Promise.all([waiting, completion, nextStart]);
		await term.waitFor(rows => rows.some(row => row.includes(newPrompt.content)));
		await term.settle();
		const showsOldDiff = () => viewport().some(row => row.includes("Edit:") && row.includes(oldFile));
		expect(showsOldDiff()).toBe(false);

		await mode.renderInitialMessages({ clearTerminalHistory: true });
		await term.settle();
		expect(showsOldDiff()).toBe(false);
	});

	it("restores a pre-compaction thinking summary from the visible transcript", async () => {
		const { mode, session, term } = fixture;
		cfgDisplayCollapseCompacted.set(settings, false);
		const marker = "Thinking from before the compaction.";
		session.sessionManager.appendMessage({ role: "user", content: "Earlier request.", timestamp: 1 });
		session.sessionManager.appendMessage(
			assistant([
				{ type: "thinking", thinking: marker },
				{ type: "thinking", thinking: "<!-- -->" },
				{ type: "text", text: "Earlier answer." },
			]),
		);
		const retained = { role: "user", content: "Retained request.", timestamp: 3 } as const;
		const kept = session.sessionManager.appendMessage(retained);
		session.sessionManager.appendCompaction("Earlier history summarized", undefined, kept, 100);
		// Only the retained tail goes to the model; the terminal displays the full branch.
		session.agent.state.messages.push(retained);
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await mode.renderInitialMessages({ clearTerminalHistory: true, resetCompactActivity: "session" });
		await term.settle();
		expect(buffer().some(row => row.includes("Earlier answer."))).toBe(true);
		expect(viewport().some(row => row.includes("思考") && row.includes(marker))).toBe(true);
	});

	it("reveals the answer promptly when switching to compact with thinking still queued", async () => {
		const { mode, session, term } = fixture;
		cfgDisplaySmoothStreaming.set(session.settings, true);
		session.setThinkingLevel(ThinkingLevel.High);
		await mode.init({ suppressWelcomeIntro: true });
		mode.setToolActivity("detailed");
		mode.hideThinkingBlock = false;
		const controller = mode.eventController;
		const thought = "Still processing the answer. ".repeat(2000);
		const answer = "The answer now appears.";
		const reply = assistant([
			{ type: "thinking", thinking: thought },
			{ type: "text", text: answer },
		]);
		await controller.handleEvent({ type: "message_start", message: assistant([]) });
		await controller.handleEvent({
			type: "message_update",
			message: reply,
			assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: answer, partial: reply },
		});
		const paintedAnswer = () => buffer().some(row => row.includes(answer));
		expect(paintedAnswer()).toBe(false);
		mode.setToolActivity("compact");
		// The switch re-budgets the running smooth reveal; no new model output arrives,
		// so the answer appearing proves the display change alone unblocked it. Wait on
		// the painted screen rather than a wall-clock deadline sitting one tick from the
		// reveal cadence (the answer needs several ~33 ms reveal frames to land).
		await term.waitFor(paintedAnswer);
		expect(paintedAnswer()).toBe(true);
	});

	it("keeps the compact summary current through Alt+P without revealing the thinking body", async () => {
		const { mode, session, term } = fixture;
		session.setThinkingLevel(ThinkingLevel.High);
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		mode.expandThinkingBlocks = true;
		await term.settle();

		const body = "Reasoning body marker.";
		const first = "First focused summary.";
		const latest = "Second focused summary.";
		const reply = "The reply is complete.";
		const hasSummary = (text: string) => viewport().some(row => row.includes("思考") && row.includes(text));
		const seesBody = () => buffer().some(row => row.includes(body));
		const toggleThinking = async (hidden: boolean) => {
			term.press("alt+p");
			await term.waitFor(() => mode.hideThinkingBlock === hidden);
			await term.settle();
		};
		const dispatch = mode.eventController.dispatchSessionEvent.bind(mode.eventController);
		let thinking = "";
		const streamThinking = (delta: string) => {
			thinking += delta;
			const message = assistant([{ type: "thinking", thinking }]);
			return dispatch({
				type: "message_update",
				message,
				assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta, partial: message },
			});
		};

		await toggleThinking(true);
		expect(viewport().some(row => row.includes("紧凑"))).toBe(false);
		await dispatch({ type: "agent_start" });
		await dispatch({ type: "message_start", message: assistant([]) });
		await streamThinking(`${body}\n${first}`);
		await term.waitFor(() => hasSummary(first));
		expect(seesBody()).toBe(false);

		await toggleThinking(false);
		expect(hasSummary(first)).toBe(true);
		expect(seesBody()).toBe(false);
		await toggleThinking(true);
		expect(hasSummary(first)).toBe(true);
		await streamThinking(`\n${latest}`);
		await term.waitFor(() => hasSummary(latest));
		expect(hasSummary(first)).toBe(false);
		expect(seesBody()).toBe(false);

		await dispatch({
			type: "message_end",
			message: assistant([
				{ type: "thinking", thinking },
				{ type: "text", text: reply },
			]),
		});
		await term.waitFor(rows => rows.some(row => row.includes(reply)));
		expect(hasSummary(latest)).toBe(true);

		for (const display of ["detailed", "concise", "clean"] as const) {
			mode.setToolActivity(display);
			await term.settle();
			expect(hasSummary(latest)).toBe(false);
			expect(seesBody()).toBe(false);
			await toggleThinking(false);
			expect(seesBody()).toBe(display !== "clean");
			await toggleThinking(true);
			expect(seesBody()).toBe(false);
		}

		mode.setToolActivity("compact");
		await term.waitFor(() => hasSummary(latest));
		expect(seesBody()).toBe(false);
	});

	it("keeps the compact block compact-only and restores it across display modes", async () => {
		const { mode, term } = fixture;
		const session = fixture.session;
		session.setThinkingLevel(ThinkingLevel.High);
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		const summary = "Inspecting the compact state before acting.";
		const restored = assistant([{ type: "thinking", thinking: summary }]);

		// A new session starts with no compact rows; the OMP row appears with activity.
		expect(mode.hud.status.compact()).toBe(true);
		expect(compactRows(mode)).toBe(0);
		term.press("alt+p");
		await term.waitFor(() => mode.hideThinkingBlock);
		const prompt = { role: "user", content: "Resume the compact fixture.", timestamp: 0 } as const;
		session.sessionManager.appendMessage(prompt);
		session.sessionManager.appendMessage(restored);
		session.agent.state.messages.push(prompt, restored);
		await mode.renderInitialMessages({ clearTerminalHistory: true, resetCompactActivity: "session" });
		await term.waitFor(rows => rows.some(row => row.includes("思考") && row.includes(summary)));
		expect(compactRows(mode)).toBe(4);

		mode.setToolActivity("clean");
		await term.settle();
		expect(mode.hud.status.compact()).toBe(false);
		expect(compactRows(mode)).toBe(0);

		mode.setToolActivity("compact");
		await term.waitFor(
			rows =>
				rows.some(row => row.includes("思考") && row.includes(summary)) &&
				rows.some(row => row.includes("omp") && row.includes("等待输入")),
		);
		expect(mode.hud.status.compact()).toBe(true);
		expect(compactRows(mode)).toBe(4);
		const rows = viewport();

		// The block is drawn in the upstream frame: a head naming it and closed box borders.
		const box = currentTheme().symbols.box;
		expect(rows.some(row => row.includes("紧凑"))).toBe(true);
		expect(rows.some(row => row.includes(box.topLeft) && row.includes(box.topRight))).toBe(true);
		expect(rows.some(row => row.includes(box.bottomLeft) && row.includes(box.bottomRight))).toBe(true);

		// A short terminal keeps the frame closed and leaves the composer usable.
		term.type("CLIP_DRAFT");
		term.resize(120, 10);
		await term.settle();
		const short = viewport();
		const shortOk =
			short.some(row => row.includes("紧凑")) &&
			short.some(row => row.includes("CLIP_DRAFT")) &&
			short.some(row => row.includes(box.bottomLeft) && row.includes(box.bottomRight));
		if (!shortOk) dump("short compact", short);
		expect(shortOk).toBe(true);
	});

	it("fills six compact rows from registered transcript tools without their output", async () => {
		const { mode, term } = fixture;
		const session = fixture.session;
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		const usage = ZERO_USAGE;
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
		expect(compactRows(mode)).toBe(8);
		const rows = viewport();
		const line = (needle: string): string => {
			const found = rows.filter(row => row.includes(needle));
			if (found.length !== 1) dump(`compact row for ${needle}`, rows);
			expect(found).toHaveLength(1);
			return found[0]!;
		};
		const shape = /\d{2}:\d{2}:\d{2}\s+\S+\s+(?:read|write|edit) /;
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
		expect(rows.some(row => row.includes("思考") && row.includes(summary))).toBe(true);
		expect(rows.some(row => row.includes("omp") && row.includes("等待输入"))).toBe(true);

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
		expect(compactRows(mode)).toBe(0);
		mode.setToolActivity("compact");
		await term.waitFor(rows => paths.every(path => rows.some(row => row.includes(path))));
		expect(compactRows(mode)).toBe(8);
	});

	it("summarizes Bash tool commands and file changes in one compact row", async () => {
		const intent = "Refresh examples";
		const output = "BASH_OUTPUT_SECRET";
		const diff = "NESTED_DIFF_SECRET";
		const error = "NESTED_ERROR_SECRET";
		const messages = bashMessages([
			{
				id: "bash-summary",
				args: { command: "read a; read b; echo BASH_COMMAND_SECRET", i: intent },
				output,
				details: {
					toolCommands: [
						dispatch("read", { meta: { source: { type: "path", value: "src/read-a.ts" } } }),
						dispatch("read", { resolvedPath: "src/read-b.ts" }),
						dispatch("edit", {
							perFileResults: [
								{ path: "src/edited-shared.ts", diff },
								{ path: "src/edited-multi.ts", diff },
							],
						}),
						dispatch("edit", { path: "failed.ts", diff, error }, 1),
						dispatch("edit", { path: "cancelled.ts", diff, cancelled: true }),
						dispatch("edit", {}, 0, "help"),
						dispatch("write", { resolvedPath: "src/created.ts" }),
						dispatch("write", { resolvedPath: "src/edited-shared.ts" }),
					],
					changes: [
						dispatch("edit", { path: "src/edited-shared.ts", diff }),
						dispatch("write", { resolvedPath: "src/shell-created.ts" }),
						dispatch("edit", {
							path: "src/moved-to.ts",
							sourcePath: "src/moved-from.ts",
							move: "src/moved-to.ts",
							diff: "",
						}),
						dispatch("edit", { path: "src/omitted-diff.ts", diff: "", diffOmitted: true }),
					],
				},
			},
		]);
		await showCompact(messages, rows => rows.some(row => row.includes(intent)));
		const row = viewport().find(row => row.includes("bash")) ?? "";
		expect(row).toContain(`${currentTheme().symbols.symbol("status.success")} bash`);
		for (const text of [intent, "read ×2", "edit ×1", "write ×2"]) expect(row).toContain(text);
		expect(row).toMatch(/读取\s*2\s*个文件/);
		expect(row).toMatch(/修改\s*6\s*个文件/);
		expect(row).not.toMatch(/(?:read|edit|write)\s*×\s*[3-9]/);
		for (const secret of ["BASH_COMMAND_SECRET", output, diff, error]) expect(row).not.toContain(secret);
	});

	it("falls back to Bash intent or command when structured results do not apply", async () => {
		const messages = bashMessages([
			{
				id: "bash-intent-fallback",
				args: { command: "echo CMD_ONE", i: "Keep first intent" },
				output: "FIRST_OUTPUT_SECRET",
			},
			{
				id: "bash-failed-fallback",
				args: { command: "echo CMD_FAILED", i: "Keep failed intent" },
				output: "FAILED_OUTPUT_SECRET\nFAILED_ERROR_SECRET",
				isError: true,
				details: {
					exitCode: 1,
					toolCommands: [dispatch("read", { resolvedPath: "failed-read.ts" })],
					changes: [dispatch("edit", { path: "failed-change.ts", diff: "FAILED_ERROR_SECRET" })],
				},
			},
			{
				id: "bash-empty-structured",
				args: { command: "echo CMD_THREE" },
				output: "THIRD_OUTPUT_SECRET",
				details: { toolCommands: [dispatch("read", {}, 1), dispatch("edit", {}, 0, "help")] },
			},
		]);
		await showCompact(messages, rows =>
			["Keep first intent", "Keep failed intent", "echo CMD_THREE"].every(text =>
				rows.some(row => row.includes(text)),
			),
		);
		const cases = [
			{ text: "Keep first intent", glyph: "status.success", hidden: ["CMD_ONE", "FIRST_OUTPUT_SECRET"] },
			{
				text: "Keep failed intent",
				glyph: "status.error",
				hidden: ["CMD_FAILED", "FAILED_OUTPUT_SECRET", "FAILED_ERROR_SECRET"],
			},
			{ text: "echo CMD_THREE", glyph: "status.success", hidden: ["THIRD_OUTPUT_SECRET"] },
		] as const;
		for (const { text, glyph, hidden } of cases) {
			const found = viewport().filter(row => row.includes(text));
			if (found.length !== 1) dump(`compact row for ${text}`, viewport());
			expect(found).toHaveLength(1);
			const line = found[0]!;
			expect(line).toContain(`${currentTheme().symbols.symbol(glyph)} bash`);
			expect(line).not.toMatch(/read\s*×|edit\s*×|write\s*×|读取\s*\d+\s*个文件|修改\s*\d+\s*个文件/);
			for (const secret of hidden) expect(line).not.toContain(secret);
		}
	});

	it("summarizes Bash file changes without counting them as tool calls", async () => {
		const intent = "Regenerate outputs";
		const diff = "CHANGES_DIFF_SECRET";
		const messages = bashMessages([
			{
				id: "bash-changes",
				args: { command: "echo CHANGES_COMMAND_SECRET", i: intent },
				output: "CHANGES_OUTPUT_SECRET",
				details: {
					changes: [
						dispatch("edit", { path: "edited-by-shell.ts", diff }),
						dispatch("write", { resolvedPath: "written-by-shell.ts" }),
						dispatch("edit", { path: "edited-by-shell.ts", diff }),
						dispatch("edit", {
							path: "moved-by-shell.ts",
							sourcePath: "origin-by-shell.ts",
							move: "moved-by-shell.ts",
							diff: "",
						}),
						dispatch("edit", { path: "omitted-by-shell.ts", diff: "", diffOmitted: true }),
					],
				},
			},
		]);
		await showCompact(messages, rows => rows.some(row => row.includes(intent)));
		const row = viewport().find(row => row.includes("bash")) ?? "";
		expect(row).toContain(`${currentTheme().symbols.symbol("status.success")} bash`);
		expect(row).toMatch(/修改\s*4\s*个文件/);
		expect(row).toContain(intent);
		expect(row).not.toMatch(/read\s*×|edit\s*×|write\s*×/);
		for (const secret of ["CHANGES_COMMAND_SECRET", "CHANGES_OUTPUT_SECRET", diff]) expect(row).not.toContain(secret);
	});

	it("shows running tasks and tools, then freezes their rows at a settled height", async () => {
		const { mode, term } = fixture;
		const session = fixture.session;
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		const delivery = { queued: 0, delivering: false, pendingJobIds: [] };
		const job = { id: "job-1", type: "bash", status: "running", label: "bun run task", startTime: 1 };
		const usage = ZERO_USAGE;
		const toolPath = "src/frozen.ts";
		const toolIntent = "Inspect frozen history";
		session.sessionManager.appendMessage({
			role: "user",
			content: "Before the frozen tool call",
			timestamp: 0,
		});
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
		for (const message of messages) {
			if (message.role === "assistant" || message.role === "toolResult")
				session.sessionManager.appendMessage(message);
		}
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
		const runningHeight = compactRows(mode);

		// The job settles: its row freezes with the terminal state and the block keeps its height.
		stub({ getAsyncJobSnapshot: () => ({ running: [], recent: [{ ...job, status: "completed" }], delivery }) });
		repaint();
		await term.waitFor(rows => rows.some(row => row.includes("done") && row.includes("bun run task")));
		expect(compactRows(mode)).toBe(runningHeight);

		// A compaction can hide the call in the transcript while its record remains on this branch.
		const kept = session.sessionManager.appendMessage({
			role: "user",
			content: "Kept after compaction",
			timestamp: 3,
		});
		session.sessionManager.appendCompaction("Earlier history summarized", undefined, kept, 100);
		mode.rebuildChatFromMessages();
		await term.waitFor(rows => rows.some(row => row.includes("Kept after compaction")));
		expect(viewport().some(row => row.includes(toolPath) && row.includes(toolIntent))).toBe(true);
		expect(compactRows(mode)).toBe(runningHeight);

		// Ended transcript calls stay rows; leaving compact and returning replays them.
		await term.waitFor(rows => rows.some(row => row.includes(toolPath) && row.includes(toolIntent)));
		mode.setToolActivity("clean");
		await term.settle();
		expect(compactRows(mode)).toBe(0);
		mode.setToolActivity("compact");
		await term.waitFor(rows => rows.some(row => row.includes(toolPath) && row.includes(toolIntent)));
		expect(compactRows(mode)).toBe(runningHeight);

		for (const content of ["Jump here after compaction", "Latest after compaction"]) {
			session.sessionManager.appendMessage({ role: "user", content, timestamp: 4 });
		}
		mode.rebuildChatFromMessages();
		await term.waitFor(rows => rows.some(row => row.includes("Latest after compaction")));
		term.type("/tree");
		term.press("enter");
		await term.waitFor(rows => rows.some(row => row.includes("Session Tree")));
		term.type("Jump here after compaction");
		await term.settle();
		term.press("enter");
		await term.waitFor(rows => rows.some(row => row.includes("Navigated to selected point")), 1000);
		expect(viewport().some(row => row.includes(toolPath) && row.includes(toolIntent))).toBe(true);

		mode.composer.clearDraft();
		term.type("/tree");
		term.press("enter");
		await term.waitFor(rows => rows.some(row => row.includes("Session Tree")));
		term.press("alt+d");
		term.type("Before the frozen tool call");
		await term.settle();
		term.press("enter");
		await term.waitFor(
			rows =>
				rows.some(row => row.includes("Navigated to selected point")) && !rows.some(row => row.includes(toolPath)),
			1000,
		);
		expect(compactRows(mode)).toBeLessThan(runningHeight);
	});

	it("keeps a reply above an open ask form in scrollback or on screen", async () => {
		const markers = Array.from({ length: 30 }, (_, i) => `Reply marker ${i + 1} of 30.`);
		fixture.start({ columns: 100, rows: 30 });
		const { mode, term } = fixture;
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		mode.addMessageToChat({
			role: "assistant",
			content: [{ type: "text", text: markers.join("\n\n") }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage: ZERO_USAGE,
			stopReason: "stop",
			timestamp: 1,
		});
		await term.waitFor(screen => screen.some(row => row.includes(markers.at(-1)!)));

		// A form taller than the rows the reply leaves free.
		const options = Array.from(
			{ length: 8 },
			(_, i) => `<label><input type="radio" name="q" value="${i}"> Option ${i}</label>`,
		);
		const closed = new AbortController();
		void mode.getToolUIContext()!.formDialog!(
			`<form><p>Pick one?</p>${options.join("")}<textarea name="notes"></textarea></form>`,
			{ signal: closed.signal },
		);
		const misplaced = () => {
			const rows = buffer();
			return markers.filter(marker => rows.filter(row => row.includes(marker)).length !== 1);
		};
		try {
			await term.waitFor(screen => screen.some(row => row.includes("Option 7")));
			for (let i = 0; i < 10 && misplaced().length > 0; i++) await term.settle();
			expect(misplaced()).toEqual([]);
			expect(viewport().some(row => row.includes(markers.at(-1)!))).toBe(true);
		} finally {
			closed.abort();
		}
		await term.waitFor(screen => !screen.some(row => row.includes("Option 7")));
		expect(misplaced()).toEqual([]);
	});

	it("asks for OSC 7501 support once per enabled period", async () => {
		const { mode, term } = fixture;
		const session = fixture.session;
		const QUERY = "\x1b]7501;?\x1b\\";
		const reply = "\x1b]7501;?:states=working,blocked\x1b\\";
		const count = (text: string) => term.memory.output.join("").split(text).length - 1;
		await withEnv(directTerminalEnv(), async () => {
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
		});
	});

	it("skips the OSC 7501 query in a multiplexer pane", async () => {
		const { mode, term } = fixture;
		const session = fixture.session;
		await withEnv({ ...directTerminalEnv(), TMUX: "/tmp/tmux-1,1,0" }, async () => {
			cfgTerminalProgramStatus.set(session.settings, true);
			await mode.init({ suppressWelcomeIntro: true });
			await term.settle();
			expect(term.memory.output.join("")).not.toContain("\x1b]7501;?");
		});
	});

	it("shows the thinking level beside the model name and drops it for a model without thinking", async () => {
		const { mode, term } = fixture;
		const session = fixture.session;
		const authStorage = session.modelRegistry.authStorage;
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
	it("keeps one job line out of compact's activity zone and restores it in a standard mode", async () => {
		const { mode, term } = fixture;
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		fixture.term.frame.setShape("band");
		await term.settle();

		const gapOpen = (): boolean | undefined =>
			createRoot(dispose => {
				try {
					const [node] = resolveChildren(mode.shell.dock.slot("editorGap").view)();
					const props = node?.props() as { term?: { open?: () => boolean } } | undefined;
					return props?.term?.open?.();
				} finally {
					dispose();
				}
			});

		mode.hud.jobs.lines.set([
			{
				id: "bg_e2e",
				name: "JOB_MARKER",
				label: "JOB_MARKER",
				tail: "",
				start: Date.now(),
				queued: false,
				holds: false,
			},
		]);
		await term.settle();
		expect(viewport().some(row => row.includes("JOB_MARKER"))).toBe(false);
		expect(gapOpen()).toBe(true);

		mode.setToolActivity("detailed");
		await term.waitFor(rows => rows.some(row => row.includes("JOB_MARKER")));
		expect(viewport().filter(row => row.includes("JOB_MARKER"))).toHaveLength(1);
		expect(gapOpen()).toBe(false);

		mode.setToolActivity("compact");
		await term.waitFor(rows => !rows.some(row => row.includes("JOB_MARKER")));
		expect(gapOpen()).toBe(true);
	});
});
