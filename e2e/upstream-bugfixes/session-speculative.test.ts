import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { chatText, chatTool, loopbackModel, MODEL, type Choice } from "./session-loopback-model";
import { runSessionSdk } from "./session-sdk";

export default [
	test("中止未完的推测派工仅丢弃实际启动的新实例，旧同名代理仍可继续对话", async (t: Context) => {
		const agent = path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent");
		await Bun.write(
			path.join(agent, "config.yml"),
			"models:\n  offline: true\ntools:\n  approvalMode: yolo\ntask:\n  speculativeLaunch: true\nmcp:\n  shared: false\n",
		);
		await Bun.write(
			path.join(agent, "agents", "spec-fixture.md"),
			`---
name: spec-fixture
description: Local speculative launch fixture
model: ${MODEL}
blocking: true
tools: []
memory: false
---
Use this unique worker fixture instruction to identify a genuine worker request.
`,
		);
		const started = path.join(t.dir, "speculative-child-started");
		const release = Promise.withResolvers<void>();
		const observed: string[] = [];
		await loopbackModel(t, t.profile, async body => {
			const user = JSON.stringify(body.messages.filter(message => message.role === "user"));
			const child = body.messages.some(
				message =>
					message.role === "system" &&
					JSON.stringify(message.content).includes("unique worker fixture instruction"),
			);
			if (child && user.includes("discard-at-cancel")) {
				observed.push("speculative");
				await Bun.write(started, "request reached local model");
				await release.promise;
				return chatText("Discarded output must never be delivered");
			}
			if (child && user.includes("use-original-again")) {
				observed.push(
					user.includes("original-child-first-turn") ? "original-with-history" : "original-without-history",
				);
				return chatText("Original child continued");
			}
			if (child) return chatText("Original child completed");
			if (body.messages.some(message => message.role === "tool")) return chatText("Parent has settled");
			if (user.includes("create-original")) {
				return chatTool(
					"task",
					{
						context: "Original parent",
						tasks: [
							{
								name: "Worker",
								agent: "spec-fixture",
								task: "original-child-first-turn",
								solutionSpace: "Reply locally",
							},
						],
					},
					"call_original",
				);
			}
			if (user.includes("create-speculative")) {
				return (async function* (): AsyncGenerator<Choice> {
					const item = JSON.stringify({
						name: "Worker",
						agent: "spec-fixture",
						task: "discard-at-cancel",
						solutionSpace: "Reply locally",
					});
					yield {
						delta: {
							role: "assistant",
							tool_calls: [
								{
									index: 0,
									id: "call_speculative",
									type: "function",
									function: {
										name: "task",
										arguments: `{"context":"Second parent","tasks":[${item},`,
									},
								},
							],
						},
						finish_reason: null,
					};
					// Never finish the tool call before the real SDK caller cancels it.
					await release.promise;
				})();
			}
			return chatText("Unexpected request");
		});
		t.defer(() => release.resolve());
		const stdout = await runSessionSdk(
			t,
			`
			const registry = AgentRegistry.global();
			const [marker] = process.argv.slice(-1);
			const open = async agentId => (await createAgentSession({
				agentId, modelPattern: ${JSON.stringify(MODEL)}, enableMCP: false, toolNames: ["task"],
				sessionManager: SessionManager.inMemory(process.cwd()),
			})).session;
			const a = await open("SpecParentA");
			const b = await open("SpecParentB");
			try {
				await a.prompt("create-original");
				await a.waitForIdle();
				const original = registry.get("Worker");
				const handle = original?.session;
				if (!handle) throw new Error("Expected original worker to remain available");
				const pending = b.prompt("create-speculative");
				try {
					const deadline = Date.now() + 8000;
					while (!await Bun.file(marker).exists() && Date.now() < deadline) await Bun.sleep(20);
					if (!await Bun.file(marker).exists()) throw new Error("Speculative worker never reached the model");
					if (!registry.get("Worker-2")?.session) throw new Error("Expected the speculative worker to be registered separately");
				} finally {
					await b.abort();
					await Promise.allSettled([pending]);
				}
				const deadline = Date.now() + 4000;
				while (registry.get("Worker-2")?.session && Date.now() < deadline) await Bun.sleep(20);
				const kept = registry.get("Worker") === original && original.session === handle;
				const discarded = !registry.get("Worker-2")?.session;
				await handle.prompt("use-original-again");
				console.log(JSON.stringify({ kept, discarded }));
			} finally {
				await Promise.all([a.dispose(), b.dispose()]);
			}`,
			[started],
		);
		t.equal(JSON.parse(stdout.trim().split("\n").at(-1)!), { kept: true, discarded: true });
		t.equal(observed, ["speculative", "original-with-history"]);
	}),
];
