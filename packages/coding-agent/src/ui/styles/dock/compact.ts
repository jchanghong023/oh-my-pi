/**
 * Terminal look of the compact activity block (`col` role
 * `omp.compact.activity`): the upstream tool frame around the rows, with the
 * block's live state choosing the border. Each row is a `row` role
 * `omp.compact.row`: its status glyph in a fixed cell, its tag in its tone,
 * then the text — swept while the row is live and still otherwise.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK, type Hit, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { shimmerTiers } from "@oh-my-pi/pi-tui/term/painters/shimmer";
import { spinnerIndex } from "@oh-my-pi/pi-tui/term/painters/spinner";
import { shimmerText } from "@oh-my-pi/pi-tui/text/shimmer";
import { truncate, truncateStart, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { TspCommonProps } from "@oh-my-pi/pi-wire";
import type { CompactRow } from "../../../modes/interactive/compact-dock-view";
import { termOf } from "../messages/fill";
import { recentActivityRow } from "../pickers/agent-hub";
import { styledPath } from "../tools/file-common";
import { frameInner, frameRows } from "../tools/frame";

/** What the compact row's terminal look reads (`term` of `omp.compact.row`). */
export type CompactRowTerm = {
	readonly tag: string;
	readonly text: string;
	readonly tagWidth: number;
	/** Fixed cell the status glyph is right-aligned in, then one space. */
	readonly iconWidth?: number;
	readonly pad: boolean;
	readonly tight?: boolean;
	/** Theme token for the tag. */
	readonly tone: string;
	/** Theme token for the text. */
	readonly detailTone: string;
	readonly animated: boolean;
	readonly icon?: CompactRow["icon"];
	readonly tool?: CompactRow["tool"];
	/** The row runs: draw the theme spinner frame instead of a static glyph. */
	readonly iconRunning?: boolean;
	/** The frame's top-edge label (the band trailer, when any). */
	readonly head?: string;
};

