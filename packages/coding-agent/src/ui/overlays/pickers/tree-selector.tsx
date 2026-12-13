/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The session tree (`/tree`): every entry of the session as a `tree` picker,
 * at each fork its side branches first and the line that went on last (at the
 * fork's depth), a Branches graph, entry filters, and fuzzy search over entry
 * text and a tool result's recorded purpose. Enter switches to the selected
 * entry (Shift+Enter summarizes the abandoned branch first); Shift+L labels it
 * (the label editor takes the preview pane). A tool record shows its saved
 * status, input and output; its help names keys available in the current map.
 */
import { batch, computed, effect, type JSXNode, type KeyEvent, nativeRendering, signal } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { compactionEntryLabel, shakeDeltaMarker } from "../../../session/compaction/transcript-label";
import { ConversationGraph, conversationGraphShown } from "./conversation-graph";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isRecord, sanitizeText } from "@oh-my-pi/pi-utils";
import { wrapChars } from "@oh-my-pi/pi-tui/text/width";
import { INTENT_FIELD, type TspPickerAction, type TspPickerItem, type TspSpan, type TspText } from "@oh-my-pi/pi-wire";
import {
	advisorLabel,
	advisorTreeDisplay,
	collectToolCalls,
	entrySearchText,
	formatToolCall,
	joinTextContent,
	modelUsageLabel,
	SEARCH_TEXT_LIMIT,
	sanitizeTreeField,
	serviceTierLabel,
	stripSystemWrapperTags,
	type TreeToolCall,
} from "../../../modes/view-model/overlays/tree-entry-labels";
import {
	isUserRequestEntry,
	textContent,
	type TranscriptEntryLike,
} from "../../../session/transcript/transcript-entry";
import { toolResultReplies } from "../../../session/transcript/reply-write";
import {
	asyncJobState,
	isSettledJobFrame,
	jobResultOf,
	type ToolResultFrame,
} from "../../../session/transcript/tool-execution";
import { sessionConversationTree } from "../../../session/conversation-tree";
import { type ConversationRow, conversationRows } from "../../../modes/view-model/overlays/conversation-rows";
import { TREE_FILTER_MODES, type TreeFilterMode } from "../../../modes/view-model/overlays/tree-selector";
import { resolveAssistantErrorPresentation } from "../../../session/transcript/transcript-render-helpers";
import { fuzzyMatch } from "../../../utils/fuzzy";
import { replaceTabs } from "../../../utils/text-width";
import "../../styles/pickers/tree";
import { TREE_ACTIONS_TRIGGER, type TreeLookRow, type TreeLookTerm } from "../../styles/pickers/tree";
import { editLine, type LineState } from "../settings/line-edit";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { matchesAppInterrupt, matchesSelectCancel, selectKeyId } from "../../../config/keybindings/matchers";
import { collectBlocks, type Target, targetCopy, turnPreview } from "./copy-selector";
import { closeAction, PICKER_KEY, pickerAction } from "./select-sheet";
import { actionKeyId, confirmKbd, formatKeyHint, formatKeyHints, kbdOf } from "../../keys/hints";

/** A persisted session entry as the tree shows it. */
export type SessionTreeEntry = { id: string; parentId: string | null } & (
	| TranscriptEntryLike
	| { type: "compaction"; tokensBefore: number }
	| { type: "branch_summary"; summary: string }
	| { type: "model_change"; model: string }
	| { type: "thinking_level_change"; thinkingLevel?: string | null }
	| { type: "custom"; customType: string; data?: unknown }
	| { type: "label"; label?: string }
	| { type: "title_change"; title: string }
	| { type: "mode_change"; mode: string }
	| { type: string }
);

/** One node of the session tree. */
export interface TreeSelectorNode {
	entry: SessionTreeEntry;
	children: TreeSelectorNode[];
	label?: string;
}

export interface TreeSelectorProps {
	readonly roots: readonly TreeSelectorNode[];
	/** The session's current leaf. */
	readonly currentLeafId: string | null;
	/** Terminal rows (live when supplied as an accessor): the list pages by about half of them. */
	readonly terminalHeight: number | (() => number);
	/** Terminal columns, used to wrap an opened tool record. */
	readonly terminalWidth?: () => number;
	onSelect(entryId: string, options: { summarize: boolean }): void;
	onCancel(): void;
	onLabelChange?(entryId: string, label: string | undefined): void;
	readonly initialFilterMode?: TreeFilterMode;
	/** The sheet's subtitle. */
	readonly sessionName?: string;
}

const FILTER_TABS = [
	{ id: "branches", label: "Branches" },
	{ id: "default", label: "Default" },
	{ id: "no-tools", label: "No tools" },
	{ id: "user-only", label: "User only" },
	{ id: "labeled-only", label: "Labeled" },
	{ id: "all", label: "All" },
] as const;
const FILTER_LABELS: Readonly<Record<TreeFilterMode, string>> = {
	branches: "[branches]",
	default: "[default]",
	"no-tools": "[no-tools]",
	"user-only": "[user]",
	"labeled-only": "[labeled]",
	all: "[all]",
};
/** Keys straight to an entry filter; Alt+B swaps between the graph and the entry list. */
const FILTER_KEYS: Readonly<Record<string, TreeFilterMode>> = {
	"alt+d": "default",
	"alt+t": "no-tools",
	"alt+u": "user-only",
	"alt+l": "labeled-only",
	"alt+a": "all",
};
/** Bookkeeping entries the default view hides. */
const SETTINGS_ENTRIES: Readonly<Record<string, true>> = {
	label: true,
	custom: true,
	model_change: true,
	model_usage: true,
	thinking_level_change: true,
	service_tier_change: true,
	sampling_change: true,
	title_change: true,
	credential_pin: true,
	session_init: true,
	ttsr_injection: true,
	mode_change: true,
	reset_boundary: true,
};

/** A part of an entry's row text. */
interface EntryPart {
	readonly t: string;
	readonly s?: string;
	readonly strong?: boolean;
}

/** The marker a tool result's image block contributes to its record. */
interface TreeResultImageRef {
	readonly mimeType: string;
}

/** An opened tool record: the entry it belongs to and its sanitized text. */
interface ToolDetailsView {
	readonly id: string;
	readonly text: string;
}

interface MessageLike {
	role: string;
	content?: unknown;
	stopReason?: string;
	toolCallId?: string;
	toolName?: string;
	command?: string;
	code?: string;
	output?: string;
	exitCode?: number;
	cancelled?: boolean;
	isError?: boolean;
	details?: unknown;
}

function messageOf(entry: SessionTreeEntry): MessageLike | undefined {
	return entry.type === "message" && "message" in entry ? (entry.message as MessageLike) : undefined;
}

const normalize = (text: string): string => text.replace(/[\n\t]/g, " ").trim();
/** Text for a single-line row or header: line breaks fold to spaces, escapes and controls go, tabs expand. */
const rowText = (text: string): string => replaceTabs(sanitizeText(text.replace(/[\r\n\u2028\u2029]/g, " ")));

