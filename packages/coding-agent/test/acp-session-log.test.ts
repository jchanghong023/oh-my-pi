import { expect, it } from "bun:test";
import * as path from "node:path";
import { getRuntimeLogSessionFile, registerLogSink, warn, withRuntimeLogSessionFile } from "@oh-my-pi/pi-utils/logger";
import { withAcpSessionLog } from "../src/modes/acp/session-log";
import type { SessionManager } from "../src/session/session-manager";

const outer = path.resolve("profile", "foreground.jsonl");
const initial = path.resolve("project", "previous.jsonl");
const current = path.resolve("project", "current.jsonl");

it.each([
	["intranet", "1", current],
	["ordinary", undefined, outer],
] as const)("ACP runtime log session follows the correct transcript in %s mode", async (_mode, offline, expected) => {
	const previous = process.env.OMP_OFFLINE;
	const owners: unknown[] = [];
	const dispose = registerLogSink(event => {
		if (event.message === "ACP cleanup timeout probe") owners.push(event.context?.sessionId);
	});
	if (offline === undefined) delete process.env.OMP_OFFLINE;
	else process.env.OMP_OFFLINE = offline;
	try {
		let transcript = initial;
		const manager = {
			getCustomRuntimeLogSessionFile: () => transcript,
			getSessionId: () => path.basename(transcript, ".jsonl"),
		} as SessionManager;
		await withRuntimeLogSessionFile(
			() => outer,
			async () => {
				const pending = withAcpSessionLog(manager, async () => {
					await Promise.resolve();
					warn("ACP cleanup timeout probe", { acpSessionId: "protocol-id" });
					return getRuntimeLogSessionFile();
				});
				transcript = current;
				expect(await pending).toBe(expected);
				expect(owners).toEqual(["current"]);
				expect(getRuntimeLogSessionFile()).toBe(outer);
			},
		);
	} finally {
		dispose();
		if (previous === undefined) delete process.env.OMP_OFFLINE;
		else process.env.OMP_OFFLINE = previous;
	}
});