/** Preserve a parent for equal basenames, and share spare directory cells between both ends of a move. */
function fileLine(
	cx: PaintContext,
	tone: string,
	tool: NonNullable<CompactRow["tool"]>,
	icon: string,
	tail: string,
): string {
	const { file, name, clock } = tool;
	const { path, move, suffix } = file!;
	const active = tone === "accent";
	const title = cx.theme.fg(active ? "text" : tone, name);
	const lead = `${cx.theme.fg(tone, icon)} ${active ? cx.theme.style("strong", title) : title} `;
	let room = cx.width - visibleWidth(lead);
	const arrow = move ? " → " : "";
	const basename = (value: string) => value.slice(Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\")) + 1);
	const first = visibleWidth(basename(path));
	const last = move ? visibleWidth(basename(move)) : 0;
	const names = first + last + visibleWidth(arrow);
	const parent = !move && /[^\\/]+[\\/][^\\/]+$/.exec(path)?.[0];
	const parentWidth = parent ? visibleWidth(parent) + Number(parent !== path) : names;
	const suffixWidth = visibleWidth(suffix);
	const needed = (parentWidth + suffixWidth <= room ? parentWidth : names) + suffixWidth;
	if (room < names + suffixWidth + visibleWidth(tail)) tail = "";
	room -= visibleWidth(tail);
	const time =
		room >= needed + visibleWidth(clock) + 1 ? `${cx.theme.style("faint", cx.theme.fg("dim", clock))} ` : "";
	room -= visibleWidth(time);
	const budget = Math.min(room, Math.max(names, room - suffixWidth));
	const fit = (value: string, cells: number) => {
		const shown = truncateStart(value, cells, cells === visibleWidth(basename(value)) ? "" : "…");
		return active || tool.grouped ? styledPath(cx.theme, shown, true) : cx.theme.fg("muted", shown);
	};
	let target: string;
	if (move) {
		const cells = Math.max(0, budget - visibleWidth(arrow));
		const spare = cells - first - last;
		const left = Math.max(
			0,
			Math.min(
				cells,
				spare < 0
					? Math.max(cells - last, Math.min(first, Math.floor(cells / 2)))
					: Math.min(visibleWidth(path), Math.max(cells - visibleWidth(move), first + Math.floor(spare / 2))),
			),
		);
		target = fit(path, left) + arrow + fit(move, cells - left);
	} else {
		target = fit(path, budget);
	}
	const detail = truncate(suffix, Math.max(0, room - visibleWidth(target)));
	const intent = active ? cx.theme.fg("text", detail) : cx.theme.fg("muted", detail);
	return truncate(time + lead + target + intent, cx.width - visibleWidth(tail), "…", true) + tail;
}

function paintCompactRow(node: UiNode, cx: PaintContext): Block {
	const term = termOf<CompactRowTerm>(node);
	if (!term) return EMPTY_BLOCK;
	const theme = cx.theme;
	const tagWidth = term.tagWidth ?? 0;
	const iconWidth = Math.max(1, term.iconWidth ?? 0);
	const tagText = term.tag === "think" ? "思考" : (term.tag ?? "");
	const textValue = term.text ?? "";
	const tone = term.tone ?? "muted";
	const detailTone = term.detailTone ?? "text";
	const animated = term.animated === true;
	const iconRunning = term.iconRunning === true;
	const frames = theme.symbols.spinnerFrames;
	const icon =
		iconRunning && frames.length > 0
			? frames[spinnerIndex(cx, frames.length)]!
			: term.icon
				? theme.symbols.symbol(term.icon)
				: "";
	const iconPad = " ".repeat(Math.max(0, iconWidth - visibleWidth(icon)));
	if (term.tool) {
		const { clock, name, took, startedAt } = term.tool;
		const elapsed = startedAt === undefined ? took : `${Math.max(0, Math.floor((cx.now(true) - startedAt) / 1000))}s`;
		// A duration up to 59m59s keeps the same right edge on every tick.
		const tail = elapsed ? theme.style("faint", theme.fg("dim", ` ${elapsed.padStart(6)}`)) : "";
		if (term.tool.file) {
			const row = fileLine(cx, tone, term.tool, iconPad + icon, tail);
			return { rows: [tone === "muted" ? theme.style("faint", row) : row] };
		}
		const bodyWidth = Math.max(1, cx.width - visibleWidth(tail));
		const row = recentActivityRow(
			theme,
			{
				clock: theme.style("faint", clock),
				title: name,
				summary: textValue,
				glyph: { text: `${iconPad}${icon}`, color: tone },
			},
			bodyWidth,
			tone === "error" ? "error" : iconRunning ? "text" : "muted",
			tone === "muted" ? "muted" : undefined,
		);
		const body = iconRunning ? theme.style("strong", row) : tone === "muted" ? theme.style("faint", row) : row;
		return { rows: [truncate(body, bodyWidth, "…", true) + tail] };
	}
	const iconSlot = `${iconPad}${icon ? theme.fg(tone, icon) : ""} `;
	const pad = term.pad === true ? " " : "";
	const tag = tagText
		? `${tagText}${" ".repeat(Math.max(0, tagWidth - visibleWidth(tagText)))}  `
		: " ".repeat(tagWidth + 2);
	const lead = term.tight ? `${term.icon || iconRunning ? iconSlot : ""}${tagText} ` : `${pad}${iconSlot}${tag}`;
	const text = textValue
		? animated && !cx.reduceMotion
			? shimmerText(textValue, cx.now(true), "classic", shimmerTiers(theme))
			: theme.fg(detailTone, textValue)
		: "";
	const line = theme.fg(tone, lead) + text;
	const current = term.tag === "omp" && detailTone !== "dim";
	const row = truncate(
		current ? theme.style("strong", line) : term.tag === "think" ? theme.style("faint", line) : line,
		cx.width,
	);
	const act = (node.props() as TspCommonProps).actions?.click;
	if (act) {
		const col = visibleWidth(lead);
		const width = visibleWidth(row) - col;
		if (width > 0) return { rows: [row], hits: [{ row: 0, col, width, height: 1, node, act }] };
	}
	return { rows: [row] };
}

function paintCompactBlock(node: UiNode, cx: PaintContext): Block {
	const children = node.children();
	const rows: string[] = [];
	let hits: Hit[] | undefined;
	const width = frameInner(cx.width);
	for (const child of children) {
		const block = cx.paint(child, width);
		// Compact rows already fit the frame: one top edge, and `│ ` before the content.
		for (const hit of block.hits ?? []) {
			(hits ??= []).push({ ...hit, row: hit.row + rows.length + 1, col: hit.col + 2 });
		}
		rows.push(...block.rows);
	}
	if (rows.length === 0) return EMPTY_BLOCK;
	const live = children.some(child => {
		const term = termOf<CompactRowTerm>(child);
		return term.animated === true || term.iconRunning === true;
	});
	const first = termOf<CompactRowTerm>(children[0] ?? node);
	const action = first.tag === "think" && children[1] ? termOf<CompactRowTerm>(children[1]) : first;
	const idle = !live && action.tag === "omp" && action.detailTone === "dim";
	const head = first.head ?? "紧凑";
	const framed = frameRows(cx.theme, cx.width, {
		head: idle ? cx.theme.fg("dim", head) : head,
		sections: [{ lines: rows }],
		border: live ? "accent" : "dim",
	});
	if (idle) {
		framed[0] = cx.theme.style("faint", framed[0]!);
		framed[framed.length - 1] = cx.theme.style("faint", framed.at(-1)!);
	}
	return { rows: framed, hits };
}

defineRolePainter("row", "omp.compact.row", paintCompactRow);
defineRolePainter("col", "omp.compact.activity", paintCompactBlock);