/** The recorded call behind a tool result, when its assistant message is in the tree. */
function toolCallOf(entry: SessionTreeEntry, toolCalls: ReadonlyMap<string, TreeToolCall>): TreeToolCall | undefined {
	const message = messageOf(entry);
	return message?.role === "toolResult" && message.toolCallId ? toolCalls.get(message.toolCallId) : undefined;
}

/** A tool result's recorded purpose (`i`), the text `/tree` searches by. */
function toolIntent(entry: SessionTreeEntry, toolCalls: ReadonlyMap<string, TreeToolCall>): string | undefined {
	const intent = toolCallOf(entry, toolCalls)?.arguments[INTENT_FIELD];
	return typeof intent === "string" ? sanitizeTreeField(intent) : undefined;
}

/** A tool result's first image block, shown as a marker in its record. */
function treeResultImage(content: readonly unknown[]): TreeResultImageRef | undefined {
	return content.find(
		(candidate): candidate is TreeResultImageRef =>
			isRecord(candidate) && candidate.type === "image" && typeof candidate.mimeType === "string",
	);
}

/** Tool arguments as text; an unserializable record reads as unavailable instead of throwing. */
function serializeArguments(value: unknown): string {
	try {
		return JSON.stringify(value) ?? "(unavailable)";
	} catch {
		return "(unavailable)";
	}
}

function asyncJobDetails(details: unknown): Record<string, unknown> | undefined {
	return isRecord(details) && isRecord(details.async) ? details.async : undefined;
}

/** The selected record's input and output, with its saved terminal frame if it started a background job. */
function toolDetails(
	entry: SessionTreeEntry,
	toolCalls: ReadonlyMap<string, TreeToolCall>,
	settledJob: (callId: string, start: unknown) => ToolResultFrame | undefined,
): string | undefined {
	const message = messageOf(entry);
	if (!message) return undefined;
	if (message.role === "toolResult") {
		const background = asyncJobState(message.details) === "running";
		const frame = background && message.toolCallId ? settledJob(message.toolCallId, message.details) : undefined;
		const state = asyncJobState(frame?.details ?? message.details);
		const status =
			state === "running"
				? "Background launch (no saved final result)"
				: state === "cancelled"
					? "Cancelled"
					: state === "failed" || (state !== "completed" && message.isError)
						? "Failed"
						: "Success";
		const content = frame?.content ?? message.content;
		const blocks = Array.isArray(content) ? content : [];
		const output = typeof content === "string" ? content : textContent(blocks, "\n");
		const details = frame?.details ?? message.details;
		const image =
			treeResultImage(blocks) ??
			(isRecord(details) && Array.isArray(details.images) ? treeResultImage(details.images) : undefined);
		const replies = toolResultReplies(details);
		const sections = image ? [`[Image: ${sanitizeTreeField(image.mimeType)}]`] : [];
		sections.push(...(frame && replies.length === 0 ? toolResultReplies(message.details) : replies));
		if (output) sections.push(output);
		const result = sections.join("\n\n") || "(no output)";
		const call = toolCallOf(entry, toolCalls);
		return sanitizeText(
			`Status: ${status}\nArguments: ${call ? serializeArguments(call.arguments) : "(unavailable)"}\nResult:\n${result}`,
		);
	}
	if (message.role === "bashExecution" || message.role === "pythonExecution") {
		const args = message.role === "bashExecution" ? { command: message.command } : { code: message.code };
		const status = message.cancelled
			? "Cancelled"
			: message.exitCode === undefined
				? "Exit code unavailable"
				: `${message.exitCode === 0 ? "Success" : "Failed"} (exit code ${message.exitCode})`;
		const output = typeof message.output === "string" && message.output ? message.output : "(no output)";
		return sanitizeText(`Status: ${status}\nArguments: ${serializeArguments(args)}\nResult:\n${output}`);
	}
	return undefined;
}

const TREE_NAVIGATION_ACTIONS = ["app.tree.previousBranch", "app.tree.nextBranch", "app.tree.graph"] as const;

/** Optional details controls never take a configured selector or tree navigation key. */
function freeTreeKey(candidates: readonly string[]): string | undefined {
	const keybindings = getKeybindings();
	return candidates.find(
		key =>
			selectKeyId(key, keybindings) === key &&
			!matchesAppInterrupt(key, keybindings) &&
			!matchesSelectCancel(key, keybindings) &&
			!TREE_NAVIGATION_ACTIONS.some(action => keybindings.matchesId(key, action)),
	);
}
const treeDetailsKey = () => freeTreeKey(["alt+enter", "alt+i", "alt+v"]);
const treeActionsKey = () => freeTreeKey(["alt+x", "f1", "tab"]);
const treeScrollUpKey = () => freeTreeKey(["shift+up"]);
const treeScrollDownKey = () => freeTreeKey(["shift+down"]);

/** The id of the one-row Tool details menu; session entry ids never reach it. */
const TREE_DETAILS_ACTION = "tree-tool-details";

