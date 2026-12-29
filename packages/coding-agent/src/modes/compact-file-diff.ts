import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { isCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { signal, UiNode } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { replaceTabs, sliceColumns, truncate, truncateStart, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { ResolvedTheme } from "@oh-my-pi/pi-tui/theme/theme";
import { isRecord, sanitizeText } from "@oh-my-pi/pi-utils";
import { normalizeToLF, stripBom } from "../edit/normalize";
import { InternalUrlRouter } from "../internal-urls";
import type { AgentSessionEvent } from "../session/agent-session-events";
import { isUserAuthoredMessage } from "../session/messages";
import {
	asyncJobId,
	asyncJobState,
	isSettledJobFrame,
	type JobResultData,
	jobResults,
	type ToolResultFrame,
} from "../session/transcript/tool-execution";
import { transcriptEntryMessage } from "../session/transcript/transcript-entry";
import { diffStats, type Operation } from "../tools/details/edit";
import { unwrapHashlineHeaderPath } from "../tools/hashline-header-path";
import { resolveToCwd } from "../tools/path-utils";
import { truncateHead } from "../tools/streaming-output";
import {
	bashFileChangeDispatches as fileChangeDispatches,
	type ToolCommandDispatch,
	toolCommandDispatches,
} from "../tools/tool-commands";
import type { EditBodyPart, EditCard, EditTerm } from "../ui/tools/edit";
import { countLines } from "../ui/tools/file-common";
import { type WriteDetails, writePresenter } from "../ui/tools/write";
import "../ui/styles/tools/block";
import "../ui/styles/tools/edit";
import "../ui/styles/tools/write";
import { shortenPath, TRUNCATE_LENGTHS } from "../utils/render-utils";
import type { InteractiveModeContext } from "./types";

/** A file change reported by a successful tool call in the current turn. */
interface TurnToolDiff {
	/** Result path, which is the destination for a rename. */
	readonly path: string;
	readonly diff: string;
	readonly diffOmitted?: boolean;
	readonly firstChangedLine?: number;
	readonly op?: Operation;
	readonly sourcePath?: string;
	readonly move?: string;
	readonly write?: { readonly content: string; readonly note?: string; readonly details: WriteDetails };
}

interface TurnCall {
	readonly name: string;
	args?: unknown;
	diffs?: readonly TurnToolDiff[];
	omitted?: number;
	/** A later batch flush can supersede an already persisted file result. */
	formatted?: boolean;
}

const NO_DIFFS: readonly TurnToolDiff[] = [];

interface TurnOwner {
	manager: CompactDiffContext["viewSession"]["sessionManager"];
	sessionId: string;
	navigationRevision: number | null;
	leafId: string | null;
	prompt: AgentMessage | undefined;
}

type ToolEvent = Extract<AgentSessionEvent, { type: "tool_execution_start" | "tool_execution_end" }>;

type CardView = "header" | "preview" | "expanded";

/** Display facts the dock reads; the transcript keeps the full tool state. */
export interface CompactDiffContext {
	readonly displayMode: string;
	readonly focusedAgentId?: string;
	readonly viewSession: {
		readonly sessionManager: Pick<
			InteractiveModeContext["viewSession"]["sessionManager"],
			"getCwd" | "getSessionId" | "getLeafId" | "getBranch" | "getEntries" | "getArtifactsDir"
		>;
		readonly agent: {
			readonly state: {
				readonly messages: readonly AgentMessage[];
				readonly streamMessage?: AgentMessage | null;
			};
		};
		readonly activeToolExecutionUpdates: InteractiveModeContext["viewSession"]["activeToolExecutionUpdates"];
	};
	readonly shell: Pick<InteractiveModeContext["shell"], "size" | "focused">;
	readonly composer: Pick<InteractiveModeContext["composer"], "field" | "completing">;
	/** Effective `tui.hyperlinks` (the setting, else the terminal capability). */
	readonly hyperlinks: () => boolean;
}

export function compactDisplayPath(cwd: string, file: string, full = false): string {
	const relative = path.isAbsolute(file) ? path.relative(cwd, file) : file;
	const shown = replaceTabs(
		sanitizeText(relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? shortenPath(file) : relative),
	)
		.replace(/[\r\n]+/g, " ")
		.replaceAll(path.sep, "/");
	// Keep a parent for context. Expanded cards and F4 retain the full target.
	if (full || visibleWidth(shown) <= TRUNCATE_LENGTHS.SHORT) return shown;
	const tail = /[\\/][^\\/]+[\\/][^\\/]+[\\/]?$/.exec(shown);
	return tail && tail.index > 0 ? "…" + tail[0] : shown;
}

function operationTitle(op: Operation | undefined): string {
	return op === "create" ? "Create" : op === "delete" ? "Delete" : "Edit";
}

function isToolDiffResultError(result: unknown): boolean {
	return isRecord(result) && result.isError === true;
}

/** A typed/`/skill:` prompt, or an assignment starting a focused worker's turn. */
function isTurnPrompt(message: AgentMessage, worker: boolean): boolean {
	if (!isUserAuthoredMessage(message)) return false;
	return message.role !== "user" || (message.synthetic !== true && (worker || message.attribution !== "agent"));
}

function turnStart(messages: readonly AgentMessage[], worker: boolean, first = 0): number {
	for (let index = messages.length - 1; index >= first; index--) {
		if (isTurnPrompt(messages[index]!, worker)) return index;
	}
	return -1;
}

function isFileTool(name: string): boolean {
	return name === "edit" || name === "apply_patch" || name === "write" || name === "delete";
}

function isSnapshotTool(name: string): boolean {
	return name === "bash" || name === "eval";
}

/**
 * Editor chrome: its rows can never be retired into terminal history. The turn's
 * diffs are live content: the latest edit batch uses the upstream edit cards
 * (`Edit: <path> [+N/-M]`, numbered gutter rows, inline delete/move cards).
 * `Ctrl+O` expands the displayed batch, Esc folds it back.
 */
export class CompactFileDiff {
	readonly #changes = signal<readonly TurnToolDiff[]>(NO_DIFFS);
	get #batch(): readonly TurnToolDiff[] {
		return this.#changes();
	}
	#setBatch(batch: readonly TurnToolDiff[], omitted = 0): void {
		this.#omitted = omitted;
		this.#stats = undefined;
		this.#changes.set(batch);
	}
	#omitted = 0;
	#calls = new Map<string, TurnCall>();
	#owner?: TurnOwner;
	#toolOrigins = new WeakMap<ToolEvent, TurnOwner>();
	#launches = new Map<string, TurnOwner>();
	// Once the tool returns, the job ID keeps its ownership independent of later tool-call IDs.
	#jobs = new Map<string, TurnOwner>();
	readonly expanded = signal(false);
	#stats?: { types: string; lines: string };

	#offset = 0;
	#maxOffset = 0;
	#page = 0;
	#cards = new WeakMap<
		TurnToolDiff,
		{
			width: number;
			view: CardView;
			cwd: string;
			theme: ResolvedTheme;
			hyperlinks: boolean;
			rows: readonly string[];
		}
	>();

	constructor(
		private readonly ctx: CompactDiffContext,
		private readonly availableRows: (expanded: boolean) => number,
		/** Local journal revision; a worker mirror exposes its selected path instead. */
		private readonly localNavigationRevision: () => number | null,
		private readonly onChange: () => void = () => {},
		private readonly expandKey?: () => string,
	) {}

	/** Capture ownership before serialized UI work can lag behind the session. */
	noteResultArrival(event: AgentSessionEvent): void {
		if (
			(event.type !== "tool_execution_start" && event.type !== "tool_execution_end") ||
			this.#toolOrigins.has(event)
		)
			return;
		const launch = this.#launches.get(event.toolCallId);
		const origin = launch ?? this.#currentTurn();
		this.#toolOrigins.set(event, origin);
		if (event.type === "tool_execution_start") {
			this.#launches.set(event.toolCallId, origin);
		} else if (launch) {
			this.#launches.delete(event.toolCallId);
			const details = event.result.details;
			const jobId =
				isSnapshotTool(event.toolName) && asyncJobState(details) === "running" ? asyncJobId(details) : undefined;
			if (jobId !== undefined) this.#jobs.set(jobId, launch);
		}
	}

	/** Assign results to the original call, not to the batch that happens to be visible. */
	observe(event: AgentSessionEvent): void {
		if (event.type === "message_start" && isTurnPrompt(event.message, this.ctx.focusedAgentId !== undefined)) {
			this.#enterTurn(this.#turnOwner(event.message));
			return;
		}
		if ((event.type === "message_update" || event.type === "message_end") && event.message.role === "assistant") {
			const streaming = event.type === "message_update";
			// Hosted calls can have no local execution events. Use their authoritative
			// streamed IDs before a later result arrives; other calls use the final message.
			const declaresCall = event.message.content.some(
				block =>
					block.type === "toolCall" && (!streaming || (isCursorExecResolved(block) && !this.#calls.has(block.id))),
			);
			if (!declaresCall) return;
			this.#enterTurn(this.#currentTurn());
			if (this.#registerAssistantCalls(event.message, streaming)) this.#selectBatch();
			return;
		}
		if (event.type === "tool_execution_update") {
			if (!isSnapshotTool(event.toolName) || !isSettledJobFrame(event.partialResult.details)) return;
			const jobId = asyncJobId(event.partialResult.details);
			if (jobId === undefined) return;
			const launch = this.#jobs.get(jobId) ?? this.#launches.get(event.toolCallId);
			if (!this.#jobs.delete(jobId)) this.#launches.delete(event.toolCallId);
			const current = this.#currentTurn();
			if (
				launch
					? !this.#sameTurn(launch, current)
					: !this.#hasBackgroundResult(event.toolCallId, event.toolName, jobId)
			)
				return;
			this.#enterTurn(current);
			if (this.#recordResult(event.toolCallId, event.toolName, event.partialResult)) this.#selectBatch();
			return;
		}
		if (event.type !== "tool_execution_start" && event.type !== "tool_execution_end") return;
		const origin = this.#toolOrigins.get(event);
		if (!origin) return;
		const current = this.#currentTurn();
		if (!this.#sameTurn(origin, current)) return;
		this.#enterTurn(current);
		if (event.type === "tool_execution_start") {
			this.#registerCall(event.toolCallId, event.toolName, event.args);
			return;
		}
		this.#toolOrigins.delete(event);
		// Only the final job frame can classify a background run as an edit.
		if (isSnapshotTool(event.toolName) && asyncJobState(event.result.details) === "running") {
			this.#registerCall(event.toolCallId, event.toolName);
			return;
		}
		if (this.#recordResult(event.toolCallId, event.toolName, event.result, event.isError)) this.#selectBatch();
	}

	/**
	 * Rebuild the current turn's calls before choosing a batch. Live results
	 * not yet in the transcript still belong at their original calls.
	 */
	restore(messages: readonly AgentMessage[], first = 0): void {
		let start = turnStart(messages, this.ctx.focusedAgentId !== undefined, first);
		if (start < 0 && first === 0) {
			// A collapsed transcript may start after the request that opened the
			// turn. Recover only that turn from the selected branch, not model context.
			const tail: AgentMessage[] = [];
			const prompt = this.#branchPrompt(tail);
			if (prompt) {
				tail.push(prompt);
				messages = tail.reverse();
				start = 0;
			}
		}
		const sameTurn = this.#matchTurn(this.#turnOwner(messages[start]));
		const previous = this.#calls;
		this.#calls = new Map();
		if (start >= 0) {
			const { viewSession } = this.ctx;
			let updates: readonly Extract<AgentSessionEvent, { type: "tool_execution_update" }>[] | undefined;
			let recorded: Map<string, JobResultData> | undefined;
			for (let index = start + 1; index < messages.length; index++) {
				const message = messages[index]!;
				if (message.role === "assistant") {
					this.#registerAssistantCalls(message);
					continue;
				}
				if (message.role !== "toolResult") continue;
				const { toolCallId, toolName } = message;
				this.#registerCall(toolCallId, toolName);
				let result: ToolResultFrame = message;
				if (isSnapshotTool(toolName) && asyncJobState(message.details) === "running") {
					// Only a matching settled frame supersedes the persisted running snapshot.
					const jobId = asyncJobId(message.details);
					if (jobId === undefined) continue;
					updates ??= viewSession.activeToolExecutionUpdates();
					const live = updates.find(
						update =>
							update.toolCallId === toolCallId &&
							update.toolName === toolName &&
							asyncJobId(update.partialResult.details) === jobId &&
							isSettledJobFrame(update.partialResult.details),
					)?.partialResult;
					if (live) {
						result = live;
					} else {
						recorded ??= jobResults(viewSession.sessionManager.getEntries());
						const saved = recorded.get(toolCallId);
						if (
							saved?.toolName !== toolName ||
							asyncJobId(saved.result.details) !== jobId ||
							!isSettledJobFrame(saved.result.details)
						)
							continue;
						result = saved.result;
					}
				}
				this.#recordResult(toolCallId, toolName, result, result.isError);
			}
			const stream = viewSession.agent.state.streamMessage;
			if (stream?.role === "assistant") this.#registerAssistantCalls(stream, true);
			if (sameTurn) {
				for (const [id, live] of previous) {
					const call = this.#calls.get(id);
					if (!call || live.formatted) this.#calls.set(id, live);
					else if (call.diffs === undefined) {
						call.diffs = live.diffs;
						call.omitted = live.omitted;
					}
				}
			}
		}
		this.#setBatch(NO_DIFFS);
		this.#resetPreview();
		this.#selectBatch(false);
		this.onChange();
	}

	#registerCall(id: string, name: string, args?: unknown): TurnCall {
		let call = this.#calls.get(id);
		if (!call) {
			call = { name };
			this.#calls.set(id, call);
		}
		if (args !== undefined && name === "write") call.args = args;
		return call;
	}

	#registerAssistantCalls(message: AssistantMessage, resolvedOnly = false): boolean {
		let hasDiffs = false;
		for (const block of message.content) {
			if (block.type !== "toolCall" || (resolvedOnly && !isCursorExecResolved(block))) continue;
			// A provider can finish local calls before declaring the whole tool sequence.
			const call = this.#registerCall(block.id, block.name, block.arguments);
			hasDiffs ||= !!call.diffs?.length;
			this.#calls.delete(block.id);
			this.#calls.set(block.id, call);
		}
		return hasDiffs;
	}

	#recordResult(id: string, name: string, result: unknown, isError?: boolean): boolean {
		const call = this.#registerCall(id, name);
		if (call.diffs !== undefined || (!isFileTool(name) && !isSnapshotTool(name))) return false;
		call.diffs = this.#collectResult(call, result, isError);
		const snapshot = isSnapshotTool(name);
		if (
			snapshot &&
			isRecord(result) &&
			isRecord(result.details) &&
			typeof result.details.changesOmitted === "number"
		) {
			call.omitted = result.details.changesOmitted;
		}
		let changed = call.diffs.length > 0 || snapshot;
		// The flushing tool carries final previews, including when formatting
		// restored a file to its original contents.
		if (
			isFileTool(name) &&
			isRecord(result) &&
			isRecord(result.details) &&
			Array.isArray(result.details.formattedWrites)
		) {
			for (const update of result.details.formattedWrites) {
				if (!isRecord(update) || typeof update.toolCallId !== "string") continue;
				const earlier = this.#calls.get(update.toolCallId);
				if (!earlier?.diffs) continue;
				const changes: TurnToolDiff[] = [];
				if (earlier.name === "write" && "filePreview" in update) {
					const previous = earlier.diffs[0];
					if (previous && (!previous.write || previous.path !== update.resolvedPath)) continue;
					this.#collectDetails(changes, "write", { ...previous?.write?.details, ...update });
				} else if ((earlier.name === "edit" || earlier.name === "apply_patch") && typeof update.diff === "string") {
					for (const previous of earlier.diffs) {
						if (previous.path === update.resolvedPath && !previous.move) {
							this.#append(changes, {
								...previous,
								diff: update.diff,
								diffOmitted: update.diffOmitted,
								firstChangedLine: update.firstChangedLine,
							});
						} else {
							changes.push(previous);
						}
					}
				} else {
					continue;
				}
				earlier.diffs = changes;
				earlier.formatted = true;
				changed = true;
			}
		}
		return changed;
	}

	#selectBatch(notify = true): void {
		let boundary: TurnCall | undefined;
		let batchBoundary: TurnCall | undefined;
		let last: TurnCall | undefined;
		for (const call of this.#calls.values()) {
			if (call.diffs?.length) {
				batchBoundary = boundary;
				last = call;
			} else if (!isFileTool(call.name) && (!isSnapshotTool(call.name) || call.diffs !== undefined)) {
				boundary = call;
			}
		}
		if (!last) {
			if (this.#batch.length) {
				this.#setBatch(NO_DIFFS);
				this.#resetPreview();
				if (notify) this.onChange();
			}
			return;
		}
		const batch: TurnToolDiff[] = [];
		let omitted = 0;
		let inBatch = batchBoundary === undefined;
		for (const call of this.#calls.values()) {
			if (inBatch) {
				if (call.diffs?.length) batch.push(...call.diffs);
				omitted += call.omitted ?? 0;
			}
			if (call === last) break;
			if (call === batchBoundary) inBatch = true;
		}
		const previous = this.#batch;
		if (
			this.#omitted === omitted &&
			previous.length === batch.length &&
			previous.every((diff, index) => diff === batch[index])
		) {
			return;
		}
		if (previous.length > 0 && !batch.includes(previous[0]!)) this.#offset = 0;
		this.#setBatch(batch, omitted);
		if (notify) this.onChange();
	}

	/** A focus switch can attach after launch; only the selected turn's own result can bind such a frame. */
	#hasBackgroundResult(toolCallId: string, toolName: string, jobId: string): boolean {
		const messages = this.ctx.viewSession.agent.state.messages;
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index]!;
			if (isTurnPrompt(message, this.ctx.focusedAgentId !== undefined)) return false;
			if (
				message.role === "toolResult" &&
				message.toolName === toolName &&
				message.toolCallId === toolCallId &&
				asyncJobState(message.details) === "running" &&
				asyncJobId(message.details) === jobId
			)
				return true;
		}
		return false;
	}

	#branchPrompt(reverseTail?: AgentMessage[]): AgentMessage | undefined {
		const branch = this.ctx.viewSession.sessionManager.getBranch();
		for (let index = branch.length - 1; index >= 0; index--) {
			const entry = branch[index]!;
			if (entry.type === "reset_boundary") break;
			if (entry.type !== "message" && entry.type !== "custom_message") continue;
			const message = transcriptEntryMessage(entry);
			if (!message) continue;
			if (isTurnPrompt(message, this.ctx.focusedAgentId !== undefined)) return message;
			if (message.role === "assistant" || message.role === "toolResult") reverseTail?.push(message);
		}
	}

	#currentTurn(): TurnOwner {
		const messages = this.ctx.viewSession.agent.state.messages;
		return this.#turnOwner(
			messages[turnStart(messages, this.ctx.focusedAgentId !== undefined)] ?? this.#branchPrompt(),
		);
	}

	#turnOwner(prompt: AgentMessage | undefined): TurnOwner {
		const manager = this.ctx.viewSession.sessionManager;
		return {
			manager,
			sessionId: manager.getSessionId(),
			navigationRevision: this.localNavigationRevision(),
			leafId: manager.getLeafId(),
			prompt,
		};
	}

	#sameTurn(owner: TurnOwner, { manager, sessionId, navigationRevision, leafId, prompt }: TurnOwner): boolean {
		return (
			owner.manager === manager &&
			owner.sessionId === sessionId &&
			(owner.prompt === prompt ||
				(owner.prompt?.role === "custom" && prompt?.role === "custom" && Bun.deepEquals(owner.prompt, prompt))) &&
			owner.navigationRevision === navigationRevision &&
			(navigationRevision !== null ||
				owner.leafId === leafId ||
				owner.leafId === null ||
				(leafId !== null && manager.getBranch(leafId).some(entry => entry.id === owner.leafId)))
		);
	}

	#enterTurn(current: TurnOwner): void {
		if (this.#matchTurn(current)) return;
		this.#resetPreview();
		this.onChange();
	}

	#matchTurn(current: TurnOwner): boolean {
		if (this.#owner && this.#sameTurn(this.#owner, current)) {
			this.#owner.leafId = current.leafId;
			return true;
		}
		this.#owner = current;
		this.#setBatch(NO_DIFFS);
		this.#calls.clear();
		return false;
	}

	#collectResult(call: TurnCall, result: unknown, isError: boolean | undefined): readonly TurnToolDiff[] {
		const toolName = call.name;
		if (isSnapshotTool(toolName)) {
			// The tool can fail after it or a child has already changed a file.
			const changes: TurnToolDiff[] = [];
			if (toolName === "bash") this.#collectDispatches(changes, toolCommandDispatches(toolName, result));
			this.#collectDispatches(changes, fileChangeDispatches(result), changes.length);
			return changes;
		}
		if (!isRecord(result)) return NO_DIFFS;
		const details = result.details;
		if (isError || isToolDiffResultError(result)) {
			// A partially successful edit marks the call errored, but still reports the applied diff.
			if (
				(toolName !== "edit" && toolName !== "apply_patch") ||
				!isRecord(details) ||
				typeof details.rejected !== "string"
			) {
				return NO_DIFFS;
			}
		}
		const changes: TurnToolDiff[] = [];
		this.#collectDetails(changes, toolName, details);
		if (changes.length === 0 && toolName === "write") this.#collectRecordedWrite(changes, call.args, details);
		return changes;
	}

	#collectRecordedWrite(changes: TurnToolDiff[], args: unknown, details: unknown): void {
		if (
			!isRecord(details) ||
			details.filePreview !== undefined ||
			details.touchesNoFiles === true ||
			details.cancelled === true ||
			isToolDiffResultError(details) ||
			!isRecord(args) ||
			typeof args.path !== "string" ||
			typeof args.content !== "string" ||
			typeof details.resolvedPath !== "string"
		)
			return;
		const target = details.resolvedPath;
		const manager = this.ctx.viewSession.sessionManager;
		const cwd = manager.getCwd();
		// Replay only confirmed local files, never the container of an archive member or database row.
		try {
			const router = InternalUrlRouter.instance();
			const submitted = router.peelWriteSelector(unwrapHashlineHeaderPath(args.path), "write");
			const paths = path.win32.isAbsolute(target) && !path.posix.isAbsolute(target) ? path.win32 : path;
			const resolved = /^local:\/\//i.test(submitted)
				? router.locateSync(submitted, {
						localProtocolOptions: {
							getSessionId: () => manager.getSessionId(),
							getArtifactsDir: () => manager.getArtifactsDir(),
						},
					})
				: router.canHandle(submitted)
					? undefined
					: paths === path.win32 && process.platform !== "win32"
						? paths.resolve(cwd, submitted)
						: resolveToCwd(submitted, cwd);
			if (resolved === undefined || paths.normalize(resolved) !== paths.normalize(target)) return;
		} catch {
			return;
		}
		const { content, truncated } = truncateHead(args.content);
		const note = truncated ? "提交原文（已截断，未记录最终文件内容）" : "提交原文（未记录最终文件内容）";
		this.#appendWrite(changes, target, content, details, note);
	}

	#collectDispatches(changes: TurnToolDiff[], dispatches: readonly ToolCommandDispatch[], nestedCount?: number): void {
		for (const dispatch of dispatches) {
			if (dispatch.mode !== "execute" || dispatch.exitCode !== 0 || !isFileTool(dispatch.tool)) continue;
			const nativeWriteContent =
				nestedCount !== undefined && dispatch.tool === "write" ? dispatch.args?.content : undefined;
			this.#collectDetails(changes, dispatch.tool, dispatch.inner, nestedCount, nativeWriteContent);
		}
	}

	#collectDetails(
		changes: TurnToolDiff[],
		toolName: string,
		details: unknown,
		nestedCount?: number,
		nativeWriteContent?: unknown,
	): void {
		if (!isRecord(details) || details.cancelled === true || details.touchesNoFiles === true) return;
		if (isToolDiffResultError(details)) return;
		if (toolName === "write") {
			const file = details.resolvedPath;
			const preview = details.filePreview;
			if (preview !== undefined) {
				if (typeof file === "string" && isRecord(preview) && typeof preview.content === "string") {
					this.#appendWrite(
						changes,
						file,
						preview.content,
						details,
						preview.truncated === true ? "写入预览已截断" : undefined,
						nestedCount,
					);
				}
				return;
			}
			if (typeof details.diff !== "string" && typeof file === "string" && typeof nativeWriteContent === "string") {
				this.#appendWrite(changes, file, nativeWriteContent, details, undefined, nestedCount);
			} else {
				this.#append(changes, details, nestedCount, file);
			}
			return;
		}
		if (Array.isArray(details.perFileResults)) {
			for (const file of details.perFileResults) this.#append(changes, file, nestedCount);
			return;
		}
		this.#append(changes, details, nestedCount);
	}

	#appendWrite(
		changes: TurnToolDiff[],
		file: string,
		content: string,
		details: Record<string, unknown>,
		note?: string,
		nestedCount?: number,
	): void {
		const normalized = sanitizeText(normalizeToLF(stripBom(content).text));
		// In snapshot dispatches a Write card is only emitted for a newly created file.
		const op = nestedCount === undefined ? undefined : "create";
		for (let index = 0; index < (nestedCount ?? 0); index++) {
			const previous = changes[index]!;
			if (previous.write && previous.path === file && previous.write.content === normalized) {
				changes[index] = { ...previous, op };
				return;
			}
		}
		changes.push({
			path: file,
			diff: "",
			op,
			write: {
				content: normalized,
				details: { ...details, resolvedPath: file },
				note,
			},
		});
	}

	#append(changes: TurnToolDiff[], file: unknown, nestedCount = 0, resolvedPath?: unknown): void {
		if (!isRecord(file) || file.isError === true || file.cancelled === true) return;
		const filePath = typeof file.path === "string" ? file.path : resolvedPath;
		const { diff, diffOmitted, firstChangedLine, op, sourcePath, move } = file;
		if (typeof filePath !== "string" || !filePath || typeof diff !== "string") return;
		const rename = typeof move === "string" && move ? move : undefined;
		if (!diff && diffOmitted !== true && (file.rejected || (op !== "delete" && op !== "create" && !rename))) return;
		const change: TurnToolDiff = {
			path: filePath,
			diff,
			diffOmitted: diffOmitted === true || undefined,
			firstChangedLine: typeof firstChangedLine === "number" ? firstChangedLine : undefined,
			op: op === "create" || op === "delete" || op === "update" ? op : undefined,
			sourcePath: typeof sourcePath === "string" ? sourcePath : undefined,
			move: rename,
		};
		// Keep the nested card when the shell also reports that same change.
		// A shell edit omits `op` for updates, unlike some nested edit tools.
		for (let index = 0; index < nestedCount; index++) {
			const previous = changes[index]!;
			if (
				previous.path === change.path &&
				previous.diff === change.diff &&
				previous.diffOmitted === change.diffOmitted &&
				(previous.op ?? "update") === (change.op ?? "update") &&
				previous.sourcePath === change.sourcePath &&
				previous.move === change.move
			)
				return;
		}
		changes.push(change);
	}

	close(): void {
		if (!this.expanded()) return;
		this.expanded.set(false);
		this.#offset = 0;
		this.#maxOffset = 0;
		this.onChange();
	}

	clear(): void {
		this.#setBatch(NO_DIFFS);
		this.#calls.clear();
		this.#launches.clear();
		this.#jobs.clear();
		this.#owner = undefined;
		this.#resetPreview();
		this.onChange();
	}

	#resetPreview(): void {
		this.expanded.set(false);
		this.#offset = 0;
		this.#maxOffset = 0;
		this.#cards = new WeakMap();
	}

	toggle(): boolean {
		if (this.expanded()) {
			this.close();
			return true;
		}
		if (this.#batch.length === 0 || this.ctx.shell.size().columns < 2 || this.availableRows(true) < 1) return false;
		this.expanded.set(true);
		this.#offset = 0;
		this.onChange();
		return true;
	}

	handleKey(key: string): boolean {
		if (!this.expanded() || this.#batch.length === 0 || this.ctx.shell.focused() !== this.ctx.composer.field)
			return false;
		// A fitted-out terminal diff must leave navigation and dismissal to the visible UI.
		if (this.ctx.composer.completing() || this.#page === 0) return false;
		if (key === "escape") {
			this.close();
			return true;
		}
		let next: number;
		switch (key) {
			case "home":
				next = 0;
				break;
			case "end":
				next = this.#maxOffset;
				break;
			case "pageUp":
				next = this.#offset - this.#page;
				break;
			case "pageDown":
				next = this.#offset + this.#page;
				break;
			default:
				return false;
		}
		next = Math.max(0, Math.min(this.#maxOffset, next));
		if (next !== this.#offset) {
			this.#offset = next;
			this.onChange();
		}
		return true;
	}

	/** Reuse the upstream card and its inline header style. */
	#editCard(change: TurnToolDiff, cwd: string, view: CardView): EditCard {
		const origin = change.sourcePath ?? change.path;
		const inline = view === "header" || (!change.diffOmitted && (!change.diff || change.op === "delete"));
		const body: EditBodyPart[] = [];
		if (!inline) {
			if (change.diffOmitted) {
				body.push({ k: "note", text: change.diff ? "差异预览已截断" : "变更过大，已省略差异预览" });
			}
			if (change.diff) body.push({ k: "diff", diff: change.diff, path: origin });
		}
		return {
			kind: inline ? "inline" : "card",
			title: change.move && !change.diff && change.op !== "delete" ? "Move" : operationTitle(change.op),
			path: compactDisplayPath(cwd, origin, view === "expanded"),
			rename: change.move ? compactDisplayPath(cwd, change.move, view === "expanded") : undefined,
			link: {
				path: path.resolve(cwd, origin),
				rename: change.move ? path.resolve(cwd, change.move) : undefined,
				line: change.firstChangedLine,
			},
			icon: change.op === "delete" ? "delete" : change.move ? "move" : "edit",
			stats: change.diff && !change.diffOmitted ? diffStats(change.diff) : undefined,
			phase: "success",
			body,
		};
	}

	/** One file's card rows, hydrated from the upstream look; never reformatted. */
	#cardRows(change: TurnToolDiff, width: number, view: CardView): readonly string[] {
		const cwd = this.ctx.viewSession.sessionManager.getCwd();
		const theme = currentTheme();
		const hyperlinks = this.ctx.hyperlinks();
		const cached = this.#cards.get(change);
		if (
			cached?.width === width &&
			cached.view === view &&
			cached.cwd === cwd &&
			cached.theme === theme &&
			cached.hyperlinks === hyperlinks
		)
			return cached.rows;
		const node = change.write
			? this.#writeCard(change.path, change.write, view)
			: new UiNode("tool", {
					role: "omp.tool.edit",
					name: "edit",
					status: "done",
					term: {
						look: "edit",
						margin: false,
						// Compact owns the row budget: a fitted preview must not stop at the
						// transcript's folded-diff cap while the live area still has room.
						expanded: view !== "header",
						edit: { compact: true, cards: [this.#editCard(change, cwd, view)] } satisfies EditTerm,
					},
				});
		const rows = node ? renderBlock(node, width, { env: staticEnvironment(theme, { hyperlinks }) }).rows : [];
		this.#cards.set(change, { width, view, cwd, theme, hyperlinks, rows });
		return rows;
	}

	#writeCard(file: string, write: NonNullable<TurnToolDiff["write"]>, view: CardView): UiNode | undefined {
		// Compact owns the row budget; the transcript's six-line fold must not clip a fitted card.
		const expanded = view !== "header";
		const card = writePresenter.result?.(
			{ content: [], details: write.details },
			{ expanded, isPartial: false, argsComplete: true, executionStarted: true },
			{ path: file, content: write.content },
		);
		if (!card) return;
		return new UiNode("tool", {
			role: "omp.tool.write",
			name: "write",
			status: "done",
			meta: card.head?.meta?.length ? [`${countLines(write.content)} 行`] : undefined,
			term: {
				...card.term,
				compactPath: compactDisplayPath(this.ctx.viewSession.sessionManager.getCwd(), file, view === "expanded"),
				margin: false,
				expanded,
				previewNote: write.note,
			},
			children: view === "header" ? undefined : card.body,
		});
	}

	render(width: number): readonly string[] {
		if (this.ctx.displayMode !== "compact" || this.#batch.length === 0) return [];
		const availableRows = width < 1 ? 0 : this.availableRows(this.expanded());
		if (availableRows < 1) {
			this.#page = 0;
			return [];
		}
		// Keep the header and one detail or overflow row in short terminals.
		// A space survives the terminal renderer's trimming of empty leading dock rows.
		const gap = availableRows > 2 && (this.expanded() || availableRows > this.#batch.length) ? [" "] : [];
		const maxRows = availableRows - gap.length;
		const bodyWidth = Math.max(1, width);
		if (!this.expanded()) {
			if (availableRows === 1) return [this.#summary(width, this.expandKey?.() ?? "")];
			return [...gap, ...this.#previewRows(bodyWidth, maxRows)];
		}
		const rows: string[] = [];
		const navigation = availableRows > 1;
		const starts: number[] = [];
		const ends: number[] = [];
		for (const change of this.#batch) {
			if (rows.length > 0 && availableRows > 2) rows.push("");
			starts.push(rows.length);
			rows.push(...this.#cardRows(change, bodyWidth, "expanded"));
			ends.push(rows.length);
		}
		this.#page = Math.min(availableRows - Number(navigation), rows.length);
		this.#maxOffset = Math.max(0, rows.length - this.#page);
		this.#offset = Math.min(this.#offset, this.#maxOffset);
		const end = this.#offset + this.#page;
		const page = rows.slice(this.#offset, end);
		if (navigation && page.length) {
			const index = ends.findIndex(last => last > this.#offset);
			const change = this.#batch[index]!;
			const file = compactDisplayPath(
				this.ctx.viewSession.sessionManager.getCwd(),
				change.move ?? change.path,
				true,
			);
			const start = starts[index]!;
			const stop = ends[index]!;
			const local = `${Math.max(0, this.#offset - start) + 1}–${Math.min(end, stop) - start}/${stop - start}`;
			const fileWidth = visibleWidth(path.posix.basename(file));
			const room = width - Math.min(fileWidth, Math.max(8, Math.floor(width / 2)));
			const ordinal = `${index + 1}/${ends.length}`;
			const position = ` · ${ordinal}`;
			const range = ` · ${local}`;
			const batch = ` · 整批 ${this.#offset + 1}–${end}/${rows.length}`;
			const hint = width >= 60 ? " · PgUp/PgDn · Esc" : " · Esc";
			const omitted = this.#omitted ? ` · 文件记录省略 ${this.#omitted} 项` : "";
			let tail = position + omitted + range;
			if (this.#omitted && visibleWidth(tail + hint) > room) {
				// Shorten the path and wording before dropping navigation or the exit key.
				const budget = width - Math.min(fileWidth, 8);
				tail = `${position} · 省略 ${this.#omitted}${range} · Esc`;
				if (visibleWidth(tail) > budget) tail = ` ${ordinal} 省略${this.#omitted} ${local} Esc`;
				if (visibleWidth(tail) > budget) tail = ` ${ordinal} 省略${this.#omitted} Esc`;
				if (visibleWidth(tail) > budget) tail = budget >= 4 ? " Esc" : "";
			} else {
				if (visibleWidth(tail) > room) tail = visibleWidth(position) <= room ? position : "";
				if (ends.length > 1 && fileWidth + visibleWidth(tail + batch + hint) <= width) tail += batch;
				if (visibleWidth(tail + hint) <= room) tail += hint;
			}
			const label = truncateStart(file, width - visibleWidth(tail));
			page.push(currentTheme().fg("muted", label + tail));
		}
		return page;
	}

	#summary(width: number, key: string): string {
		if (this.#stats === undefined) {
			let added = 0;
			let removed = 0;
			let known = 0;
			const kinds = { 新增: 0, 修改: 0, 删除: 0, 移动: 0, 写入: 0 };
			for (const change of this.#batch) {
				if (change.move || (change.sourcePath && change.sourcePath !== change.path)) kinds.移动++;
				else if (change.op === "create") kinds.新增++;
				else if (change.op === "delete") kinds.删除++;
				else if (change.write) kinds.写入++;
				else kinds.修改++;
				if (!change.diff || change.diffOmitted) continue;
				const stats = diffStats(change.diff);
				added += stats.added;
				removed += stats.removed;
				known++;
			}
			const types = Object.entries(kinds)
				.flatMap(([name, total]) =>
					total ? [this.#batch.length === 1 && !this.#omitted ? name : `${name} ${total}`] : [],
				)
				.join(" · ");
			const partial = known < this.#batch.length || this.#omitted > 0;
			const lines = known ? ` +${added}/-${removed}${partial ? "（部分统计）" : ""}` : "";
			this.#stats = { types, lines };
		}
		const count = this.#batch.length;
		const { types, lines } = this.#stats;
		const hint = key ? ` · ${key} 展开` : "";
		let label: string;
		let suffix = "";
		if (count === 1 && !this.#omitted) {
			const change = this.#batch[0]!;
			const file = compactDisplayPath(this.ctx.viewSession.sessionManager.getCwd(), change.move ?? change.path);
			const prefix = `${types} `;
			const minimum = visibleWidth(prefix) + Math.min(8, visibleWidth(file));
			const stats = minimum + visibleWidth(lines) <= width ? lines : "";
			if (minimum + visibleWidth(stats + hint) <= width) suffix = hint;
			label = prefix + truncateStart(file, width - visibleWidth(prefix + stats + suffix)) + stats;
		} else {
			label = this.#omitted ? `已预览 ${count} 项 · 文件记录省略 ${this.#omitted} 项` : `${count} 项变更`;
			if (types && visibleWidth(`${label} · ${types}`) <= width) label += ` · ${types}`;
			if (visibleWidth(label + lines) <= width) label += lines;
			if (visibleWidth(label + hint) <= width) suffix = hint;
		}
		return currentTheme().fg("muted", truncate(label, width) + suffix);
	}

	#previewRows(width: number, maxRows: number): readonly string[] {
		const count = this.#batch.length;
		const hidden = count > maxRows ? count - Math.max(1, maxRows - 1) : 0;
		const showOverflow = hidden > 0 && maxRows > 1;
		let clipped = showOverflow;
		const theme = currentTheme();
		let remaining = maxRows - Number(showOverflow);
		const rows: string[] = [];
		// Budget one header per visible edit before allocating body rows, newest
		// first. Reverse at the end to keep the visible edits in execution order.
		for (let index = count - 1; index >= hidden; index--) {
			const room = remaining - (index - hidden);
			const change = this.#batch[index]!;
			const card = this.#cardRows(change, width, room === 1 ? "header" : "preview");
			if (
				card.length > room ||
				(room === 1 && (change.write || change.diffOmitted || (change.diff && change.op !== "delete")))
			)
				clipped = true;
			const shownRows = Math.min(room, card.length);
			for (let row = shownRows - 1; row >= 0; row--) rows.push(card[row]!);
			remaining -= shownRows;
		}
		const header = rows.at(-1);
		const key = clipped && header ? this.expandKey?.() : undefined;
		if (key && header) {
			// Use spare border cells only: never overwrite a long filename, its stats or the frame corner.
			const hint = ` … ${key} 展开 `;
			const end = width - 2;
			const room = end - visibleWidth(hint);
			if (
				room > 0 &&
				!stripEscapes(sliceColumns(header, room, end))
					.replaceAll(theme.symbols.box.horizontal, "")
					.trim()
			) {
				rows[rows.length - 1] =
					truncate(header, room, "", true) + theme.fg("muted", hint) + sliceColumns(header, end, width);
			}
		}
		if (showOverflow) rows.push(theme.fg("muted", `另有 ${hidden} 个文件`));
		return rows.reverse();
	}
}
