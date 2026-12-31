import * as path from "node:path";
import { submit, terminal, type TerminalContext } from "../../e2e/helpers/terminal";

export const modePrompt = "请不要执行工具，只用一句话说明当前工作模式的用途。";

export type Mode = "vibe" | "team" | "requirements" | "solution";
export async function captureMode(t: TerminalContext, mode: Mode): Promise<void> {
	const ui = await terminal(t, [], { cols: 160 });
	try {
		await ui.wait(/π-debug[12]|⬢\s+\S|opencode-go|OpenCode Go/i, 30_000);
		await submit(ui, `/${mode}`);
		const label = mode === "vibe" ? "Vibe" : `/${mode}`;
		const notice = mode === "team" ? "Vibe" : label;
		await ui.wait(new RegExp(`\\u{1F465}\\s*${label}\\b|${notice} mode enabled`, "u"), 10_000);
		await submit(ui, modePrompt);

		const logs = new Bun.Glob("rr-session-*.res.log");
		await t.wait(
			async () => {
				for await (const name of logs.scan(t.cwd)) {
					// Only the HTTP status prefix, never response headers or content.
					const status = await Bun.file(path.join(t.cwd, name)).slice(0, 9).text();
					if (/^HTTP 200\s$/.test(status)) return true;
				}
				return false;
			},
			`/${mode} 首次对话收到 HTTP 200`,
			120_000,
		);
	} finally {
		await ui.close();
	}
}