/** An entry's row text as styled parts; a tool result is named by its call in `toolCalls`. */
function entryParts(entry: SessionTreeEntry, toolCalls: ReadonlyMap<string, TreeToolCall>): EntryPart[] {
	const message = messageOf(entry);
	if (message) {
		const content = normalize(joinTextContent(message.content, SEARCH_TEXT_LIMIT));
		switch (message.role) {
			case "user":
				return [
					{ t: "user: ", s: "accent", strong: true },
					{ t: content, s: "accent", strong: true },
				];
			case "developer":
				return [
					{ t: "developer: ", s: "dim" },
					{ t: content, s: "muted" },
				];
			case "assistant": {
				const head: EntryPart = { t: "assistant: ", s: "success" };
				const presentation = resolveAssistantErrorPresentation(
					message as Extract<AgentMessage, { role: "assistant" }>,
				);
				if (presentation.kind === "compact-recovered") return [head, { t: presentation.text, s: "dim" }];
				if (content) return [head, { t: content }];
				if (presentation.kind === "full") {
					return [head, { t: normalize(presentation.text).slice(0, 80), s: "error" }];
				}
				if (message.stopReason === "aborted") return [head, { t: "(aborted)", s: "muted" }];
				return [head, { t: "(no content)", s: "muted" }];
			}
			case "toolResult": {
				const call = toolCallOf(entry, toolCalls);
				if (call) {
					const intent = call.arguments[INTENT_FIELD];
					const label = typeof intent === "string" ? sanitizeTreeField(intent) : "";
					const summary = formatToolCall(call.name, call.arguments);
					return label ? [{ t: `${label} ` }, { t: summary, s: "muted" }] : [{ t: summary, s: "muted" }];
				}
				return [{ t: `[${message.toolName ?? "tool"}]`, s: "muted" }];
			}
			case "bashExecution":
				return [{ t: `[bash]: ${normalize(message.command ?? "")}`, s: "dim" }];
			default:
				return [{ t: `[${message.role}]`, s: "dim" }];
		}
	}
	const record = entry as Record<string, unknown> & { type: string };
	switch (record.type) {
		case "custom_message": {
			const action = compactionEntryLabel(record, currentTheme().symbols);
			if (action && record.customType !== "handoff") return [{ t: action, s: "borderAccent" }];
			if (record.customType === "advisor") {
				const { qualifier, text } = advisorTreeDisplay(record.details);
				return [
					{ t: advisorLabel(qualifier), s: "customMessageLabel" },
					{ t: normalize(text), s: "muted" },
				];
			}
			return [
				{ t: `[${action ?? String(record.customType)}]: `, s: "customMessageLabel" },
				{ t: normalize(stripSystemWrapperTags(joinTextContent(record.content))), s: "muted" },
			];
		}
		case "compaction":
			return [
				{
					t: `[${compactionEntryLabel(record, currentTheme().symbols)}: ${Math.round(Number(record.tokensBefore) / 1000)}k tokens]`,
					s: "borderAccent",
				},
			];
		case "branch_summary":
			return [{ t: "[branch summary]: ", s: "warning" }, { t: normalize(String(record.summary)) }];
		case "model_change":
			return [{ t: `[model: ${String(record.model)}]`, s: "dim" }];
		case "model_usage":
			return [{ t: modelUsageLabel(record), s: "dim" }];
		case "thinking_level_change":
			return [{ t: `[thinking: ${String(record.thinkingLevel ?? "off")}]`, s: "dim" }];
		case "custom": {
			const action = compactionEntryLabel(record, currentTheme().symbols);
			return action
				? [{ t: action, s: "borderAccent" }]
				: [{ t: `[custom: ${String(record.customType)}]`, s: "dim" }];
		}
		case "label":
			return [{ t: `[label: ${String(record.label ?? "(cleared)")}]`, s: "dim" }];
		case "title_change":
			return [{ t: `[title: ${normalize(String(record.title))}]`, s: "dim" }];
		case "mode_change":
			return [{ t: `[mode: ${String(record.mode)}]`, s: "dim" }];
		case "service_tier_change":
			return [{ t: serviceTierLabel(record.serviceTier), s: "dim" }];
		case "credential_pin":
			return [{ t: `[credential pin: ${sanitizeTreeField(String(record.provider))}]`, s: "dim" }];
		default:
			return [{ t: `[${record.type.replaceAll("_", " ")}]`, s: "dim" }];
	}
}

function partSpan(part: EntryPart): TspSpan {
	const tokens = [part.s, part.strong ? "strong" : undefined].filter(Boolean).join(" ");
	return tokens ? { t: rowText(part.t), s: tokens } : { t: rowText(part.t) };
}

/** One structural row of the tree. */
interface Row {
	readonly node: TreeSelectorNode;
	readonly depth: number;
	readonly parent: string | undefined;
	/** Branches of the fork a side branch's head leaves (more than one); 1 on a line going on at its fork's depth. */
	readonly siblings: number;
	readonly lastSibling: boolean;
	/** Per guide level above the row: whether the fork it hangs under still has branches below it. */
	readonly guides: readonly boolean[];
	/** A row of the Branches tab: a split or a branch's end, on the entry Enter switches to. */
	readonly branch?: ConversationRow;
}

/**
 * The session's branches as its conversation tree (the Branches tab): every leaf of the session tree, the current
 * branch first, merged (`buildConversationTree`) into splits snapped to their turn and leaves named by why
 * they split. Each row stands on the entry Enter switches to: a split's last shared entry, or a leaf's last entry.
 */
function branchRows(
	roots: readonly TreeSelectorNode[],
	nodeById: ReadonlyMap<string, TreeSelectorNode>,
	leafId: string | null,
): Row[] {
	const tree = sessionConversationTree(roots, leafId);
	const rows: Row[] = [];
	const placed = new Set<string>();
	// A leaf moved back onto a split (the current leaf, with nothing new after it) is that split's row.
	for (const row of tree ? conversationRows(tree, true) : []) {
		// A split before any entry (several roots) has nothing to switch to; a leaf where branches part (the current
		// leaf, moved back without a new entry) is that split's row.
		const node = row.at === undefined ? undefined : nodeById.get(row.at);
		if (!node || placed.has(node.entry.id)) continue;
		placed.add(node.entry.id);
		rows.push({
			node,
			depth: row.shape.depth,
			parent: undefined,
			siblings: 1,
			lastSibling: true,
			guides: [],
			branch: row,
		});
	}
	return rows;
}

