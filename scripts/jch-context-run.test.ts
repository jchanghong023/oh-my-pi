import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { recoverContextPair } from "./jch-context-run";

const task = "Read the number";
const model = "opencode-go/free";

test("only two complete, matching archives recover an interrupted pair without launching sessions", async () => {
	await using dir = await TempDir.create("omp-context-archive-");
	const input = {
		task,
		mode: "mode" as const,
		files: { "number.txt": "42" },
		score: { expected: { "number.txt": "42" } },
	};
	await Bun.write(
		dir.join("preflight.json"),
		JSON.stringify({
			directory: dir.path(),
			model,
			mode: input.mode,
			preflight: { ok: true },
			notes: [],
			phases: [],
		}),
	);
	for (const label of ["baseline", "candidate"]) {
		const journalFile = `run_${label}.jsonl`;
		await Bun.write(dir.join(label, "project", "number.txt"), "42");
		await Bun.write(
			dir.join(label, "exit.json"),
			JSON.stringify({ id: label, command: ["omp", "--", task], elapsedMs: 17, exitCode: 0, journalFile }),
		);
		const records = [
			{ type: "session", id: label },
			{ type: "model_change", model, resolvedModelIsFallback: false },
			{ type: "message", message: { role: "user", content: task } },
			{
				type: "message",
				message: {
					role: "assistant",
					provider: "opencode-go",
					model: "free",
					stopReason: "stop",
					content: [{ type: "text", text: "42" }],
				},
			},
		];
		await Bun.write(
			dir.join(label, "sessions", journalFile),
			`${records.map(row => JSON.stringify(row)).join("\n")}\n`,
		);
		if (label === "baseline") expect(await recoverContextPair(input, dir.path())).toBeNull();
	}
	const pair = await recoverContextPair(input, dir.path());
	expect(pair?.status).toBe("ready");
	expect(pair?.baseline?.evidence?.finalAnswer).toBe("42");
	expect(pair?.candidate?.score?.fidelity).toBe(true);
	expect(await recoverContextPair({ ...input, task: "Other" }, dir.path())).toBeNull();
	await fs.writeFile(dir.join("candidate", "sessions", "run_candidate.jsonl"), "{}");
	expect(await recoverContextPair(input, dir.path())).toBeNull();
});

test("request measurement never replaces an unobservable Responses turn with an SSE replay or a later turn", async () => {
	const preload = path.join(import.meta.dir, "jch-context-request.ts");
	const chat = JSON.stringify({ tools: [], messages: [{ role: "user", content: "测试" }] });
	const replay = JSON.stringify({ tools: [], input: [], stream: true });
	for (const first of [chat, replay]) {
		await using dir = await TempDir.create("omp-context-request-");
		const script = dir.join("fixture.ts");
		await Bun.write(
			script,
			`for(const body of ${JSON.stringify([first, chat])}) await fetch('data:text/plain,ok',{method:'POST',body});`,
		);
		const child = Bun.spawn([process.execPath, "--preload", preload, script, "--session-dir", dir.path()], {
			stderr: "inherit",
		});
		expect(await child.exited).toBe(0);
		const record = Bun.file(dir.join("first-request.bytes"));
		if (first === chat) expect(await record.text()).toBe(String(Buffer.byteLength(chat)));
		else expect(await record.exists()).toBe(false);
	}
});
