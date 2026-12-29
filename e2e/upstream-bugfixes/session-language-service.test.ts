import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "../helpers/suite";
import { runSessionSdk } from "./session-sdk";

export default [
	test("同一 SDK 会话中重新启用语言服务时刷新状态，关闭延迟启动才开始握手", async t => {
		const marker = path.join(t.dir, "lsp-started");
		const fixture = path.join(t.root, "packages/coding-agent/test/fixtures/fake-lsp-server.ts");
		const preload = path.join(t.dir, "record-lsp-launch.ts");
		// The server is a separate process; synchronize its handshake through files, not a fixed startup delay.
		await Bun.write(
			preload,
			`
			const marker = ${JSON.stringify(marker)};
			await Bun.write(marker, "started");
			const deadline = Date.now() + 6000;
			while (!await Bun.file(marker + ".continue").exists() && Date.now() < deadline) await Bun.sleep(10);
		`,
		);
		await Bun.write(path.join(t.cwd, "project.sessionfixture"), "");
		await Bun.write(
			path.join(t.cwd, ".omp", "lsp.json"),
			JSON.stringify({
				servers: {
					"session-fixture": {
						command: process.execPath,
						args: ["--preload", preload, fixture],
						fileTypes: [".sessionfixture"],
						rootMarkers: ["project.sessionfixture"],
					},
				},
			}),
		);
		const agent = path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent");
		const teardown = pathToFileURL(path.join(t.root, "packages/utils/src/postmortem.ts")).href;
		const stdout = await runSessionSdk(
			t,
			`
			import { quit } from ${JSON.stringify(teardown)};
			const [agentDir, marker] = process.argv.slice(-2);
			const cwd = process.cwd();
			const config = path.join(agentDir, "config.yml");
			async function setLsp(enabled, lazy) {
				await Bun.write(config, "models:\\n  offline: true\\nlsp:\\n  shared: false\\n  enabled: " + enabled + "\\n  lazy: " + lazy + "\\n");
			}
			await setLsp(false, true);
			const settings = await Settings.init({ cwd, agentDir });
			const { session, lspServers, eventBus } = await createAgentSession({ cwd, agentDir, settings, hasUI: true, enableMCP: false, enableLsp: true, sessionManager: SessionManager.inMemory(cwd) });
			const events = [];
			eventBus.on("lsp:startup", event => events.push(event.type));
			function state() { return lspServers?.find(server => server.name === "session-fixture")?.status ?? null; }
			// The SDK exposes startup status as a live snapshot, not a readiness event.
			async function waitFor(wanted) {
				const deadline = Date.now() + 6000;
				while (state() !== wanted && Date.now() < deadline) await Bun.sleep(20);
				return state();
			}
			try {
				const disabled = state();
				await setLsp(true, true);
				await settings.reloadFromDisk();
				const enabled = await waitFor("available");
				const other = path.join(agentDir, "other-project");
				await mkdir(other, { recursive: true });
				await session.moveSession(other, other);
				await session.refreshProjectScope();
				const moved = state();
				await session.moveSession(cwd, cwd);
				await session.refreshProjectScope();
				const returned = state();
				const eager = await Bun.file(marker).exists();
				await setLsp(true, false);
				await settings.reloadFromDisk();
				const deadline = Date.now() + 6000;
				while (!await Bun.file(marker).exists() && Date.now() < deadline) await Bun.sleep(10);
				if (!await Bun.file(marker).exists()) throw new Error("Language server did not start");
				const pending = state();
				await setLsp(false, false);
				await settings.reloadFromDisk();
				const stopped = state();
				await setLsp(true, true);
				await settings.reloadFromDisk();
				const restarted = state();
				await setLsp(true, false);
				await settings.reloadFromDisk();
				await Bun.write(marker + ".continue", "go");
				const warmed = await waitFor("ready");
				await setLsp(false, false);
				await settings.reloadFromDisk();
				console.log(JSON.stringify({ disabled, enabled, moved, returned, eager, pending, stopped, restarted, warmed, events, final: state() }));
			} finally {
				await session.dispose();
			}
			await quit(0);`,
			[agent, marker],
		);
		t.equal(JSON.parse(stdout.trim().split("\n").at(-1)!), {
			disabled: null,
			enabled: "available",
			moved: null,
			returned: "available",
			eager: false,
			pending: "connecting",
			stopped: null,
			restarted: "available",
			warmed: "ready",
			events: ["completed"],
			final: null,
		});
	}),
];
