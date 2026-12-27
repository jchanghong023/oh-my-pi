/** @jsxImportSource @oh-my-pi/pi-tui */
import { type Accessor, signal } from "@oh-my-pi/pi-tui";
import type { SymbolSet } from "@oh-my-pi/pi-tui/theme/contract";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { TspSpan, TspTone } from "@oh-my-pi/pi-wire";
import type { Dock } from "../../ui/shell/dock";

export interface CompactToolLine {
	readonly clock: string;
	readonly grouped?: boolean;
	readonly file?: { path: string; move?: string; suffix: string };
	readonly name: string;
	readonly took?: string;
	readonly startedAt?: number;
}

const ROW_TAGS = ["think", "omp", "wait", "bg", "done", "failed", "cancel", "tool"] as const;

/** Widest tag, pinned so rows never re-align between frames. */
export const COMPACT_TAG_WIDTH = Math.max(...ROW_TAGS.map(tag => visibleWidth(tag)));

/** One line of the compact activity block. */
export interface CompactRow {
	readonly tag: (typeof ROW_TAGS)[number];
	readonly text: string;
	/** Theme token for the tag. */
	readonly tone: string;
	/** Theme token for the text. */
	readonly detailTone: string;
	readonly animated?: boolean;
	/** Drop alignment padding to keep high-priority text intact in a narrow frame. */
	readonly tight?: boolean;
	readonly action?: "interrupt";
	readonly icon?: "status.success" | "status.error" | "status.pending" | "tool.delete" | "tool.move";
	/** Tool rows use a clock/name instead of the aligned job tag. */
	readonly tool?: CompactToolLine;
	/** The row runs: draw the theme spinner frame instead of a static glyph. */
	readonly iconRunning?: boolean;
}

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

/** Rows owned by the live dock; none of them enters the transcript. */
export function mountCompactDock(
	dock: Dock,
	visible: Accessor<boolean>,
	columns: Accessor<number>,
	activity: (width: number) => readonly CompactRow[],
	diff: (width: number) => readonly string[],
	onInterrupt: () => void,
	head: Accessor<string | undefined>,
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
						return (
							<col role="omp.compact.activity">
								{() => {
									revision();
									const width = columns();
									const rows = activity(width);
									if (rows.length === 0) return undefined;
									const headText = head() ?? "";
									const theme = currentTheme();
									const iconWidth = compactIconWidth(theme.symbols);
									const pad = width > 1 ? " " : "";
									return rows.map((row, index) => {
										const tag = row.tag.padEnd(COMPACT_TAG_WIDTH + 2);
										const detail: TspSpan[] = row.text ? [{ t: row.text, s: row.detailTone }] : [];
										const term = {
											tag: row.tag,
											text: row.text,
											tagWidth: COMPACT_TAG_WIDTH,
											tight: row.tight,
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
