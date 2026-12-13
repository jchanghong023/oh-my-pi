import * as path from "node:path";
import { CELL_U32, decodeCell, type Color } from "kitty-vt-wasm";
import type { ModeTerminal } from "./mode-terminal";

function color(value: Color) {
	return value && ("rgb" in value ? `#${value.rgb.toString(16).padStart(6, "0")}` : value.index);
}

/** Opt in with OMP_COMPACT_CAPTURE=<directory>. Store only rendered cells, never terminal control sequences. */
export function compactCapture({ engine }: ModeTerminal, name: string) {
	const directory = process.env.OMP_COMPACT_CAPTURE;
	const frames: { label: string; time: number; columns: number; lines: number[] }[] = [];
	const rows = new Map<string, number>();
	return {
		frame(label: string, time = Date.now()) {
			if (!directory) return;
			const lines: number[] = [];
			for (let y = 0; y < engine.rows; y++) {
				const words = engine.lineCells(y);
				const cells = [];
				if (words) {
					for (let i = 0; i < words.length; i += CELL_U32) {
						const c = decodeCell(words, i);
						if (c.wideTrail || (!c.ch.trim() && !c.bg && !c.reverse && !c.underline && !c.strikethrough))
							continue;
						const style =
							(c.bold ? 1 : 0) |
							(c.dim ? 2 : 0) |
							(c.italic ? 4 : 0) |
							(c.reverse ? 8 : 0) |
							(c.underline ? 16 : 0) |
							(c.strikethrough ? 32 : 0);
						cells.push([
							i / CELL_U32,
							c.ch + c.combining.join(""),
							color(c.fg),
							color(c.bg),
							style,
							c.wide ? 2 : 1,
						]);
					}
				}
				const encoded = JSON.stringify(cells);
				if (!rows.has(encoded)) rows.set(encoded, rows.size);
				lines.push(rows.get(encoded)!);
			}
			frames.push({ label, time, columns: engine.columns, lines });
		},
		async save(error?: unknown) {
			if (!directory || !frames.length) return;
			const player = await Bun.file(path.join(import.meta.dir, "compact-player.html")).text();
			const problem = error instanceof Error ? String(error.cause ?? error.message) : "";
			const data = `{"problem":${JSON.stringify(problem)},"frames":${JSON.stringify(frames)},"rows":[${Array.from(rows.keys()).join(",")}]}`;
			await Bun.write(
				path.join(directory, `${name}.html`),
				player.replace("__RECORDING__", () => data.replaceAll("<", "\\u003c")),
			);
		},
	};
}
