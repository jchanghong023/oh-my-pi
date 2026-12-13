/**
 * Terminal look of the compact activity block (`col` role
 * `omp.compact.activity`): the upstream tool frame around the rows, with the
 * block's live state choosing the border. Each row is a `row` role
 * `omp.compact.row`: its status glyph in a fixed cell, its tag in its tone,
 * then the text — swept while the row is live and still otherwise.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { shimmerTiers } from "@oh-my-pi/pi-tui/term/painters/shimmer";
import { spinnerIndex } from "@oh-my-pi/pi-tui/term/painters/spinner";
import { shimmerText } from "@oh-my-pi/pi-tui/text/shimmer";
import { truncate, truncateStart, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { CompactRow } from "../../../modes/interactive/compact-dock-view";
import { termOf } from "../messages/fill";
import { recentActivityRow } from "../pickers/agent-hub";
import { frameInner, frameRows } from "../tools/frame";

/** What the compact row's terminal look reads (`term` of `omp.compact.row`). */
export type CompactRowTerm = {
	readonly tag: string;
	readonly text: string;
	readonly tagWidth: number;
	/** Fixed cell the status glyph is right-aligned in, then one space. */
	readonly iconWidth?: number;
	readonly pad: boolean;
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
	const lead = `${cx.theme.fg(tone, icon)} ${cx.theme.fg("muted", name)} `;
	let room = cx.width - visibleWidth(lead);
	const arrow = move ? " → " : "";
	const basename = (value: string) => value.slice(Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\")) + 1);
	const first = visibleWidth(basename(path));
	const last = move ? visibleWidth(basename(move)) : 0;
	const names = first + last + visibleWidth(arrow);
	const parent = /[^\\/]+[\\/][^\\/]+$/.exec(path)?.[0];
	const minPath = !move && parent && visibleWidth(parent) + 1 <= room ? visibleWidth(parent) + 1 : names;
	const needed = minPath + visibleWidth(suffix);
	if (room < needed + visibleWidth(tail)) tail = "";
	room -= visibleWidth(tail);
	const time = room >= needed + visibleWidth(clock) + 1 ? `${cx.theme.fg("dim", clock)} ` : "";
	room -= visibleWidth(time);
	const budget = Math.min(room, Math.max(minPath, room - visibleWidth(suffix)));
	const fit = (value: string, cells: number) =>
		truncateStart(value, cells, cells === visibleWidth(basename(value)) ? "" : "…");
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
	return truncate(time + lead + target + truncate(suffix, Math.max(0, room - visibleWidth(target))) + tail, cx.width);
}

function paintCompactRow(node: UiNode, cx: PaintContext): Block {
	const term = termOf<CompactRowTerm>(node);
	if (!term) return EMPTY_BLOCK;
	const theme = cx.theme;
	const tagWidth = term.tagWidth ?? 0;
	const iconWidth = Math.max(1, term.iconWidth ?? 0);
	const tagText = term.tag ?? "";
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
		const tail = elapsed ? theme.fg("dim", ` ${elapsed}`) : "";
		if (term.tool.file && visibleWidth(`${clock} ${iconPad}${icon} ${name} ${textValue}${tail}`) > cx.width) {
			return { rows: [fileLine(cx, tone, term.tool, iconPad + icon, tail)] };
		}
		const row = recentActivityRow(
			theme,
			{
				clock,
				title: name,
				summary: textValue,
				glyph: { text: `${iconPad}${icon}`, color: tone },
			},
			Math.max(1, cx.width - visibleWidth(tail)),
		);
		return { rows: [truncate(row + tail, cx.width)] };
	}
	const iconSlot = `${iconPad}${icon ? theme.fg(tone, icon) : ""} `;
	const pad = term.pad === true ? " " : "";
	const tag = tagText
		? `${tagText}${" ".repeat(Math.max(0, tagWidth - visibleWidth(tagText)))}  `
		: " ".repeat(tagWidth + 2);
	const lead = `${pad}${iconSlot}${tag}`;
	const text = textValue
		? animated && !cx.reduceMotion
			? shimmerText(textValue, cx.now(true), "classic", shimmerTiers(theme))
			: theme.fg(detailTone, textValue)
		: "";
	return { rows: [truncate(theme.fg(tone, lead) + text, cx.width)] };
}

function paintCompactBlock(node: UiNode, cx: PaintContext): Block {
	const children = node.children();
	const rows = children.flatMap(child => cx.paint(child, frameInner(cx.width)).rows);
	if (rows.length === 0) return EMPTY_BLOCK;
	const live = children.some(child => {
		const term = termOf<CompactRowTerm>(child);
		return term.animated === true || term.iconRunning === true;
	});
	const head = termOf<CompactRowTerm>(children[0] ?? node).head ?? "Compact";
	return {
		rows: frameRows(cx.theme, cx.width, {
			head,
			sections: [{ lines: rows }],
			border: live ? "accent" : "borderMuted",
		}),
	};
}

defineRolePainter("row", "omp.compact.row", paintCompactRow);
defineRolePainter("col", "omp.compact.activity", paintCompactBlock);
