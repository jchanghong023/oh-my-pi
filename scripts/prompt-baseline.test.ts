import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const command = (args: string[]) =>
	Bun.spawnSync([process.execPath, "scripts/prompt-baseline.ts", ...args], { cwd: root });

// Offline only. Use a disposable fixture, never the live capture command.
test("reports reordering separately from tool and prompt changes, even with a retry", async () => {
	const temp = await mkdtemp(path.join(os.tmpdir(), "omp-prompt-diff-"));
	try {
		const create = async (name: string, modified: boolean) => {
			const dir = path.join(temp, name);
			await Bun.write(path.join(dir, "text", "system.txt"), modified ? "Changed" : "Initial");
			const tool = (id: string, description: string) => ({
				type: "function",
				function: { name: id, description, parameters: { type: "object" } },
			});
			const tools = { read: tool("read", "Read a file"), write: tool("write", modified ? "Save" : "Edit") };
			await writeFile(path.join(dir, "tools.json"), JSON.stringify(tools));
			const body = {
				model: "beam-contributor",
				messages: [{ role: "system", content: { $text: "system.txt" } }],
				tools: (modified ? ["write", "read"] : ["read", "write"]).map($tool => ({ $tool })),
			};
			const attempts = (modified ? [403, 200] : [200]).map(status => ({ status, body }));
			const auxiliary = {
				status: 200,
				body: { model: body.model, messages: [{ role: "system", content: "label" }] },
			};
			const parent = {
				status: 200,
				body: { ...body, messages: [{ role: "system", content: "parent" }], tools: [{ $tool: "read" }] },
			};
			const child = modified ? [auxiliary, parent] : [parent, auxiliary];
			await writeFile(
				path.join(dir, "requests.json"),
				JSON.stringify({
					version: 1,
					model: "opencode-go/beam-contributor",
					endpoint: "https://opencode.ai/inference/go/v1/chat/completions",
					samples: { upstream: {}, fork: { control: attempts, child }, pi: {} },
				}),
			);
			return dir;
		};
		const original = await create("before", false);
		const changed = await create("after", true);
		const result = command(["diff", original, changed]);
		expect(result.exitCode).toBe(1);
		const report = result.stdout.toString();
		expect(report).toContain("control.0.order");
		expect(report).toContain("control.0.messages.0.content");
		expect(report).toContain("control.0.tools.write.function.description");
		expect(report).not.toContain("tools.read");
		expect(report).not.toContain("child.");
		await rm(path.join(changed, "text", "system.txt"));
		const missing = command(["diff", original, changed]);
		expect(missing.exitCode).not.toBe(0);
		expect(missing.stderr.toString()).toContain("缺少正文 system.txt");
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
});
