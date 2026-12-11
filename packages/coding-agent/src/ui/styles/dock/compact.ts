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
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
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
