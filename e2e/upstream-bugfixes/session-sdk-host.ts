import * as fs from "node:fs/promises";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { MODEL } from "./session-loopback-model";

if (import.meta.main) {
	const count = Number(process.argv[2]);
	const sessions = [];
	const registry = AgentRegistry.global();
	try {
		for (let index = 0; index < count; index++) {
			const cwd = path.join(process.cwd(), `parent-${index}`);
			await fs.mkdir(cwd);
			const { session } = await createAgentSession({
				cwd,
				agentId: `SdkParent${index}`,
				modelPattern: MODEL,
				toolNames: ["task"],
				enableMCP: false,
				sessionManager: SessionManager.inMemory(cwd),
			});
			sessions.push(session);
		}
		await Promise.all(
			sessions.map(async (session, index) => {
				await session.prompt(`session-parent:${index}`);
				await session.waitForIdle();
			}),
		);
		const workers = registry.list().filter(ref => ref.id === "Installer" || /^Installer-\d+$/.test(ref.id));
		const before = workers.map(ref => ({ id: ref.id, parent: ref.parentId, status: ref.status }));
		const ownResults = sessions.map((session, index) => {
			const toolResults = session.messages.filter(message => message.role === "toolResult");
			return {
				ok: toolResults.some(
					message => !message.isError && JSON.stringify(message.content).includes(`worker-reply-${index}-end`),
				),
				others: toolResults.some(message =>
					[...JSON.stringify(message.content).matchAll(/worker-reply-(\d+)-end/g)].some(
						match => Number(match[1]) !== index,
					),
				),
			};
		});
		await sessions[0]!.dispose();
		const survivors = workers
			.filter(ref => registry.get(ref.id) === ref)
			.map(ref => ref.parentId)
			.sort();
		await Promise.all(sessions.slice(1).map(session => session.dispose()));
		const after = workers.filter(ref => registry.get(ref.id) !== undefined).map(ref => ref.id);
		console.log(JSON.stringify({ before, ownResults, survivors, after }));
	} finally {
		await Promise.all(sessions.map(session => session.dispose()));
	}
}
