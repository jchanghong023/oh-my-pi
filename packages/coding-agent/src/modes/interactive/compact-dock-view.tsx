/** @jsxImportSource @oh-my-pi/pi-tui */
import { type Accessor, type JSXNode, signal } from "@oh-my-pi/pi-tui";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import type { CompactActionRow } from "./compact-dock";

/** A dock position that shows one view (the shell's `Slot` satisfies it). */
export interface CompactDockSlot {
	set(factory: (() => JSXNode) | undefined): void;
	clear(): void;
}

const empty = () => [];

export const COMPACT_OUTPUT_ROWS = 3;

/** Rows owned by the live dock; none of them enters the transcript. */
export function mountCompactDock(
	slot: CompactDockSlot,
	visible: Accessor<boolean>,
	columns: Accessor<number>,
	activity: (width: number) => readonly (CompactActionRow | undefined)[] = empty,
	output: (width: number) => readonly string[] = empty,
	diff: (width: number) => readonly string[] = empty,
): () => void {
	const revision = signal(0);
	const paint = (render: (width: number) => readonly string[]) => (width: number) => {
		revision();
		return render(width);
	};
	const paintDiff = paint(diff);
	const paintOutput = paint(width => {
		const rows = [...output(width)];
		while (rows.length < COMPACT_OUTPUT_ROWS) rows.push("");
		return rows;
	});
	slot.set(
		() => () =>
			visible() && (
				<col key="compact">
					<canvas role="omp.compact.diff" paint={paintDiff} />
					<col role="omp.compact.activity">
						<canvas role="omp.compact.output" paint={paintOutput} />
						{() => {
							revision();
							const width = columns();
							const rows = activity(width);
							const [model, agent] = rows;
							const action = (entry: CompactActionRow | undefined): JSXNode => {
								const pad = width > 1 && <text key="pad" text=" " wrap="none" />;
								if (!entry) return pad || <text text=" " wrap="none" />;
								const spans: TspSpan[] = [{ t: entry.word, s: entry.tone }];
								if (entry.detail.length > 0) {
									spans.push({ t: "  " });
									for (const part of entry.detail) spans.push({ t: part.text, s: part.tone });
								}
								return [pad, <text key="row" spans={spans} wrap="none" />];
							};
							return [<row key="model">{action(model)}</row>, <row key="agent">{action(agent)}</row>];
						}}
					</col>
				</col>
			),
	);
	return () => revision.set(revision.peek() + 1);
}
