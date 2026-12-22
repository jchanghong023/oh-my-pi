/** @jsxImportSource @oh-my-pi/pi-tui */
import { type Accessor, signal } from "@oh-my-pi/pi-tui";
import type { SymbolSet } from "@oh-my-pi/pi-tui/theme/contract";
import { kbdKeys } from "@oh-my-pi/pi-tui/theme/keys";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { TspSpan, TspTone } from "@oh-my-pi/pi-wire";
import type { CompactNativeDiff } from "../compact-file-diff";
import type { Dock } from "../../ui/shell/dock";

export interface CompactToolLine {
	readonly clock: string;
	readonly grouped?: boolean;
	readonly file?: { path: string; move?: string; suffix: string };
	readonly name: string;
	readonly took?: string;
	readonly startedAt?: number;
}

/** One line of the compact activity block. */
export interface CompactRow {
	readonly tag: string;
	readonly text: string;
	/** Theme token for the tag. */
	readonly tone: string;
	/** Theme token for the text. */
	readonly detailTone: string;
	readonly animated?: boolean;
	readonly action?: "interrupt";
	/** Keyboard key bound to the row's interrupt action (native stop control). */
	readonly interruptKey?: string;
	/** Label of the native interrupt control (stop vs cancel). */
	readonly interruptLabel?: string;
	readonly icon?: "status.success" | "status.error" | "status.pending" | "tool.delete" | "tool.move";
	/** Tool rows use a clock/name instead of the aligned job tag. */
	readonly tool?: CompactToolLine;
	/** The row runs: draw the theme spinner frame instead of a static glyph. */
	readonly iconRunning?: boolean;
}

/** Data the native (Tern) compact view draws without terminal row fitting. */
export interface CompactNativeDiffView {
	readonly changes: readonly CompactNativeDiff[];
	readonly expanded: boolean;
	readonly maxRows: number;
}

/** Native tool-history state for compact mode. */
export interface CompactNativeHistoryView {
	readonly active: boolean;
	readonly available: boolean;
	readonly page: number;
	readonly last: number;
}

export type CompactNativeHistoryAction = "compact.history.toggle" | "compact.history.prev" | "compact.history.next";

/** Widest content tag (`cancel`/`failed`), pinned so rows never re-align between frames. */
const COMPACT_TAG_WIDTH = 6;

/** Tern-native labels for compact job rows (terminal rows keep the short tags). */
const NATIVE_TAGS: Readonly<Record<string, string>> = {
	wait: "等待",
	bg: "后台",
	done: "完成",
	failed: "失败",
	cancel: "取消",
};

const NATIVE_UNAVAILABLE_TAGS = new Set(["think", "omp"]);

/** The status glyph keys a compact row can draw, plus the running spinner's frames. */
const COMPACT_ICON_KEYS = ["status.success", "status.error", "status.pending", "tool.delete", "tool.move"] as const;

/**
 * Width of the compact icon cell: the widest status glyph or spinner frame the
 * theme can draw, so a block mixing success, pending, and running rows keeps
 * its tags in one column.
 */
export function compactIconWidth(symbols: SymbolSet): number {
	let width = 1;
	for (const key of COMPACT_ICON_KEYS) width = Math.max(width, visibleWidth(symbols.symbol(key)));
	for (const frame of symbols.spinnerFrames) width = Math.max(width, visibleWidth(frame));
	return width;
}

function nativeIcon(row: CompactRow) {
	if (row.iconRunning) return <spinner key="icon" style="starburst" tone={row.tone as TspTone} />;
	if (row.icon) return <icon key="icon" name={row.icon} tone={row.tone as TspTone} />;
	if (!NATIVE_UNAVAILABLE_TAGS.has(row.tag)) return <icon key="icon" name="icon.job" tone={row.tone as TspTone} />;
	return null;
}

function detailSpans(row: CompactRow): TspSpan[] {
	return row.text ? [{ t: row.text, s: row.detailTone }] : [];
}

