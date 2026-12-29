import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { chatText, chatTool, loopbackModel, MODEL } from "./session-loopback-model";
import { runSessionSdk, seedSession } from "./session-sdk";

export default [
	test("Windows 下嵌套代理避开仅大小写不同的名字，另一个父代理保留独立命名及日志", async (t: Context) => {
		const agent = path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent");
		await Bun.write(
			path.join(agent, "config.yml"),
			"models:\n  offline: true\nmcp:\n  shared: false\ntask:\n  maxRecursionDepth: 2\n",
		);
		for (const [name, tools] of [
			["nest-branch", "[task]"],
			["nest-leaf", "[]"],
		]) {
			await Bun.write(
				path.join(agent, "agents", `${name}.md`),
				`---
name: ${name}
description: Exercise the ${name} naming fixture
model: ${MODEL}
blocking: true
tools: ${tools}
memory: false
---
Use the local ${name} fixture; do not write files.
`,
			);
		}
		await loopbackModel(t, t.profile, body => {
			const lastUser = body.messages.findLastIndex(message => message.role === "user");
			const brief = JSON.stringify(body.messages[lastUser]?.content);
			if (body.messages.slice(lastUser + 1).some(message => message.role === "tool"))
				return chatText("Nested tasks settled");
			const leaf = brief?.match(/nested-leaf:(Parent|Other):(upper|lower)/);
			if (leaf) return chatText(`NESTED-COMPLETE-${leaf[1]}-${leaf[2]}`);
			const branch = brief?.match(/nested-branch:(Parent|Other)/)?.[1];
			if (branch) {
				const names = branch === "Parent" ? ["Worker", "worker"] : ["Worker"];
				return chatTool(
					"task",
					{
						context: "Independent nested tasks",
						tasks: names.map((name, index) => ({
							name,
							agent: "nest-leaf",
							task: `nested-leaf:${branch}:${index === 0 ? "upper" : "lower"}`,
							solutionSpace: "Return local marker",
						})),
					},
					`call_${branch}`,
				);
			}
			if (brief?.includes("seed nested identities"))
				return chatTool(
					"task",
					{
						context: "Create nested identities",
						tasks: ["Parent", "Other"].map(name => ({
							name,
							agent: "nest-branch",
							task: `nested-branch:${name}`,
							solutionSpace: "Delegate independent fixture workers",
						})),
					},
					"call_nested",
				);
			return chatText("Unrelated request settled");
		});
		const original = await seedSession(t, "Original conversation");
		const stdout = await runSessionSdk(
			t,
			`
			const cwd = process.cwd();
			const options = { cwd, enableMCP: false, toolNames: ["task"], modelPattern: ${JSON.stringify(MODEL)}, bindProcessState: false };
			const file = process.argv.at(-1);
			const { session: previous } = await createAgentSession({ ...options, sessionManager: await SessionManager.open(file) });
			if (!await previous.newSession()) throw new Error("Session switch cancelled");
			const { session } = await createAgentSession({ ...options, sessionManager: await SessionManager.open(file) });
			try {
				await session.prompt("seed nested identities");
				await session.waitForIdle();
				await previous.dispose();
				const refs = AgentRegistry.global().list().filter(ref => ref.id.includes("."));
				const rows = await Promise.all(refs.map(async ref => ({
					id: ref.id, parent: ref.parentId,
					text: ref.sessionFile ? await Bun.file(ref.sessionFile).text() : "",
				})));
				console.log(JSON.stringify({ rows, id: session.sessionId }));
			} finally {
				if (!previous.isDisposed) await previous.dispose();
				await session.dispose();
			}
			if (AgentRegistry.global().list().some(ref => ref.id.includes("."))) throw new Error("Nested workers leaked");
		`,
			[original.file],
		);
		const { rows, id } = JSON.parse(stdout.trim().split("\n").at(-1)!) as {
			rows: { id: string; parent: string; text: string }[];
			id: string;
		};
		t.equal(id, original.id);
		const expected = [
			{ id: "Other.Worker", parent: "Other", marker: "NESTED-COMPLETE-Other-upper" },
			{ id: "Parent.Worker", parent: "Parent", marker: "NESTED-COMPLETE-Parent-upper" },
			{ id: "Parent.worker-2", parent: "Parent", marker: "NESTED-COMPLETE-Parent-lower" },
		];
		t.equal(
			rows.map(row => row.id).sort(),
			expected.map(item => item.id),
		);
		for (const item of expected) {
			const row = rows.find(row => row.id === item.id);
			t.equal(row?.parent, item.parent);
			t.equal([...new Set(row?.text.match(/NESTED-COMPLETE-(?:Other|Parent)-(?:upper|lower)/g))], [item.marker]);
		}
	}),
];
