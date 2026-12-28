import * as path from "node:path";
import { ClientSideConnection, ndJsonStream, type SessionNotification } from "@oh-my-pi/pi-utils/acp";
import type { Context } from "../helpers/suite";

export async function acp(t: Context, args: string[] = []) {
	const config = path.join(t.dir, "session-acp.yml");
	await Bun.write(config, "models:\n  offline: true\nmcp:\n  shared: false\n  startupTimeoutMs: 0\n");
	const proc = Bun.spawn(t.cliArgs(["acp", "--config", config, ...args]), {
		cwd: t.cwd,
		env: t.env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		signal: t.signal,
	});
	const stderr = new Response(proc.stderr).text();
	t.defer(async () => {
		if (proc.exitCode === null) proc.stdin.end();
		await proc.exited;
		t.capture("ACP stderr", await stderr);
	});
	const input = new WritableStream<Uint8Array>({
		write(chunk) {
			proc.stdin.write(chunk);
			proc.stdin.flush();
		},
	});
	const updates: SessionNotification[] = [];
	const client = new ClientSideConnection(
		() => ({
			requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
			sessionUpdate: async update => {
				updates.push(update);
			},
		}),
		ndJsonStream(input, proc.stdout),
	);
	await client.initialize({ protocolVersion: 1, clientCapabilities: {} });
	return { client, updates };
}