function nativeDetail(row: CompactRow) {
	const spans = detailSpans(row);
	if (row.animated) return <shimmer key="detail" spans={spans} mode="classic" />;
	return <text key="detail" spans={spans} wrap="none" truncate="end" grow={1} shrink={1} />;
}

function nativeActivityRows(rows: readonly CompactRow[], onInterrupt: () => void) {
	return rows.map((row, index) => {
		const key = `${index}-${row.tag}`;
		if (row.tag === "think") {
			return (
				<row key={key} role="omp.compact.summary" gap="sm" align="center">
					{nativeDetail(row)}
				</row>
			);
		}
		if (row.tag === "omp") {
			return (
				<row
					key={key}
					role="omp.compact.action"
					gap="sm"
					align="center"
					onAction={act => {
						if (act === "interrupt") onInterrupt();
					}}
				>
					<icon key="mark" name="icon.omp" tone={row.tone as TspTone} />
					{nativeDetail(row)}
					{row.action === "interrupt" && row.interruptKey ? (
						<row
							key="stop"
							role="omp.compact.stop"
							gap="xs"
							align="center"
							actions={{ click: "interrupt" }}
							onAction={act => {
								if (act === "interrupt") onInterrupt();
							}}
						>
							<kbd keys={kbdKeys(row.interruptKey)} />
							<text key="label" text={row.interruptLabel ?? "停止"} />
						</row>
					) : null}
				</row>
			);
		}
		if (row.tool) {
			const tool = row.tool;
			return (
				<row key={key} role="omp.compact.row" gap="sm" align="center">
					<text key="clock" spans={[{ t: tool.clock, s: "dim" }]} wrap="none" />
					{nativeIcon(row)}
					<text key="lead" spans={[{ t: tool.name, s: "muted" }]} wrap="none" />
					{row.animated ? (
						<shimmer key="detail" spans={detailSpans(row)} mode="classic" />
					) : (
						<text key="detail" spans={detailSpans(row)} wrap="none" truncate="end" grow={1} shrink={1} />
					)}
					{tool.startedAt !== undefined ? (
						<elapsed key="took" age={Math.max(0, Date.now() - tool.startedAt)} format="short" />
					) : tool.took ? (
						<text key="took" spans={[{ t: tool.took, s: "dim" }]} wrap="none" />
					) : null}
				</row>
			);
		}
		const tag = NATIVE_TAGS[row.tag] ?? row.tag;
		return (
			<row key={key} role="omp.compact.row" gap="sm" align="center">
				{nativeIcon(row)}
				{tag ? <text key="tag" role="omp.compact.tag" spans={[{ t: tag, s: row.tone }]} wrap="none" /> : null}
				{nativeDetail(row)}
			</row>
		);
	});
}

function nativeDiffHead(change: CompactNativeDiff): TspSpan[] {
	const head: TspSpan[] = [
		{ t: `${change.title}: `, s: "muted" },
		{ t: change.displayPath, s: "path" },
	];
	if (change.move) head.push({ t: ` → ${change.move}`, s: "path" });
	if (change.added) head.push({ t: ` +${change.added}`, s: "ins" });
	if (change.removed) head.push({ t: ` −${change.removed}`, s: "del" });
	return head;
}

function nativeDiffSummary(changes: readonly CompactNativeDiff[]): TspSpan[] {
	let added = 0;
	let removed = 0;
	let known = 0;
	for (const change of changes) {
		if (change.diff === undefined) continue;
		added += change.added ?? 0;
		removed += change.removed ?? 0;
		known++;
	}
	const spans: TspSpan[] = [{ t: `本轮变更 · ${changes.length} 个文件`, s: "muted" }];
	if (known > 0) {
		if (added) spans.push({ t: ` +${added}`, s: "ins" });
		if (removed) spans.push({ t: ` −${removed}`, s: "del" });
		if (known < changes.length) spans.push({ t: "（部分统计）", s: "muted" });
	}
	return spans;
}