export function TreeSelector(props: TreeSelectorProps): JSXNode {
	const leafId = props.currentLeafId;
	const toolCalls = collectToolCalls(props.roots);
	// Item lists rebuild on every filter or search change; keep transient hints out of the cached labels.
	const partsCache = new Map<SessionTreeEntry, readonly EntryPart[]>();
	const partsOf = (entry: SessionTreeEntry): readonly EntryPart[] => {
		let parts = partsCache.get(entry);
		if (!parts) partsCache.set(entry, (parts = entryParts(entry, toolCalls)));
		return parts;
	};
	// Iterative walks throughout: a long linear session nests thousands of entries deep.
	const parentOf = new Map<string, string | null>();
	for (const root of props.roots) parentOf.set(root.entry.id, null);
	const visited: TreeSelectorNode[] = [];
	const unvisited = [...props.roots];
	for (let node = unvisited.pop(); node; node = unvisited.pop()) {
		visited.push(node);
		for (const child of node.children) {
			parentOf.set(child.entry.id, node.entry.id);
			unvisited.push(child);
		}
	}
	// Entries at and under each node; parents were visited before their children.
	const sizeOf = new Map<TreeSelectorNode, number>();
	for (let at = visited.length - 1; at >= 0; at--) {
		const node = visited[at]!;
		let size = 1;
		for (const child of node.children) size += sizeOf.get(child)!;
		sizeOf.set(node, size);
	}
	const activePath = new Set<string>();
	for (let id: string | null | undefined = leafId; id; id = parentOf.get(id)) activePath.add(id);
	/**
	 * `nodes` with the branch the line goes on along first: the one holding the current leaf, else the largest (the
	 * newest of equals), so an abandoned stub, not the line that went on past it, is what nests as a side branch.
	 */
	const continuingFirst = (nodes: readonly TreeSelectorNode[]): readonly TreeSelectorNode[] => {
		if (nodes.length < 2) return nodes;
		let main = nodes.findIndex(node => activePath.has(node.entry.id));
		if (main < 0)
			for (let at = 0; at < nodes.length; at++)
				if (main < 0 || sizeOf.get(nodes[at]!)! >= sizeOf.get(nodes[main]!)!) main = at;
		return main === 0 ? nodes : [nodes[main]!, ...nodes.slice(0, main), ...nodes.slice(main + 1)];
	};

	/**
	 * Rows in pre-order, laid out as the Branches graph lays out lanes: at a fork the first branch (the one holding
	 * the current leaf) goes on at the fork's depth, the others nest one level deeper and come first, each closing
	 * (`└─`) before the line they left goes on. Depth and guides so grow with side branches nested in side branches,
	 * never with the number of forks along one line (every rewind leaves one). Only `live` subtrees (those holding a
	 * row that shows) count as branches, so a fork whose other branches the filter hides entirely reads as a linear
	 * chain; `shown` picks the rows emitted. `forks` collects the entries whose branches nest.
	 */
	const layout = (
		live: (node: TreeSelectorNode) => boolean,
		shown: (node: TreeSelectorNode) => boolean,
	): { rows: Row[]; forks: Set<string> } => {
		const out: Row[] = [];
		const forks = new Set<string>();
		const pending: Row[] = [];
		/**
		 * Push `nodes` (live, rendered order) as siblings onto the `pending` stack so they pop in rendered order;
		 * `siblings` counts the whole fork they leave (a lone side branch still heads a branch).
		 */
		const pushSiblings = (
			nodes: readonly TreeSelectorNode[],
			depth: number,
			parent: string | undefined,
			guides: readonly boolean[],
			siblings = nodes.length,
		): void => {
			for (let index = nodes.length - 1; index >= 0; index--) {
				const lastSibling = index === nodes.length - 1;
				pending.push({ node: nodes[index]!, depth, parent, siblings, lastSibling, guides });
			}
		};
		// Roots never go on from one another: the current leaf's comes first, the rest in order.
		const roots = props.roots.filter(live);
		const activeRoot = roots.findIndex(root => activePath.has(root.entry.id));
		if (activeRoot > 0) roots.unshift(...roots.splice(activeRoot, 1));
		pushSiblings(roots, 0, undefined, []);
		for (let row = pending.pop(); row; row = pending.pop()) {
			if (shown(row.node)) out.push(row);
			const { node, depth, parent, siblings, lastSibling, guides } = row;
			// A branch head keeps its fork's guide running down its own branch while siblings follow it:
			// whatever the filter hides, the rows under it show where they hang.
			const below = siblings > 1 && depth > 0 ? guides.with(depth - 1, !lastSibling) : guides;
			const children = continuingFirst(node.children.filter(live));
			if (children.length > 1) forks.add(node.entry.id);
			if (roots.length > 1 && parent === undefined) {
				// Several roots: each one's entries hang under it.
				pushSiblings(children, depth + 1, node.entry.id, [...below, false]);
				continue;
			}
			// The line goes on at this depth once its side branches are drawn: pushed first, it pops last.
			if (children[0])
				pending.push({
					node: children[0],
					depth,
					parent: node.entry.id,
					siblings: 1,
					lastSibling: true,
					guides: below,
				});
			if (children.length > 1)
				pushSiblings(children.slice(1), depth + 1, node.entry.id, [...below, false], children.length);
		}
		return { rows: out, forks };
	};
	const everyNode = (): boolean => true;
	const { rows } = layout(everyNode, everyNode);
	const nodeById = new Map(rows.map(row => [row.node.entry.id, row.node]));
	const branches = branchRows(props.roots, nodeById, leafId);
	const childOrder = new Map<TreeSelectorNode, readonly TreeSelectorNode[]>();
	/** `node`'s children, the branch its line goes on along first (see {@link continuingFirst}). */
	const orderedChildren = (node: TreeSelectorNode): readonly TreeSelectorNode[] => {
		let ordered = childOrder.get(node);
		if (!ordered) childOrder.set(node, (ordered = continuingFirst(node.children)));
		return ordered;
	};
	/** Terminal-dependent bounds for paging and displaying stored tool records. */
	const terminalRows = (): number =>
		typeof props.terminalHeight === "function" ? props.terminalHeight() : props.terminalHeight;
	const maxVisible = (): number =>
		Math.max(1, Math.min(Math.max(5, Math.floor(terminalRows() / 2)), terminalRows() - 8));
	const detailWidth = (): number => Math.max(2, Math.min(64, (props.terminalWidth?.() ?? 80) - 18));
	// Detail rows follow the selection: keep them inside the list window's rows after it.
	const detailHeight = (): number => Math.max(1, Math.floor(maxVisible() / 2) - 1);

	/** The entry list's filter the graph swaps back to (`app.tree.graph`). */
	let entryFilter: TreeFilterMode =
		props.initialFilterMode && props.initialFilterMode !== "branches" ? props.initialFilterMode : "default";
	// A session that never branched has no graph to show: it opens on the entry list.
	const filter = signal<TreeFilterMode>(
		props.initialFilterMode === "branches" && branches.length < 2
			? entryFilter
			: (props.initialFilterMode ?? "default"),
	);
	const search = signal<LineState>({ text: "", cursor: 0 });
	const labels = signal(new Map(rows.filter(row => row.node.label).map(row => [row.node.entry.id, row.node.label!])));
	const labelEditor = signal<{ entryId: string; line: LineState } | null>(null);
	const detailsMenu = signal(false);
	const detailsTriggerFocused = signal(false);

	const passes = (row: Row): boolean => {
		const node = row.node;
		const entry = node.entry;
		const message = messageOf(entry);
		if (message?.role === "assistant" && entry.id !== leafId) {
			const stopped = message.stopReason && message.stopReason !== "stop" && message.stopReason !== "toolUse";
			if (!joinTextContent(message.content).trim() && !stopped) return false;
		}
		const settings = SETTINGS_ENTRIES[entry.type] === true && !shakeDeltaMarker(entry);
		switch (filter()) {
			case "user-only":
				if (!isUserRequestEntry(entry)) return false;
				break;
			case "no-tools":
				if (settings || message?.role === "toolResult") return false;
				break;
			case "labeled-only":
				if (!labels().has(entry.id)) return false;
				break;
			case "all":
				break;
			default:
				if (settings) return false;
		}
		const tokens = search().text.toLowerCase().split(/\s+/).filter(Boolean);
		if (tokens.length === 0) return true;
		const text = `${entrySearchText(entry, labels().get(entry.id))} ${toolIntent(entry, toolCalls) ?? ""}`;
		return tokens.every(token => fuzzyMatch(token, text).matches);
	};
	/** A Branches-tab row passes the search on what it reads. */
	const passesBranch = (row: Row): boolean => {
		const tokens = search().text.toLowerCase().split(/\s+/).filter(Boolean);
		if (tokens.length === 0) return true;
		const text = `${row.branch!.label} ${row.branch!.detail ?? ""} ${labels().get(row.node.entry.id) ?? ""}`;
		return tokens.every(token => fuzzyMatch(token, text.toLowerCase()).matches);
	};
	/** The entry list as filtered: rows that pass, laid out over the branches that still show anything. */
	const entryLayout = computed(() => {
		const shown = new Set<string>();
		const live = new Set<string>();
		// Pre-order reversed visits children before their parent: a subtree is live when any row in it shows.
		for (let at = rows.length - 1; at >= 0; at--) {
			const node = rows[at]!.node;
			if (passes(rows[at]!)) shown.add(node.entry.id);
			if (shown.has(node.entry.id) || node.children.some(child => live.has(child.entry.id))) live.add(node.entry.id);
		}
		return layout(
			node => live.has(node.entry.id),
			node => shown.has(node.entry.id),
		);
	});
	const visible = computed(() => (filter() === "branches" ? branches.filter(passesBranch) : entryLayout().rows));

	/** The nearest visible row for `id`: itself, else its closest visible ancestor, else the first row. */
	const nearestVisible = (id: string | null): string | null => {
		const shown = new Set(visible().map(row => row.node.entry.id));
		for (let at: string | null | undefined = id; at; at = parentOf.get(at)) if (shown.has(at)) return at;
		return visible()[0]?.node.entry.id ?? null;
	};
	/** The selection the user made; shown as its nearest visible row. */
	const anchor = signal<string | null>(leafId ?? rows.at(-1)?.node.entry.id ?? null);
	const selected = computed(() => nearestVisible(anchor()));
	const expanded = signal<ToolDetailsView | undefined>(undefined);
	const detailScroll = signal(0);
	const detailLines = computed(() => {
		const details = expanded();
		return details ? wrapChars(details.text, detailWidth()) : [];
	});
	const maxDetailScroll = (): number => Math.max(0, detailLines().length - detailHeight());
	const detailPage = computed(() => {
		const offset = Math.min(detailScroll(), maxDetailScroll());
		return detailLines().slice(offset, offset + detailHeight());
	});
	effect(() => {
		const details = expanded();
		if (!details) return;
		if (details.id !== selected()) {
			expanded.set(undefined);
			return;
		}
		const max = maxDetailScroll();
		if (detailScroll() > max) detailScroll.set(max);
	});
	const selectedNode = (): TreeSelectorNode | undefined => {
		const id = selected();
		return id === null ? undefined : nodeById.get(id);
	};
	const canToggleDetails = (): boolean => {
		const node = selectedNode();
		const role = node ? messageOf(node.entry)?.role : undefined;
		return role === "toolResult" || role === "bashExecution" || role === "pythonExecution";
	};
	// A finish can be appended on another branch after a rewind. Match both identities,
	// rather than assuming it is a descendant of the launch or looking up the call id alone.
	const recordedJobs = computed(() => {
		const byCall = new Map<string, Map<string, ToolResultFrame>>();
		for (const { entry } of visited) {
			const saved = jobResultOf(entry);
			if (!saved || !isSettledJobFrame(saved.result.details)) continue;
			const jobId = asyncJobDetails(saved.result.details)?.jobId;
			if (typeof jobId !== "string") continue;
			let frames = byCall.get(saved.toolCallId);
			if (!frames) byCall.set(saved.toolCallId, (frames = new Map()));
			frames.set(jobId, saved.result);
		}
		return byCall;
	});
	const settledJob = (callId: string, details: unknown): ToolResultFrame | undefined => {
		const start = asyncJobDetails(details);
		const frames = recordedJobs().get(callId);
		if (!start || !frames) return undefined;
		for (const [id, frame] of frames) {
			if (id === start.jobId || (Array.isArray(start.jobIds) && start.jobIds.includes(id))) return frame;
		}
		return undefined;
	};
	const toggleDetails = (): boolean => {
		const node = selectedNode();
		if (!node) return false;
		const openId = expanded()?.id;
		const text = openId === node.entry.id ? undefined : toolDetails(node.entry, toolCalls, settledJob);
		if (text === undefined && openId !== node.entry.id) return false;
		batch(() => {
			detailScroll.set(0);
			expanded.set(text === undefined ? undefined : { id: node.entry.id, text: replaceTabs(text) });
		});
		return true;
	};
	const scrollDetails = (direction: -1 | 1): void => {
		const next = Math.max(0, Math.min(maxDetailScroll(), detailScroll() + direction));
		if (next !== detailScroll()) detailScroll.set(next);
	};
	// Detail rows reuse the picker's own tree rows; their ids never enter session navigation.
	let detailPrefix = "detail:";
	while (rows.some(row => row.node.entry.id.startsWith(detailPrefix))) detailPrefix = `:${detailPrefix}`;
	const index = (): number => visible().findIndex(row => row.node.entry.id === selected());
	const selectAt = (at: number): void => {
		const row = visible()[at];
		if (row) anchor.set(row.node.entry.id);
	};
	const move = (delta: number, wrap: boolean): void => {
		const total = visible().length;
		if (total === 0) return;
		let next = index() + delta;
		if (next < 0 || next >= total)
			next = wrap && Math.abs(delta) === 1 ? (next + total) % total : Math.max(0, Math.min(total - 1, next));
		selectAt(next);
	};
	const moveTurn = (direction: -1 | 1): void => {
		const shown = visible();
		for (let at = index() + direction; at >= 0 && at < shown.length; at += direction) {
			const role = messageOf(shown[at]!.node.entry)?.role;
			if (role === "user" || role === "assistant") return selectAt(at);
		}
	};
	/** Re-anchor on what shows after a filter or search change (an empty result keeps the anchor). */
	const settle = (): void => {
		if (visible().length > 0) anchor.set(nearestVisible(anchor()));
	};
	// Each entry's graph row: the first row (top to bottom) at or under it. A split precedes its branches, so the
	// entries above a split take it and those below take the end of their branch.
	const branchRowOf = new Map<string, string>();
	for (const row of branches)
		for (let id: string | null | undefined = row.node.entry.id; id && !branchRowOf.has(id); id = parentOf.get(id))
			branchRowOf.set(id, row.node.entry.id);
	/** The graph row of `id`'s branch, or of the nearest entry above it on one (bookkeeping no branch carries). */
	const rowOf = (id: string | null): string | undefined => {
		for (let at: string | null | undefined = id; at; at = parentOf.get(at)) {
			const row = branchRowOf.get(at);
			if (row) return row;
		}
		return undefined;
	};
	const setFilter = (mode: TreeFilterMode): void => {
		batch(() => {
			// Into the graph, the selected entry's branch row takes the selection; back out, that row's entry keeps it.
			if (mode === "branches" && filter() !== "branches") anchor.set(rowOf(anchor()) ?? anchor());
			if (mode !== "branches") entryFilter = mode;
			filter.set(mode);
		});
		settle();
	};
	/** `app.tree.graph`: the graph of branches, or back to the entry list as it was filtered. */
	const swapGraph = (): void => setFilter(filter() === "branches" ? entryFilter : "branches");
	const setSearch = (line: LineState): void => {
		search.set(line);
		settle();
	};
	const confirm = (summarize: boolean): void => {
		const id = selected();
		if (id) props.onSelect(id, { summarize });
	};
	const escape = (): void => {
		if (search().text) setSearch({ text: "", cursor: 0 });
		else props.onCancel();
	};
	const editLabel = (): void => {
		const id = selected();
		if (!id) return;
		const current = labels().get(id) ?? "";
		labelEditor.set({ entryId: id, line: { text: current, cursor: current.length } });
	};
	const saveLabel = (): void => {
		const editor = labelEditor();
		if (!editor) return;
		const value = editor.line.text.trim() || undefined;
		batch(() => {
			const next = new Map(labels());
			if (value) next.set(editor.entryId, value);
			else next.delete(editor.entryId);
			labels.set(next);
			labelEditor.set(null);
		});
		props.onLabelChange?.(editor.entryId, value);
	};
	const cycleFilter = (delta: 1 | -1): void => {
		const at = TREE_FILTER_MODES.indexOf(filter());
		setFilter(TREE_FILTER_MODES[(at + delta + TREE_FILTER_MODES.length) % TREE_FILTER_MODES.length]!);
	};

	/**
	 * Branch targets in rendered order: for every fork (siblings under one
	 * parent, or several roots), each branch's first visible row (its head, or
	 * the first visible row under it when the filter hides the head), keyed by
	 * every raw branch head that leads to it.
	 */
	const branchTargets = computed(() => {
		const shown = visible();
		const visibleIndex = new Map<string, number>();
		for (let at = 0; at < shown.length; at++) visibleIndex.set(shown[at]!.node.entry.id, at);
		// Rows are in pre-order: one bottom-up pass finds every node's first visible row.
		const firstVisible = new Map<string, TreeSelectorNode>();
		for (let at = rows.length - 1; at >= 0; at--) {
			const node = rows[at]!.node;
			let target = visibleIndex.has(node.entry.id) ? node : undefined;
			for (const child of target ? [] : orderedChildren(node)) {
				target = firstVisible.get(child.entry.id);
				if (target) break;
			}
			if (target) firstVisible.set(node.entry.id, target);
		}
		const byTarget = new Map<string, { heads: string[]; target: TreeSelectorNode }>();
		const addFork = (branches: readonly TreeSelectorNode[]): void => {
			if (branches.length < 2) return;
			for (const branch of branches) {
				const target = firstVisible.get(branch.entry.id);
				if (!target) continue;
				const existing = byTarget.get(target.entry.id);
				if (existing) existing.heads.push(branch.entry.id);
				else byTarget.set(target.entry.id, { heads: [branch.entry.id], target });
			}
		};
		addFork(continuingFirst(props.roots));
		for (const row of rows) addFork(orderedChildren(row.node));
		const ordered = [...byTarget.values()].sort(
			(a, b) => visibleIndex.get(a.target.entry.id)! - visibleIndex.get(b.target.entry.id)!,
		);
		const indexByHead = new Map<string, number>();
		for (let at = 0; at < ordered.length; at++) for (const head of ordered[at]!.heads) indexByHead.set(head, at);
		return { targets: ordered.map(entry => entry.target.entry.id), indexByHead };
	});
	/** The head of the branch holding `id` at its nearest fork. */
	const branchHeadOf = (id: string): string | undefined => {
		let head = id;
		for (let parent = parentOf.get(head); parent !== undefined; parent = parentOf.get(head)) {
			const siblings = parent === null ? props.roots.length : (nodeById.get(parent)?.children.length ?? 0);
			if (siblings > 1) return head;
			if (parent === null) return undefined;
			head = parent;
		}
		return undefined;
	};
	/** Select the previous/next visible branch in rendered order, wrapping, across nested forks. */
	const moveBranch = (direction: -1 | 1): void => {
		// The Branches tab lists only branches: the next one is the next row.
		if (filter() === "branches") return move(direction, true);
		const id = selected();
		if (!id) return;
		const { targets, indexByHead } = branchTargets();
		if (targets.length === 0) return;
		const head = branchHeadOf(id);
		const at = head === undefined ? -1 : (indexByHead.get(head) ?? -1);
		const next =
			at < 0 ? (direction > 0 ? 0 : targets.length - 1) : (at + direction + targets.length) % targets.length;
		anchor.set(targets[next]!);
	};

	const openDetailsMenu = (): void => {
		detailsTriggerFocused.set(false);
		detailsMenu.set(true);
	};
	const focusableDetailsTrigger = (): boolean =>
		!nativeRendering() && canToggleDetails() && !treeDetailsKey() && !treeActionsKey();

	const onKey = (key: KeyEvent): boolean => {
		if (key.kind === "release") return false;
		const keybindings = getKeybindings();
		const editor = labelEditor();
		if (editor) {
			if (keybindings.matches(key, "tui.input.submit")) saveLabel();
			else if (matchesSelectCancel(key, keybindings)) labelEditor.set(null);
			else {
				const next = editLine(editor.line, key);
				if (next) labelEditor.set({ ...editor, line: next });
			}
			return true;
		}
		const id = selectKeyId(key, keybindings);
		if (detailsMenu()) {
			if (keybindings.matches(key, "tui.select.confirm")) {
				detailsMenu.set(false);
				toggleDetails();
				return true;
			}
			if (matchesSelectCancel(key, keybindings) || matchesAppInterrupt(key, keybindings)) detailsMenu.set(false);
			return true;
		}
		if (detailsTriggerFocused()) {
			detailsTriggerFocused.set(false);
			if (id === "enter") {
				openDetailsMenu();
				return true;
			}
			if (id === "up" || matchesSelectCancel(key, keybindings) || matchesAppInterrupt(key, keybindings)) return true;
		} else if (id === "down" && focusableDetailsTrigger()) {
			detailsTriggerFocused.set(true);
			return true;
		}
		if (id && id === treeDetailsKey() && toggleDetails()) return true;
		switch (id) {
			case "up":
				move(-1, true);
				return true;
			case "down":
				move(1, true);
				return true;
			case "alt+up":
				moveTurn(-1);
				return true;
			case "alt+down":
				moveTurn(1);
				return true;
		}
		if (keybindings.matches(key, "app.tree.previousBranch")) {
			moveBranch(-1);
			return true;
		}
		if (keybindings.matches(key, "app.tree.nextBranch")) {
			moveBranch(1);
			return true;
		}
		if (!nativeRendering() && id && !treeDetailsKey() && id === treeActionsKey() && canToggleDetails()) {
			openDetailsMenu();
			return true;
		}
		if (matchesAppInterrupt(key, keybindings)) {
			escape();
			return true;
		}
		switch (id) {
			case "home":
				selectAt(0);
				return true;
			case "end":
				selectAt(visible().length - 1);
				return true;
			case "pageUp":
			case "left":
				move(-maxVisible(), false);
				return true;
			case "pageDown":
			case "right":
				move(maxVisible(), false);
				return true;
			case "shift+enter":
				confirm(true);
				return true;
			case "enter":
				// A bare LF is Shift+Enter on legacy terminals (iTerm2), as in the composer.
				confirm(key.raw === "\n");
				return true;
			case "ctrl+c":
				props.onCancel();
				return true;
			case "ctrl+shift+o":
				cycleFilter(-1);
				return true;
			case "ctrl+o":
				cycleFilter(1);
				return true;
		}
		if (keybindings.matches(key, "app.tree.graph")) {
			swapGraph();
			return true;
		}
		if (expanded()) {
			const up = treeScrollUpKey();
			if (id === up || id === treeScrollDownKey()) {
				scrollDetails(id === up ? -1 : 1);
				return true;
			}
		}
		const mode = FILTER_KEYS[key.id];
		if (mode) {
			setFilter(mode);
			return true;
		}
		if (key.id === "shift+l" && !search().text) {
			editLabel();
			return true;
		}
		const next = editLine(search(), key);
		if (next && next.text !== search().text) setSearch(next);
		else if (next) search.set(next);
		return true;
	};

	const entryItems = (): TspPickerItem[] => {
		const { rows: shown, forks } = entryLayout();
		const depthOf = new Map(shown.map(row => [row.node.entry.id, row.depth]));
		return rows.map(row => {
			const entry = row.node.entry;
			const message = messageOf(entry);
			let kind: TspPickerItem["node"] = "marker";
			let role: string | undefined;
			if (isUserRequestEntry(entry)) kind = "user";
			else if (message?.role === "assistant") kind = "assistant";
			else if (message?.role === "toolResult") [kind, role] = ["tool", `omp.tool.${message.toolName}`];
			else if (message?.role === "bashExecution") [kind, role] = ["tool", "omp.tool.bash"];
			else if (message?.role === "pythonExecution") [kind, role] = ["tool", "omp.tool.eval"];
			const label = labels().get(entry.id);
			return {
				id: entry.id,
				label: partsOf(entry).map(partSpan),
				depth: depthOf.get(entry.id) ?? row.depth,
				node: kind,
				...(role ? { role } : {}),
				...(forks.has(entry.id) ? { open: true } : {}),
				...(label ? { badges: [{ text: rowText(label), tone: "warning" as const }] } : {}),
				...(activePath.has(entry.id) ? { dot: "accent" as const } : {}),
			};
		});
	};
	const items = computed<TspPickerItem[]>(() =>
		filter() === "branches"
			? branches.map(row => {
					const facts = row.branch!;
					const label = labels().get(row.node.entry.id);
					return {
						id: row.node.entry.id,
						label: [
							{ t: rowText(facts.label), ...(facts.kind === "leaf" ? { s: "strong" } : { s: "muted" }) },
							...(facts.detail ? [{ t: rowText(` · ${facts.detail}`), s: "dim" }] : []),
						],
						depth: row.depth,
						node: facts.kind === "leaf" ? "user" : "marker",
						...(facts.shape.parent ? { open: true } : {}),
						...(label ? { badges: [{ text: rowText(label), tone: "warning" as const }] } : {}),
						...(activePath.has(row.node.entry.id) ? { dot: "accent" as const } : {}),
					};
				})
			: entryItems(),
	);
	const empty = (): TspText => {
		if (rows.length === 0) return [{ t: "No entries found", s: "muted" }];
		const query = search().text;
		if (query.length > 0)
			return [
				{ t: `No entries match search "${query}". Press `, s: "muted" },
				{ t: "backspace", s: "key" },
				{ t: " to clear the search", s: "muted" },
			];
		return [
			{ t: `${rows.length} entries hidden by the current filter ${FILTER_LABELS[filter()]}. Press `, s: "muted" },
			{ t: "alt+a", s: "key" },
			{ t: " to show all, ", s: "muted" },
			{ t: "alt+d", s: "key" },
			{ t: " for default", s: "muted" },
		];
	};
	const actions = (): TspPickerAction[] => {
		if (labelEditor()) {
			return [pickerAction("label-save", "Save label", confirmKbd(), { primary: true }), closeAction("Cancel")];
		}
		const available = [
			pickerAction("switch", "Switch", confirmKbd(), { primary: true }),
			pickerAction("summarize", "Summarize & switch", ["shift", "enter"]),
			pickerAction("label", "Label", ["shift", "l"]),
			pickerAction("filter", "Filter", ["ctrl", "o"]),
		];
		if (canToggleDetails()) {
			const key = treeDetailsKey();
			available.push(pickerAction("details", expanded() ? "Close details" : "Tool details", key && kbdOf(key)));
			if (nativeRendering() && expanded() && maxDetailScroll() > 0) {
				const up = treeScrollUpKey();
				const down = treeScrollDownKey();
				available.push(
					pickerAction("details-up", "Scroll details up", up && kbdOf(up)),
					pickerAction("details-down", "Scroll details down", down && kbdOf(down)),
				);
			}
		}
		available.push(closeAction());
		return available;
	};
	const onAction = (act: string, value?: string): void => {
		if (labelEditor()) {
			if (act === "label-save") saveLabel();
			else if (act === "close") labelEditor.set(null);
			return;
		}
		switch (act) {
			case "tab": {
				const mode = TREE_FILTER_MODES.find(m => m === value);
				if (mode && mode !== filter()) setFilter(mode);
				return;
			}
			case "switch":
				return confirm(false);
			case "summarize":
				return confirm(true);
			case "label":
				if (!search().text) editLabel();
				return;
			case "filter":
				return cycleFilter(1);
			case "details":
				toggleDetails();
				return;
			case "details-up":
				return scrollDetails(-1);
			case "details-down":
				return scrollDetails(1);
			case "close":
				return escape();
			case "clear":
				return setSearch({ text: "", cursor: 0 });
		}
	};
	const detailItems = computed<TspPickerItem[] | undefined>(() => {
		// Continuation rows exist only for hosts that render TSP items; the terminal
		// paint reads the same details from `term.entries`. Adding disabled rows to
		// the terminal order would leave pointer selection stuck on `detail:N`.
		if (!nativeRendering()) return undefined;
		const details = expanded();
		if (!details || details.id !== selected() || labelEditor()) return undefined;
		return detailPage().map((line, index) => ({
			id: `${detailPrefix}${index}`,
			label: [{ t: line, s: "muted" }],
			node: "marker",
			disabled: true,
		}));
	});
	const detailHelp = (key: string | undefined, actionsKey: string | undefined, open: boolean): string => {
		const hint = key
			? `${formatKeyHint(key)}: ${open ? "close" : "tool details"}`
			: actionsKey
				? `${formatKeyHint(actionsKey)}: tool details menu`
				: `${formatKeyHint(actionKeyId("tui.select.down", "down"))}, ${formatKeyHint(actionKeyId("tui.select.confirm", "enter"))}: tool details menu`;
		if (!open || maxDetailScroll() === 0) return hint;
		const scroll = [treeScrollUpKey(), treeScrollDownKey()].filter((key): key is string => key !== undefined);
		return scroll.length ? `${formatKeyHints(scroll)}: scroll · ${hint}` : hint;
	};
	const term = (): TreeLookTerm => {
		if (detailsMenu()) {
			return {
				look: "omp.tree",
				menu: true,
				entries: [
					{
						id: TREE_DETAILS_ACTION,
						depth: 0,
						branch: false,
						last: true,
						guides: [],
						active: false,
						parts: [{ t: "Tool details" }],
					},
				],
				field: { text: "", cursor: 0 },
				maxRows: maxVisible(),
				filterLabel: "",
				total: 1,
			};
		}
		const shown = visible();
		const editor = labelEditor();
		const details = expanded();
		const selectedId = selected();
		const key = treeDetailsKey();
		const actionsKey = key ? undefined : treeActionsKey();
		const hasDetails = !editor && canToggleDetails();
		const at = shown.findIndex(row => row.node.entry.id === selectedId);
		const lookRows: TreeLookRow[] = shown.map(row => {
			const id = row.node.entry.id;
			const facts = row.branch;
			const parts: readonly EntryPart[] = facts
				? [
						facts.kind === "leaf" ? { t: rowText(facts.label), strong: true } : { t: rowText(facts.label) },
						...(facts.detail ? [{ t: rowText(` · ${facts.detail}`), s: "dim" }] : []),
					]
				: partsOf(row.node.entry);
			return {
				id,
				depth: row.depth,
				branch: row.siblings > 1,
				last: row.lastSibling,
				guides: row.guides,
				active: activePath.has(id),
				label: labels().get(id),
				...(facts ? { graph: { cells: facts.shape.cells, split: facts.kind === "split" } } : {}),
				parts,
			};
		});
		if (!editor && at >= 0 && details?.id === selectedId) {
			const extra = detailPage().map((line, index): TreeLookRow => ({
				id: `${detailPrefix}${index}`,
				depth: 0,
				branch: false,
				last: true,
				guides: [],
				active: false,
				detail: true,
				parts: [{ t: line, s: "muted" }],
			}));
			lookRows.splice(at + 1, 0, ...extra);
		}
		return {
			look: "omp.tree",
			entries: lookRows,
			field: search(),
			maxRows: maxVisible(),
			label: editor ? editor.line : undefined,
			filterLabel: filter() === "default" ? "" : ` ${FILTER_LABELS[filter()]}`,
			total: rows.length,
			...(hasDetails && { detailHelp: detailHelp(key, actionsKey, details?.id === selectedId) }),
			actions: hasDetails && !key && !actionsKey,
			actionsFocused: detailsTriggerFocused(),
		};
	};

	return (
		<col>
			<picker
				key={PICKER_KEY}
				title="Session tree"
				subtitle={props.sessionName}
				icon="git-branch"
				noun="entries"
				size="lg"
				layout="tree"
				preview={() => (detailItems()?.length ? "none" : "side")}
				query={() => search().text}
				cursor={() => search().cursor}
				placeholder="Search entries…"
				tabs={FILTER_TABS}
				tab={filter}
				items={items}
				itemsAdd={detailItems}
				order={() => {
					const ids = visible().map(row => row.node.entry.id);
					const details = detailItems();
					const target = expanded();
					if (!details?.length || !target) return ids;
					const at = ids.indexOf(target.id) + 1;
					return [...ids.slice(0, at), ...details.map(item => item.id), ...ids.slice(at)];
				}}
				selected={() => (detailsMenu() ? TREE_DETAILS_ACTION : selected())}
				current={leafId === null ? [] : [leafId]}
				total={rows.length}
				empty={empty}
				focus={() => (labelEditor() ? "preview" : "list")}
				actions={actions}
				term={term}
				onKey={onKey}
				onSelect={id => {
					if (!nativeRendering() && id === TREE_ACTIONS_TRIGGER) {
						if (canToggleDetails()) openDetailsMenu();
						return;
					}
					detailsTriggerFocused.set(false);
					if (detailsMenu()) {
						if (id === TREE_DETAILS_ACTION) {
							detailsMenu.set(false);
							toggleDetails();
						}
						return;
					}
					if (!labelEditor() && visible().some(row => row.node.entry.id === id)) anchor.set(id);
				}}
				onActivate={id => {
					if (!nativeRendering() && id === TREE_ACTIONS_TRIGGER) {
						if (canToggleDetails()) openDetailsMenu();
						return;
					}
					detailsTriggerFocused.set(false);
					if (detailsMenu()) {
						detailsMenu.set(false);
						toggleDetails();
						return;
					}
					if (labelEditor() || !visible().some(row => row.node.entry.id === id)) return;
					anchor.set(id);
					confirm(false);
				}}
				onAction={(act, event) => onAction(act, event.value)}
			>
				{graphPane}
				{preview}
			</picker>
		</col>
	);

	/**
	 * In Tern, above the preview on every tab: the conversation's lane graph (as `/resume`'s fork graph draws it),
	 * the row of the selected entry's branch highlighted; a click selects a row, a double click switches to it.
	 */
	function graphPane(): JSXNode {
		if (branches.length === 0 || !conversationGraphShown()) return null;
		return (
			<ConversationGraph
				rows={() => branches.map(row => row.branch!)}
				currentLeaf={leafId ?? undefined}
				selected={() => rowOf(selected())}
				onPick={(id, activate) => {
					if (labelEditor()) return;
					anchor.set(id);
					// The row's own entry, even where the tab's filter hides it.
					if (activate) props.onSelect(id, { summarize: false });
				}}
			/>
		);
	}

	/** The selected entry (its kind, label and content), or the label editor while open (a reactive child). */
	function preview(): JSXNode {
		const editor = labelEditor();
		if (editor)
			return [
				<text text="Label" role="omp.picker.title" />,
				<text spans={[{ t: "Empty to remove", s: "muted" }]} />,
				<input text={editor.line.text} cursor={editor.line.cursor} prompt="> " sendable={false} />,
			];
		const id = selected();
		const row = rows.find(r => r.node.entry.id === id);
		if (!row) return null;
		const entry = row.node.entry;
		const label = labels().get(entry.id);
		const parts = partsOf(entry)
			.map(part => rowText(part.t))
			.join("");
		const out: JSXNode[] = [];
		const action = entry.type === "custom_message" ? compactionEntryLabel(entry, currentTheme().symbols) : undefined;
		const isHandoff = "customType" in entry && entry.customType === "handoff";
		if (entry.type === "message" || (entry.type === "custom_message" && (!action || isHandoff))) {
			// Preview the unchanged clipboard content; marker-only entries below use their structured display label.
			const target: Target = {
				turnId: entry.id,
				isUserTurn: isUserRequestEntry(entry),
				entries: [entry as TranscriptEntryLike],
			};
			const copy = targetCopy(target, collectBlocks(target));
			out.push(
				<text
					text={rowText(action ?? `${copy.label[0]!.toUpperCase()}${copy.label.slice(1)}`)}
					role="omp.picker.title"
				/>,
			);
			if (label) out.push(<text spans={[{ t: rowText(label), s: "warning" }]} />);
			out.push(turnPreview(target, copy.content || parts));
		} else {
			out.push(<text text={parts} role="omp.picker.title" />);
			if (label) out.push(<text spans={[{ t: rowText(label), s: "warning" }]} />);
		}
		return out;
	}
}
