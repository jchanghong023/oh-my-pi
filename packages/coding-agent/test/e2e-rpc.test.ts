import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { modelBlocked } from "../../../e2e/helpers/model";
import { rpc } from "../../../e2e/helpers/rpc";

// A response after each batch acts as a read barrier on the same stdout pipe.
const peer = `
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
	const { id, frames } = JSON.parse(line);
	for (const frame of frames) console.log(JSON.stringify(frame));
	console.log(JSON.stringify({ type: "response", id, success: true }));
}`;

const start = { type: "agent_start" };
const settled = { type: "session_settled" };
function assistant(errorMessage?: string) {
	return {
		type: "message_end",
		message: {
			role: "assistant",
			provider: "opencode-go",
			model: "free",
			stopReason: errorMessage ? "error" : "stop",
			errorMessage,
		},
	};
}
const limited = assistant("HTTP 429: Too many requests");

async function blockedAfter(...batches: object[][]) {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-diagnostics-"));
	const captures = new Map<string, string>();
	const cleanup: Array<() => void | Promise<void>> = [];
	try {
		const client = await rpc({
			cwd,
			env: { HOME: cwd, USERPROFILE: cwd },
			signal: AbortSignal.timeout(5_000),
			cliArgs: () => [process.execPath, "-e", peer],
			capture(label, value) {
				captures.set(label, value);
			},
			defer(fn) {
				cleanup.push(fn);
			},
		});
		const results: boolean[] = [];
		for (const frames of batches) {
			await client.send({ frames });
			results.push(modelBlocked([...captures.values()].join("\n")));
		}
		await client.close();
		return results;
	} finally {
		for (const fn of cleanup.reverse()) await fn();
		await fs.rm(cwd, { recursive: true, force: true });
	}
}

describe("RPC diagnostics for failed acceptance cases", () => {
	test("exhausted free candidates block only once the session settles", async () => {
		expect(await blockedAfter([start, assistant("No eligible free candidates")], [settled])).toEqual([false, true]);
	});

	test("a successful retry in the same turn supersedes HTTP 429", async () => {
		expect(await blockedAfter([start, limited, assistant(), settled])).toEqual([false]);
	});

	test("a later successful prompt clears a settled rate limit", async () => {
		expect(await blockedAfter([start, limited, settled], [start, assistant(), settled])).toEqual([true, false]);
	});

	test("an ordinary assistant error remains a case failure", async () => {
		expect(await blockedAfter([start, assistant("Invalid tool arguments"), settled])).toEqual([false]);
	});
});