function nativeDiffBody(change: CompactNativeDiff) {
	if (change.write) {
		return (
			<col key="body" gap="xs">
				<code key="content" text={change.write.content} path={change.path} numbers wrap />
				{change.write.note ? <text key="note" spans={[{ t: change.write.note, s: "muted" }]} wrap="word" /> : null}
			</col>
		);
	}
	if (change.omitted) {
		return <text key="body" spans={[{ t: "变更过大，已省略差异预览", s: "muted" }]} wrap="word" />;
	}
	if (change.diff) return <diff key="body" text={change.diff} path={change.path} />;
	return undefined;
}

function nativeHistoryView(model: CompactNativeHistoryView, onAction: (action: CompactNativeHistoryAction) => void) {
	if (!model.available && !model.active) return undefined;
	return (
		<row
			key="history"
			role="omp.compact.history"
			gap="sm"
			align="center"
			onAction={act => {
				if (act === "compact.history.toggle" || act === "compact.history.prev" || act === "compact.history.next")
					onAction(act);
			}}
		>
			<button
				key="toggle"
				role="omp.compact.history.toggle"
				text={model.active ? "返回当前" : "查看工具记录"}
				size="sm"
				variant="quiet"
				actions={{ click: "compact.history.toggle" }}
			/>
			{model.active
				? [
						<button
							key="prev"
							role="omp.compact.history.prev"
							text="上一页"
							size="sm"
							variant="quiet"
							disabled={model.page <= 0}
							actions={{ click: "compact.history.prev" }}
						/>,
						<text
							key="position"
							role="omp.compact.history.position"
							spans={[{ t: `工具 ${model.page + 1}/${model.last + 1}`, s: "muted" }]}
							wrap="none"
						/>,
						<button
							key="next"
							role="omp.compact.history.next"
							text="下一页"
							size="sm"
							variant="quiet"
							disabled={model.page >= model.last}
							actions={{ click: "compact.history.next" }}
						/>,
					]
				: null}
		</row>
	);
}

function nativeDiffView(model: CompactNativeDiffView, onToggle: () => void) {
	const { changes, expanded, maxRows } = model;
	if (changes.length === 0) return undefined;
	return (
		<col key="native-diff" role="omp.compact.diff" gap="xs" max={{ h: `${Math.max(1, maxRows)}lines` }}>
			<row
				key="diff-head"
				role="omp.compact.diff.head"
				gap="sm"
				align="center"
				actions={{ click: "compact.diff.toggle" }}
				onAction={act => {
					if (act === "compact.diff.toggle") onToggle();
				}}
			>
				<text key="summary" spans={nativeDiffSummary(changes)} wrap="none" truncate="end" grow={1} />
				<text
					key="toggle"
					role="omp.compact.diff.toggle"
					spans={[{ t: expanded ? "收起" : "展开", s: "muted" }]}
					wrap="none"
				/>
			</row>
			{changes.map(change => (
				<card
					key={change.key}
					role="omp.compact.diff.card"
					head={nativeDiffHead(change)}
					collapsible
					collapsed={!expanded}
					onToggle={collapsed => {
						if (collapsed === expanded) onToggle();
					}}
				>
					{nativeDiffBody(change)}
				</card>
			))}
		</col>
	);
}

