import { describe, expect, it } from "bun:test";
import { compactCapture } from "./helpers/compact-capture";
import { replayCompact } from "./helpers/compact-replay";
import { interactiveFixture } from "./helpers/ucodingagen25";

const draft = "COV_INTERACTION_DRAFT";
const answer = "实际执行完毕。三个代理";
function expectCompleteReply(text: string) {
	for (const marker of [answer, "三者均串行独立调用", "未覆盖原因分类", "无等待对象时的"]) {
		expect(text.split(marker), marker).toHaveLength(2);
	}
	expect(text).not.toContain("OpenAI responses stream timed out while waiting for the first event");
}

describe("compact replay with live user interaction", () => {
	const fixture = interactiveFixture("compact-interactions-", { columns: 160, rows: 60 });

	it("keeps the draft and live batch through mode changes, paging and resizing, then restores and clears the conversation", async () => {
		const { mode, term } = fixture;
		const capture = compactCapture(term, "interactions");
		const compactRows = () => (mode.shell.rowsBelow("widgetsAbove") ?? 0) - (mode.shell.rowsBelow("compact") ?? 0);
		const hasFirst = (rows: string[]) => rows.some(row => /Edit:.*a\.txt/.test(row));
		const hasLast = (rows: string[]) => rows.some(row => /Write:.*e\.txt/.test(row));
		const hasSummary = (rows: string[]) =>
			rows.some(row => row.includes("思考") && row.includes("Initializing tasks"));
		let switched = false;
		let paged = false;
		let typed = false;
		try {
			await replayCompact(fixture, "session.jsonl", async frame => {
				if (!typed && frame.phase === "text") {
					term.type(draft);
					await term.waitFor(rows => rows.some(row => row.includes(draft)));
					capture.frame("draft during reply");
					typed = true;
				}
				if (!switched && frame.phase === "start") {
					capture.frame("running");
					expect(hasSummary(term.screen())).toBe(true);
					const height = compactRows();
					const hidden = mode.hideThinkingBlock;
					term.press("alt+p");
					await term.waitFor(rows => mode.hideThinkingBlock !== hidden && hasSummary(rows));
					capture.frame("alt+p");
					for (const target of ["detailed", "concise", "clean", "compact"] as const) {
						// CSI-u distinguishes Ctrl+Shift+O from legacy Ctrl+O even without a terminal handshake.
						term.feed("\x1b[111;6u");
						await term.waitFor(
							rows =>
								mode.displayMode === target &&
								(target === "compact"
									? hasSummary(rows) && rows.some(row => row.includes("Display mode: compact"))
									: compactRows() === 0),
						);
						capture.frame(target);
					}
					expect(compactRows()).toBe(height);
					term.press("alt+p");
					await term.waitFor(rows => mode.hideThinkingBlock === hidden && hasSummary(rows));
					switched = true;
				}
				if (!paged && frame.phase === "result" && frame.name === "write" && hasLast(term.screen())) {
					capture.frame("full batch");
					term.resize(120, 26);
					const hasBatchStats = (rows: string[]) =>
						rows.some(row => /5 项变更 · 修改 4 · 写入 1 \+4\/-4（部分统计） · Ctrl\+O 展开/.test(row));
					await term.waitFor(hasBatchStats);
					const folded = term.screen();
					expect(folded.join("\n")).not.toMatch(/(?:Edit|Write):|line E2/);
					expect(folded.some(row => row.includes("主代理必跑序列"))).toBe(true);
					expect(folded.some(row => row.includes(draft))).toBe(true);
					capture.frame("batch statistics with todo and draft");
					const firstPosition = /a\.txt · 1\/5 · 1–\d+\/\d+.*PgUp\/PgDn · Esc/;
					term.press("ctrl+o");
					await term.waitFor(rows => hasFirst(rows) && rows.some(row => firstPosition.test(row)));
					term.press("pagedown");
					await term.waitFor(
						rows =>
							!hasFirst(rows) &&
							rows.some(row => /[a-e]\.txt · [1-5]\/5 · \d+–\d+\/\d+.*PgUp\/PgDn · Esc/.test(row)) &&
							!rows.some(row => firstPosition.test(row)),
					);
					capture.frame("pagedown");
					term.press("pageup");
					await term.waitFor(rows => hasFirst(rows) && rows.some(row => firstPosition.test(row)));
					capture.frame("pageup");
					term.press("escape");
					await term.waitFor(hasBatchStats);
					term.resize(160, 60);
					await term.waitFor(rows => hasFirst(rows) && hasLast(rows));
					capture.frame("restored batch");
					paged = true;
				}
				if (typed) expect(term.screen().join("\n").split(draft)).toHaveLength(2);
			});
			expect({ switched, paged, typed }).toEqual({ switched: true, paged: true, typed: true });
			capture.frame("final reply");
			expectCompleteReply(term.text());
			const finalScreen = () => term.screen().join("\n");
			expect(finalScreen()).not.toMatch(/(?:Edit|Write):/);
			expect(finalScreen()).toContain("sample.txt · Ctrl+O");
			expect(finalScreen()).not.toContain("TODO");
			expect(finalScreen()).toContain("已完成");
			expect(compactRows()).toBe(4);
			term.feed("\x1bOS");
			await term.waitFor(rows => rows.some(row => row.includes("工具 1/")));
			capture.frame("individual calls");
			term.press("pagedown");
			await term.waitFor(rows => rows.some(row => row.includes("工具 2/")));
			capture.frame("older calls");
			term.press("pageup");
			await term.waitFor(rows => rows.some(row => row.includes("工具 1/")));
			term.feed("\x1bOS");
			await term.waitFor(rows => rows.some(row => row.includes("已完成")));
			expect(finalScreen()).toContain(draft);
			term.press("ctrl+o");
			await term.waitFor(rows => rows.some(row => /Edit:|Write:/.test(row)));
			capture.frame("expanded over final reply");
			term.press("escape");
			await term.waitFor(rows => rows.some(row => row.includes("sample.txt · Ctrl+O")));
			const height = compactRows();
			await mode.renderInitialMessages({ clearTerminalHistory: true, resetCompactActivity: "session" });
			await term.settle();
			capture.frame("restored history");
			expect(finalScreen()).toContain("sample.txt · Ctrl+O");
			expect(finalScreen()).not.toMatch(/(?:Edit|Write):/);
			expectCompleteReply(term.text());
			expect(compactRows()).toBe(height);
			expect(term.screen().join("\n")).toContain(draft);
			await mode.handleClearCommand();
			await term.settle();
			capture.frame("/clear");
			expect(compactRows()).toBe(0);
			expect(term.text()).not.toContain(answer);
		} finally {
			await capture.save();
		}
	}, 30_000);
});
