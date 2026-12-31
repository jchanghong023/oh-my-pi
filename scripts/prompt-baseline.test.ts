import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const command = (args: string[]) =>
	Bun.spawnSync([process.execPath, "scripts/prompt-baseline.ts", ...args], { cwd: root });

// Offline only. Use a disposable fixture, never the live capture command.
test.if(process.platform === "win32" && process.arch === "x64")(
	"capture retains verified samples when the reference is unreadable, but removes failed exports",
	async () => {
		const temp = await mkdtemp(path.join(os.tmpdir(), "omp-prompt-retention-"));
		try {
			const scripts = path.join(temp, "scripts");
			const modules = path.join(scripts, "prompt-baseline");
			const reference = path.join(temp, "prompt-baselines");
			const outputs = path.join(temp, "verify-out");
			for (const file of [
				"prompt-baseline",
				...["records", "drift", "associations", "evidence"].map(n => `prompt-baseline/${n}`),
			]) {
				await Bun.write(path.join(scripts, `${file}.ts`), Bun.file(path.join(import.meta.dir, `${file}.ts`)));
			}
			await Bun.write(
				path.join(modules, "upstream.ts"),
				`export const git = () => "", revisions = () => ({ upstream: "fixture", fork: "fixture" });
				export async function extractUpstream(root, tmp) {
					await Bun.write("source-path", tmp);
					return tmp;
				}`,
			);
			await Bun.write(
				path.join(modules, "capture.ts"),
				`import path from "node:path";
				const { samples, exit } = await Bun.file("worker.json").json();
				await Bun.write(path.join(process.argv.at(-1), "samples.json"), JSON.stringify(samples));
				process.exitCode = exit;`,
			);
			const capture = async (content: unknown, save = false, exit = 0) => {
				const body = { model: "beam-contributor", messages: [{ role: "system", content }] };
				const samples = { upstream: {}, fork: { baseline: [{ status: 200, body }] }, pi: {} };
				await writeFile(path.join(temp, "worker.json"), JSON.stringify({ samples, exit }));
				const args = ["capture", "--model", "opencode-go/beam-contributor"];
				if (save) args.push("--save");
				const run = Bun.spawnSync([process.execPath, "scripts/prompt-baseline.ts", ...args], { cwd: temp });
				expect(existsSync(await Bun.file(path.join(temp, "source-path")).text())).toBe(false);
				return run;
			};
			const text = "system ".repeat(50);
			expect((await capture({ $text: "missing.txt" })).stderr.toString()).toContain("缺少正文 missing.txt");
			expect(await readdir(outputs)).toEqual([]);
			const partial = await capture(text, true, 1);
			expect(partial.exitCode).toBe(1);
			expect(existsSync(reference)).toBe(false);
			expect(partial.stderr.toString()).toContain(path.join(outputs, (await readdir(outputs))[0]));
			expect((await capture(text, true)).exitCode).toBe(0);
			expect((await capture("replacement", true)).stderr.toString()).toContain("拒绝覆盖");
			const normal = await capture(text);
			expect(normal.exitCode).toBe(0);
			expect(normal.stdout.toString()).toContain("fork：0 处请求变化");
			const original = normal.stdout.toString().split("脱敏基线：")[1].split("\n")[0].trim();
			const folder = path.join(reference, "text");
			await rm(path.join(folder, (await readdir(folder))[0]));
			const failed = await capture(text);
			expect(failed.exitCode).not.toBe(0);
			expect(failed.stderr.toString()).toContain("缺少正文");
			const retained = failed.stdout.toString().split("脱敏基线：")[1].trim();
			expect(retained).not.toBe(original);
			expect(command(["diff", original, retained]).exitCode).toBe(0);
		} finally {
			await rm(temp, { recursive: true, force: true });
		}
	},
);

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