/** Rows owned by the live dock; none of them enters the transcript. */
export function mountCompactDock(
	dock: Dock,
	native: Accessor<boolean>,
	visible: Accessor<boolean>,
	columns: Accessor<number>,
	activity: (width: number) => readonly CompactRow[],
	diff: (width: number) => readonly string[],
	onInterrupt: () => void,
	head: Accessor<string | undefined>,
	nativeDiff: () => CompactNativeDiffView,
	onToggleDiff: () => void,
	nativeHistory: () => CompactNativeHistoryView,
	onHistoryAction: (action: CompactNativeHistoryAction) => void,
): () => void {
	const revision = signal(0);
	const paint = (render: (width: number) => readonly string[]) => (width: number) => {
		revision();
		return render(width);
	};
	const paintDiff = paint(diff);
	const diffView = () => <canvas key="compact-diff" role="omp.compact.diff" paint={paintDiff} />;
	dock.slot("compactDiff").set(() => () => visible() && diffView());
	dock.slot("compact").set(
		() => () =>
			visible() && (
				<col key="compact">
					{() => {
						if (native()) {
							revision();
							const rows = activity(columns());
							const model = nativeDiff();
							const history = nativeHistory();
							if (rows.length === 0 && model.changes.length === 0 && !history.available && !history.active)
								return undefined;
							return (
								<col key="native" gap="xs" role="omp.compact">
									{nativeActivityRows(rows, onInterrupt)}
									{nativeHistoryView(history, onHistoryAction)}
									{nativeDiffView(model, onToggleDiff)}
								</col>
							);
						}
						return (
							<col role="omp.compact.activity">
								{() => {
									revision();
									const width = columns();
									const rows = activity(width);
									if (rows.length === 0) return undefined;
									const headText = head() ?? "";
									const theme = currentTheme();
									const tagWidth = Math.max(COMPACT_TAG_WIDTH, ...rows.map(row => visibleWidth(row.tag)));
									const iconWidth = compactIconWidth(theme.symbols);
									const pad = width > 1 ? " " : "";
									return rows.map((row, index) => {
										const tag = row.tag
											? `${row.tag}${" ".repeat(Math.max(0, tagWidth - visibleWidth(row.tag)))}  `
											: " ".repeat(tagWidth + 2);
										const detail: TspSpan[] = row.text ? [{ t: row.text, s: row.detailTone }] : [];
										const term = {
											tag: row.tag,
											text: row.text,
											tagWidth,
											iconWidth,
											pad: pad !== "",
											tone: row.tone,
											detailTone: row.detailTone,
											animated: row.animated === true,
											icon: row.icon,
											iconRunning: row.iconRunning === true,
											tool: row.tool,
											head: headText || undefined,
										};
										const icon = row.iconRunning ? (
											<spinner key="icon" style="starburst" tone={row.tone as TspTone} />
										) : row.icon ? (
											<text
												key="icon"
												spans={[{ t: theme.symbols.symbol(row.icon), s: row.tone }]}
												wrap="none"
											/>
										) : null;
										// The spinner draws one cell here; a static glyph may be narrower than the cell.
										const iconCells = row.iconRunning
											? 1
											: row.icon
												? visibleWidth(theme.symbols.symbol(row.icon))
												: 0;
										const iconPad = " ".repeat(Math.max(0, iconWidth - iconCells));
										const tool = row.tool;
										return (
											<row
												key={`${index}-${row.tag}`}
												role="omp.compact.row"
												term={term}
												actions={row.action ? { click: "interrupt" } : undefined}
												onAction={act => {
													if (act === "interrupt") onInterrupt();
												}}
											>
												{tool ? (
													<text key="clock" spans={[{ t: `${tool.clock} `, s: "dim" }]} wrap="none" />
												) : pad ? (
													<text key="pad" text={pad} wrap="none" />
												) : null}
												<text key="iconPad" text={iconPad} wrap="none" />
												{icon}
												<text key="iconGap" text=" " wrap="none" />
												<text
													key="lead"
													spans={[{ t: tool ? `${tool.name} ` : tag, s: tool ? "muted" : row.tone }]}
													wrap="none"
												/>
												{row.animated ? (
													<shimmer key="detail" spans={detail} mode="classic" />
												) : (
													<text key="detail" spans={detail} wrap="none" />
												)}
												{tool?.startedAt !== undefined ? (
													<elapsed
														key="took"
														age={Math.max(0, Date.now() - tool.startedAt)}
														format="short"
													/>
												) : tool?.took ? (
													<text key="took" spans={[{ t: ` ${tool.took}`, s: "dim" }]} wrap="none" />
												) : null}
											</row>
										);
									});
								}}
							</col>
						);
					}}
				</col>
			),
	);
	return () => revision.set(revision.peek() + 1);
}
