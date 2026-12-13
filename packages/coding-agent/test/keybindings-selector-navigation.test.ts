import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { KeybindingsManager, setKeybindings } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Extension } from "@oh-my-pi/pi-coding-agent/extensibility/inventory/types";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import type { SessionMessageEntry, SessionTreeNode } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { JOB_RESULT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/transcript/tool-execution";
import { signal } from "@oh-my-pi/pi-tui";
import { TempDir } from "@oh-my-pi/pi-utils";
import { formatKeyHint } from "../src/ui/keys/hints";
import { ExtensionListModel } from "../src/ui/overlays/panels/extension-list-model";
import { HistorySearch } from "../src/ui/overlays/pickers/history-search";
import { RewindSelector } from "../src/ui/overlays/pickers/rewind-selector";
import { SessionSelector } from "../src/ui/overlays/pickers/session-selector";
import { TreeSelector } from "../src/ui/overlays/pickers/tree-selector";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { firstOfKind, type LayerTerminal, mountLayer } from "./helpers/layer-terminal";

const CTRL_N = "\x0e";
const CTRL_P = "\x10";
const ALT_UP = "\x1b[1;3A";
const ALT_DOWN = "\x1b[1;3B";
const SHIFT_LEFT = "\x1b[1;2D";
const SHIFT_RIGHT = "\x1b[1;2C";
const HOME = "\x1b[H";
const END = "\x1b[F";
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";
const TEST_KEYBINDINGS = KeybindingsManager.inMemory({ "tui.select.up": "ctrl+p", "tui.select.down": "ctrl+n" });
// Branch navigation ships unbound; traversal tests opt into the documented Shift+arrow bindings.
const BRANCH_KEYBINDINGS = KeybindingsManager.inMemory({
	"app.tree.previousBranch": "shift+left",
	"app.tree.nextBranch": "shift+right",
});

const tempDirs: TempDir[] = [];
const mounted: LayerTerminal[] = [];

beforeAll(() => {
	// The default registry is TUI-only; the app registry carries the `app.tree.*` branch bindings.
	setKeybindings(KeybindingsManager.inMemory());
});

afterEach(async () => {
	for (const selector of mounted.splice(0)) selector.dispose();
	setKeybindings(KeybindingsManager.inMemory());
	HistoryStorage.close();
	await Bun.sleep(0);
	await Promise.all(tempDirs.splice(0).map(tempDir => tempDir.remove().catch(() => {})));
});

/** Mounts a selector whose `onSelect` records into the returned list; `press` sends each key then Enter. */
function mount(
	render: (onSelect: (value: string) => void) => unknown,
	fullscreen = false,
	size: { columns?: number; rows?: number } = {},
) {
	const selected: string[] = [];
	const layer = mountLayer(() => render(value => selected.push(value)) as never, { fullscreen, ...size });
	mounted.push(layer);
	const press = (...keys: string[]) => {
		for (const key of keys) {
			layer.handleInput(key);
			layer.handleInput("\n");
		}
		return selected;
	};
	return { layer, selected, press };
}

const mountTree = (roots: SessionTreeNode[], currentLeafId: string) =>
	mount(onSelect => TreeSelector({ roots, currentLeafId, terminalHeight: 40, onSelect, onCancel: () => {} }), true);

/** The same tree in a short terminal: its height drives the picker's list budget, not a fixed 40. */
const mountTreeSized = (roots: SessionTreeNode[], currentLeafId: string, rows: number, columns = 80) =>
	mount(
		onSelect =>
			TreeSelector({
				roots,
				currentLeafId,
				terminalHeight: rows,
				terminalWidth: () => columns,
				onSelect,
				onCancel: () => {},
			}),
		true,
		{ columns, rows },
	);

const toolResult = (text: string): Extract<AgentMessage, { role: "toolResult" }> => ({
	role: "toolResult",
	toolCallId: `call-${text}`,
	toolName: "read",
	content: [{ type: "text", text }],
	isError: false,
	timestamp: 2,
});

/** A tree node; a `model` node is a model_change entry the default filter hides. */
function node(
	id: string,
	children: SessionTreeNode[] = [],
	message: AgentMessage | "model" = { role: "user", content: id, timestamp: 1 },
): SessionTreeNode {
	const base = { id, parentId: null, timestamp: "2024-01-01T00:00:00Z" };
	for (const child of children) child.entry.parentId = id;
	return {
		entry:
			message === "model"
				? { ...base, type: "model_change", model: "test/model" }
				: { ...base, type: "message", message },
		children,
	};
}

function createExtension(id: string): Extension {
	return {
		id,
		kind: "tool",
		name: id,
		displayName: id,
		description: id,
		path: `/tmp/${id}.md`,
		source: { provider: "test-provider", providerName: "Test Provider", level: "project" },
		state: "active",
		raw: {},
	};
}

async function mountHistory(prompts: string[]) {
	const dir = TempDir.createSync("omp-history-nav-");
	tempDirs.push(dir);
	HistoryStorage.close();
	const storage = HistoryStorage.open(dir.join("history.db"));
	// add() batches writes behind a 100ms timer; fake timers make the flush instant.
	vi.useFakeTimers();
	try {
		const writes = prompts.map(prompt => storage.add(prompt));
		vi.advanceTimersByTime(100);
		await Promise.all(writes);
	} finally {
		vi.useRealTimers();
	}
	return mount(onSelect => HistorySearch({ source: storage, onSelect, onCancel: () => {} }));
}

describe("selector navigation keybindings", () => {
	it("uses tui.select.down in the session selector and session tree", () => {
		setKeybindings(TEST_KEYBINDINGS);
		const session = (id: string) => ({
			path: `/tmp/${id}.jsonl`,
			id,
			cwd: "/tmp",
			title: id,
			created: new Date("2024-01-01T00:00:00Z"),
			modified: new Date("2024-01-02T00:00:00Z"),
			messageCount: 1,
			size: 0,
			firstMessage: `${id} first message`,
			allMessagesText: `${id} first message`,
		});
		const sessions = mount(onSelect =>
			SessionSelector({
				sessions: [session("session-a"), session("session-b")],
				onSelect: info => onSelect(info.path),
				onCancel: () => {},
			}),
		);
		expect(sessions.press(CTRL_N)).toEqual(["/tmp/session-b.jsonl"]);
		expect(mountTree([node("root", [node("child")])], "root").press(CTRL_N)).toEqual(["child"]);
	});

	it("traverses actual turns and jumps to first/last visible tree items", () => {
		const assistant: AgentMessage = {
			role: "assistant",
			content: [{ type: "text", text: "Working on it" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 2,
		};
		const roots = [
			node("first-user", [
				node(
					"assistant",
					[
						node(
							"first-tool-result",
							[node("second-user", [node("trailing-tool-result", [], toolResult("second"))])],
							toolResult("first"),
						),
					],
					assistant,
				),
			]),
		];
		expect(mountTree(roots, "trailing-tool-result").press(ALT_UP, ALT_UP, ALT_UP, ALT_DOWN, END, HOME)).toEqual([
			"second-user",
			"assistant",
			"first-user",
			"assistant",
			"trailing-tool-result",
			"first-user",
		]);
	});

	it("honors configured row bindings before Alt+Up and Alt+Down turn traversal", () => {
		setKeybindings(KeybindingsManager.inMemory({ "tui.select.up": "alt+up", "tui.select.down": "alt+down" }));
		const roots = [node("first-user", [node("tool-result", [node("second-user")], toolResult("file"))])];
		expect(mountTree(roots, "first-user").press(ALT_DOWN, ALT_UP)).toEqual(["tool-result", "first-user"]);
	});

	it("uses rendered tree order for Home and End across branches", () => {
		const roots = [node("root", [node("active-branch"), node("inactive-branch")])];
		// Side branches list before the line they left goes on: the active branch is last.
		expect(mountTree(roots, "active-branch").press(END, HOME)).toEqual(["active-branch", "root"]);
	});

	it("leaves branch navigation unbound by default and follows configured bindings", () => {
		const roots = () => [node("root", [node("active-branch"), node("sibling-branch")])];
		// Default registry: Shift+arrows do nothing, so Enter re-selects the starting row.
		expect(mountTree(roots(), "active-branch").press(SHIFT_RIGHT, SHIFT_LEFT)).toEqual([
			"active-branch",
			"active-branch",
		]);
		setKeybindings(KeybindingsManager.inMemory({ "app.tree.nextBranch": "ctrl+n" }));
		expect(mountTree(roots(), "active-branch").press(CTRL_N)).toEqual(["sibling-branch"]);
	});

	it.each([
		[
			"cycles visible branches through filtered heads",
			[
				node("root", [
					node("active-branch"),
					node("filtered-branch", [], "model"),
					node("promoted-head", [node("promoted-message")], "model"),
				]),
			],
			"active-branch",
			[SHIFT_RIGHT, SHIFT_LEFT],
			["promoted-message", "active-branch"],
		],
		[
			"wraps Shift+Left past a branch head that is itself a fork",
			[node("root", [node("a", [node("a1"), node("a2")]), node("b")])],
			"a1",
			Array(5).fill(SHIFT_LEFT),
			["a2", "a", "b", "a1", "a2"],
		],
		[
			"continues across nested fork depths",
			[
				node("root", [
					node("outer-active", [node("inner-active", [node("inner-leaf")]), node("inner-sibling")]),
					node("outer-sibling"),
				]),
			],
			"inner-leaf",
			[SHIFT_RIGHT, SHIFT_RIGHT, SHIFT_LEFT],
			["outer-sibling", "outer-active", "outer-sibling"],
		],
	])("branch navigation %s", (_name, roots, leaf, keys, expected) => {
		setKeybindings(BRANCH_KEYBINDINGS);
		expect(mountTree(roots, leaf).press(...keys)).toEqual(expected);
	});

	it("keeps branch navigation winning when a branch action claims Alt+Enter", () => {
		setKeybindings(KeybindingsManager.inMemory({ "app.tree.nextBranch": "alt+enter" }));
		const root = node("root", [node("active", [node("result", [], toolResult("file.txt"))]), node("sibling")]);

		const selector = mountTree([root], "result");

		// Alt+Enter is claimed by branch navigation, so details fall back to Alt+I and the action stays listed.
		const picker = firstOfKind(selector.layer.term.surface.layer()[0]!, "picker")!;
		const actions = (picker.props() as { actions?: readonly { id: string }[] }).actions ?? [];
		expect(actions.map(action => action.id)).toContain("details");
		selector.layer.press("alt+i");
		expect(selector.layer.text()).toContain("Status: Success");

		selector.layer.press("alt+enter", "enter");
		expect(selector.selected).toEqual(["sibling"]);
	});

	it("opens the selected tool record from the actions menu when every details key is branch-bound", () => {
		setKeybindings(
			KeybindingsManager.inMemory({
				"app.tree.previousBranch": ["alt+enter", "alt+v"],
				"app.tree.nextBranch": "alt+i",
			}),
		);
		const root = node("root", [node("active", [node("result", [], toolResult("file.txt"))]), node("sibling")]);

		const selector = mountTree([root], "result");

		// Alt+Enter, Alt+I, and Alt+V all navigate branches, so the details action has no key.
		selector.layer.press("alt+x");
		expect(selector.layer.text()).toContain("Tool details");
		selector.layer.press("enter");
		expect(selector.layer.text()).toContain("Status: Success");

		// The three claimed chords still navigate, and Enter switches to the selected branch.
		selector.layer.press("alt+enter", "enter");
		selector.layer.press("alt+i", "enter");
		selector.layer.press("alt+v", "enter");
		expect(selector.selected).toEqual(["sibling", "active", "sibling"]);
	});

	it("can focus and open the tool-details action even when every menu chord is branch-bound", () => {
		setKeybindings(
			KeybindingsManager.inMemory({
				"app.tree.previousBranch": ["alt+enter", "alt+v", "alt+x"],
				"app.tree.nextBranch": ["alt+i", "f1", "tab"],
			}),
		);
		const root = node("root", [node("active", [node("result", [], toolResult("file.txt"))]), node("sibling")]);
		const selector = mountTree([root], "result");
		expect(selector.layer.text()).toContain("[ Tool details ]");
		expect(selector.layer.text()).toContain(`${formatKeyHint("down")}, ${formatKeyHint("enter")}: tool details menu`);

		selector.layer.press("down", "enter");
		expect(selector.layer.text()).toContain("Actions");
		selector.layer.press("enter");
		expect(selector.layer.text()).toContain("Status: Success");

		selector.layer.press("tab", "enter");
		expect(selector.selected).toEqual(["sibling"]);
	});

	it("shows open and close hints without offering scroll aliases when navigation claims the scroll keys", () => {
		setKeybindings(
			KeybindingsManager.inMemory({
				"app.tree.nextBranch": ["alt+enter", "shift+down"],
				"app.tree.graph": "shift+up",
			}),
		);
		const record = ["first output line", ...Array(16).fill("intermediate"), "last output line"].join("\n");
		const call: AgentMessage = {
			...createAssistantMessage(""),
			stopReason: "toolUse",
			content: [
				{
					type: "toolCall",
					id: "call-record",
					name: "read",
					arguments: {
						i: "Find the final output of the long trace with an overly long tool intent",
						path: "a".repeat(150),
					},
				},
			],
		};
		const result = { ...toolResult(record), toolCallId: "call-record" };
		const roots = [
			node("root", [node("active", [node("call", [node("result", [], result)], call)]), node("sibling")]),
		];
		const { layer, selected } = mountTreeSized(roots, "result", 24, 44);
		expect(layer.text()).toContain(`${formatKeyHint("alt+i")}: tool details`);

		layer.press("alt+i");
		const details = layer.text();
		expect(details).toContain(`${formatKeyHint("alt+i")}: close`);
		expect(details).not.toContain(": scroll");
		layer.press("alt+k", "alt+j", "alt+pageUp", "alt+pageDown");
		expect(layer.text()).toEqual(details);

		layer.press("shift+up");
		expect(layer.text()).toContain("[branches]");
		layer.press("shift+up", "end", "alt+i", "shift+down", "enter");
		expect(selected).toEqual(["sibling"]);
	});

	it.each([
		["failed", "job-1", "Failed", "final tool output"],
		["cancelled", "job-1", "Cancelled", "final tool output"],
		["completed", "job-1", "Success", "final tool output"],
		["completed", "other-job", "Background launch (no saved final result)", "background launch text"],
		["running", "job-1", "Background launch (no saved final result)", "background launch text"],
	])("uses the saved Bash frame only when the call's own job has settled (%s, %s)", (state, jobId, status, output) => {
		const saved: SessionTreeNode = {
			entry: {
				type: "custom",
				id: "saved",
				parentId: null,
				timestamp: "2024-01-01T00:00:01Z",
				customType: JOB_RESULT_CUSTOM_TYPE,
				data: {
					toolCallId: "call-1",
					toolName: "bash",
					result: {
						content: [{ type: "text", text: "final tool output" }],
						details: { async: { state, jobId, type: "bash" } },
					},
				},
			},
			children: [],
		};
		const result: AgentMessage = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "bash",
			content: [{ type: "text", text: "background launch text" }],
			details: { async: { state: "running", jobId: "job-1", type: "bash" } },
			isError: false,
			timestamp: 2,
		};
		// A terminal frame can be recorded after navigating off the call's branch.
		const { layer } = mountTree([node("root", [node("result", [], result), saved])], "result");
		layer.press("alt+enter");
		expect(layer.text()).toContain(`Status: ${status}`);
		expect(layer.text()).toContain(output);
		expect(layer.text()).not.toContain(
			output === "final tool output" ? "background launch text" : "final tool output",
		);
	});

	it("rewraps a long write input at grapheme boundaries when the tree narrows", () => {
		const columns = signal(42);
		const call: AgentMessage = {
			...createAssistantMessage(""),
			stopReason: "toolUse",
			content: [
				{
					type: "toolCall",
					id: "call-write",
					name: "write",
					arguments: { content: `x界👩‍💻${" ".repeat(16)}tail${"z".repeat(50 * 1024)}` },
				},
			],
		};
		const result: AgentMessage = { ...toolResult("saved"), toolCallId: "call-write", toolName: "write" };
		const roots = [node("call", [node("result", [], result)], call)];
		const { layer } = mount(
			onSelect =>
				TreeSelector({
					roots,
					currentLeafId: "result",
					terminalHeight: 40,
					terminalWidth: columns,
					onSelect,
					onCancel: () => {},
				}),
			true,
			{ columns: columns(), rows: 40 },
		);
		layer.press("alt+enter");
		expect(layer.text()).toContain('Arguments: {"content":"x');
		expect(layer.text()).toContain("界👩‍💻");

		columns.set(41);
		const narrowed = layer.text(41);
		expect(narrowed).toContain("x界👩‍💻                ta");
		expect(narrowed).toContain("ilzz");
		expect(narrowed).not.toContain('Arguments: {"content":"x');
		layer.press("shift+down");
		expect(layer.text()).not.toContain("Status: Success");
	});

	it.each([9, 12])("keeps an opened tool record readable and scrollable in a %i-row window", rows => {
		setKeybindings(KeybindingsManager.inMemory());
		const record = [
			"first output line",
			...Array.from({ length: 12 }, (_, index) => `detail line ${index + 1}`),
			"END OF RECORD",
		].join("\n");
		const result: AgentMessage = {
			role: "toolResult",
			toolCallId: "call-record",
			toolName: "read",
			content: [{ type: "text", text: record }],
			isError: false,
			timestamp: 2,
		};
		const roots = [node("root", [node("active", [node("result", [], result)]), node("sibling")])];
		const { layer } = mountTreeSized(roots, "result", rows);

		layer.press("alt+enter");
		// A short window still shows the record's head instead of clipping every detail row.
		const opened = layer.text();
		expect(opened).toContain("Status: Success");
		expect(opened).not.toContain("END OF RECORD");

		for (let index = 0; index < 40; index++) layer.press("shift+down");
		expect(layer.text()).toContain("END OF RECORD");
		for (let index = 0; index < 40; index++) layer.press("shift+up");
		expect(layer.text()).toContain("Status: Success");
	});

	it("recomputes branch targets after the filter changes", () => {
		setKeybindings(BRANCH_KEYBINDINGS);
		const tree = mountTree(
			[node("root", [node("active-branch"), node("model-branch", [], "model")])],
			"active-branch",
		);
		tree.press(SHIFT_RIGHT);
		// Alt+A reveals the model-change branch hidden by the default filter.
		tree.layer.handleInput("\x1ba");
		expect(tree.press(SHIFT_RIGHT)).toEqual(["active-branch", "model-branch"]);
	});

	it("uses PageUp and PageDown to move by a visible page in the session tree", () => {
		let chain = node("node-25");
		for (let index = 24; index >= 0; index--) chain = node(`node-${index}`, [chain]);
		expect(mountTree([chain], "node-0").press(PAGE_DOWN, PAGE_UP)).toEqual(["node-20", "node-0"]);
	});

	it("uses tui.select.up in the esc-esc rewind selector", async () => {
		await Settings.init({ inMemory: true, cwd: process.cwd() });
		try {
			setKeybindings(TEST_KEYBINDINGS);
			const ids = ["first", "second", "third"];
			const entries: SessionMessageEntry[] = ids.map((id, index) => ({
				type: "message",
				id,
				parentId: index === 0 ? null : ids[index - 1]!,
				timestamp: "2024-01-01T00:00:00Z",
				message: { role: "user", content: `${id} prompt`, timestamp: 1 },
			}));
			const rewind = mount(onSelect => RewindSelector({ entries, onSelect, onCancel: () => {} }), true);
			expect(rewind.press(CTRL_P)).toEqual(["second"]);
		} finally {
			resetSettingsForTest();
		}
	});

	it("navigates the extension list with tui.select.down while bare j/k feed the search filter", () => {
		setKeybindings(TEST_KEYBINDINGS);
		const list = new ExtensionListModel(["tool-a", "tool-b"].map(createExtension));
		list.key("ctrl+n", undefined);
		expect(list.selectedExtension()?.id).toBe("tool-a");
		const search = new ExtensionListModel(["jira", "json", "apple"].map(createExtension));
		for (const ch of "jira") search.key(ch, ch);
		expect(search.search.text).toBe("jira");
	});

	it("uses tui.select.down in history search", async () => {
		setKeybindings(TEST_KEYBINDINGS);
		const history = await mountHistory(["old prompt", "middle prompt", "new prompt"]);
		expect(history.press(CTRL_N)).toEqual(["middle prompt"]);
	});

	it("supports page and home/end navigation in history search", async () => {
		// getRecent returns newest-first, so index 0 is "p14" and index 14 is "p0".
		const history = await mountHistory(Array.from({ length: 15 }, (_, i) => `p${i}`));
		// 0 → 10 (p4), End → 14 (p0), 14 → 4 (p10), Home → 0 (p14).
		expect(history.press(PAGE_DOWN, END, PAGE_UP, HOME)).toEqual(["p4", "p0", "p10", "p14"]);
	});
});
