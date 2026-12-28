import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { Context } from "../helpers/suite";

export async function runSessionSdk(t: Context, script: string, args: string[] = []) {
	const entry = pathToFileURL(path.join(t.root, "packages/coding-agent/src/index.ts")).href;
	const utils = pathToFileURL(path.join(t.root, "packages/utils/src/dirs.ts")).href;
	const result = await t.run([
		process.execPath,
		"-e",
		`import { AgentRegistry, createAgentSession, FileSessionStorage, SessionManager, Settings, SqlSessionStorage } from ${JSON.stringify(entry)};
		import { SQL } from "bun";
		import { getSessionsDir } from ${JSON.stringify(utils)};
		import * as path from "node:path";
		import { mkdir } from "node:fs/promises";
		${script}`,
		"--",
		...args,
	]);
	t.check(result.code === 0, "SDK 宿主正常退出", result);
	return result.stdout;
}

export async function seedSession(t: Context, content: string, bucket = "") {
	const stdout = await runSessionSdk(
		t,
		`const [bucket, content] = process.argv.slice(-2);
		const manager = SessionManager.create(process.cwd(), bucket || undefined);
		try {
			if (content === "") manager.appendModeChange("vibe", { workModeId: "team", previousTools: ["read"] });
			else manager.appendMessage({ role: "user", content, timestamp: Date.now() });
			await manager.ensureOnDisk();
			await manager.flush();
			console.log(JSON.stringify({ id: manager.getSessionId(), file: manager.getSessionFile() }));
		} finally { await manager.close(); }`,
		[bucket, content],
	);
	return JSON.parse(stdout) as { id: string; file: string };
}
