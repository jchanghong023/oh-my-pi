import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { submit, terminal } from "../helpers/terminal";
import { runtimeProvider, startDaemon, toolCall } from "./state-provider";

async function session(t: Context, respond: Parameters<typeof runtimeProvider>[1]) {
	const answer: typeof respond = chat => {
		// Label and housekeeping requests can quote the same assignment as
		// the actual worker. Only a worker turn should enter the test gate.
		const text = JSON.stringify(chat.messages);
		if (text.includes("Label the delegated work in the next user message")) {
			return "<title>Check shared capacity</title>";
		}
		if (text.includes("Ephemeral side-channel turn; reuses current conversation context.")) {
			return "Fixture housekeeping.";
		}
		return respond(chat);
	};
	const fixture = await runtimeProvider(t, answer, {
		async: { maxJobs: 2, widgets: false },
		task: {
			maxConcurrency: 2,
			completionProbe: false,
			crossInstance: false,
			workerThreads: 0,
			isolation: { enabled: false },
			agentModelOverrides: { task: "runtime-local/runtime-fixture" },
		},
	});
	await startDaemon(t, fixture.env);
	const ui = await terminal(t, [...fixture.args, "--tools", "eval,task,bash,wait", "--no-session"], {
		env: fixture.env,
		cols: 150,
	});
	await ui.wait("Runtime Fixture");
	return ui;
}

export default [
	test("调高并发后已接纳的 Eval 助手等待 Bash 释放共享名额", async (t: Context) => {
		const gate = Promise.withResolvers<string>();
		t.defer(() => gate.resolve("Worker done"));
		const starts: string[] = [];
		const ui = await session(t, chat => {
			const user = JSON.stringify(chat.messages.filter(message => message.role === "user").at(-1)?.content) ?? "";
			const worker = user.match(/SLOT-WORKER-[AB]/)?.[0];
			if (worker) {
				starts.push(worker);
				return gate.promise;
			}
			if (!user.includes("RUN-SLOT-QUEUE")) return "Ready";
			if (chat.messages.some(message => message.tool_call_id === "hold-slot")) return "Released";
			if (chat.messages.some(message => message.tool_call_id === "queue-pair")) {
				return [
					toolCall("hold-slot", "bash", {
						command: "echo ready > holding; until test -e release; do sleep 0.05; done",
						timeout: 20,
					}),
				];
			}
			return [
				toolCall("queue-pair", "eval", {
					language: "js",
					code: `for (const suffix of ['A','B']) await agent('SLOT-WORKER-' + suffix, { agent: 'task' });`,
				}),
			];
		});
		await submit(ui, "/maxconcurrency 1");
		await ui.wait("Max concurrent tasks: 1");
		await submit(ui, "RUN-SLOT-QUEUE");
		await t.wait(() => Bun.file(path.join(t.cwd, "holding")).exists(), "Bash 已占用共享名额");
		await t.wait(() => starts.length === 1, "首个助手已启动");
		t.equal(starts, ["SLOT-WORKER-A"]);
		await submit(ui, "/maxconcurrency 2");
		await ui.wait("Max concurrent tasks: 2");
		t.equal(starts, ["SLOT-WORKER-A"]);
		await submit(ui, "/maxconcurrency 1");
		await ui.wait("Max concurrent tasks: 1");
		await Bun.write(path.join(t.cwd, "release"), "go");
		await ui.wait("Released");
		t.equal(starts, ["SLOT-WORKER-A"]);
		await submit(ui, "/maxconcurrency 2");
		await ui.wait("Max concurrent tasks: 2");
		await t.wait(() => starts.length === 2, "首个助手仍运行时第二个助手获得释放的名额");
		t.equal(starts, ["SLOT-WORKER-A", "SLOT-WORKER-B"]);
		gate.resolve("Worker done");
	}),
	test("复用工作池调高并发立即补位，部分失败按失败交付并保留成功项", async (t: Context) => {
		const first = Promise.withResolvers<void>();
		const second = Promise.withResolvers<void>();
		t.defer(() => {
			first.resolve();
			second.resolve();
		});
		const starts = new Set<string>();
		let delivered: string | undefined;
		const ui = await session(t, async chat => {
			const user = JSON.stringify(chat.messages.filter(message => message.role === "user").at(-1)?.content) ?? "";
			const worker = user.includes("<workpool ") && user.match(/POOL-ITEM-[ABC]/)?.[0];
			if (worker) {
				starts.add(worker);
				if (worker === "POOL-ITEM-A") await first.promise;
				if (worker === "POOL-ITEM-B") await second.promise;
				const result = worker === "POOL-ITEM-C" ? { error: "review unavailable" } : { data: worker };
				return [toolCall(`yield-${worker}`, "yield", { key: 1, ...result })];
			}
			const history = JSON.stringify(chat.messages);
			if (
				history.includes("Pool `resize` failed") &&
				history.includes("resize#1] completed") &&
				history.includes("resize#3] failed")
			) {
				delivered = history;
			}
			if (
				!user.includes("RUN-POOL-RESIZE") ||
				chat.messages.some(message => message.tool_call_id === "start-pool")
			) {
				return "Ready";
			}
			// The real Eval kernel exposes pool snapshots, not change events.
			return [
				toolCall("start-pool", "eval", {
					language: "js",
					timeout: 20,
					code: `const pool = await workpool('task', { name: 'resize', freshAgents: false });
await pool.push('POOL-ITEM-A', 'POOL-ITEM-B');
while (!(await pool.status()).agents.some(agent => agent.state === 'idle')) await Bun.sleep(20);
await pool.push('POOL-ITEM-C');
while (!(await pool.status()).agents.some(agent => agent.state === 'idle' && agent.queued === 1)) await Bun.sleep(20);
await write('pending', 'queued');`,
				}),
			];
		});
		await submit(ui, "RUN-POOL-RESIZE");
		await t.wait(() => starts.size === 2, "两名工作者均已启动");
		await submit(ui, "/maxconcurrency 1");
		await ui.wait("Max concurrent tasks: 1");
		first.resolve();
		await t.wait(() => Bun.file(path.join(t.cwd, "pending")).exists(), "新工作已分配给空闲工作者");
		await submit(ui, "/maxconcurrency 2");
		await ui.wait("Max concurrent tasks: 2");
		await t.wait(() => starts.has("POOL-ITEM-C"), "不等第二名工作者结束即开始复用");
		t.equal([...starts].sort(), ["POOL-ITEM-A", "POOL-ITEM-B", "POOL-ITEM-C"]);
		second.resolve();
		await t.wait(() => delivered !== undefined, "主会话收到带有成功和失败分项的失败汇总");
		t.check(
			delivered?.includes("resize#2] completed") && delivered.includes("review unavailable"),
			"失败汇总保留第二项成功状态与第三项失败原因",
			delivered,
		);
	}),
];
