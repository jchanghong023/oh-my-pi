import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { invokeTool, localModel, modelText, openEditor, submit } from "./fixture";

interface Stream {
	response: Response;
	publish(tokens: number): void;
	finish(tokens: number): void;
}

function workerStream(model: string): Stream {
	let writer: ReadableStreamDefaultController<string>;
	const send = (tokens: number, final = false) =>
		writer.enqueue(
			`data: ${JSON.stringify({
				id: "worker-rate-fixture",
				object: "chat.completion.chunk",
				model,
				created: 1,
				choices: [
					{
						index: 0,
						delta: { role: "assistant", content: ` Worker sample ${tokens}.` },
						finish_reason: final ? "stop" : null,
					},
				],
				usage: { prompt_tokens: 50, completion_tokens: tokens, total_tokens: tokens + 50 },
			})}\n\n`,
		);
	return {
		response: new Response(
			new ReadableStream<string>({
				start(controller) {
					writer = controller;
					send(0);
				},
			}),
			{ headers: { "content-type": "text/event-stream" } },
		),
		publish(tokens) {
			send(tokens);
		},
		finish(tokens) {
			send(tokens, true);
			writer.enqueue("data: [DONE]\n\n");
			writer.close();
		},
	};
}

function footerRate(screen: string): number {
	const model = screen.split("\n").findLast(row => row.includes("Plain Fixture"));
	return Number(model?.match(/(\d+(?:\.\d+)?) tok\/s/)?.[1] ?? 0);
}

export default [
	test("普通主会话底栏实时汇总两个任务子代理，较慢子代理也增加速率，停止后移除", async (t: Context) => {
		const initial = "Start both acceptance rate workers.";
		const dispatched = "Both acceptance rate workers dispatched.";
		const specs = ["Worker A isolated rate sample.", "Worker B isolated rate sample."];
		const streams = new Map<string, Stream>();
		const agent = await localModel(t, ({ model, messages }) => {
			const allText = messages.map(message => modelText(message.content)).join("\n");
			if (allText.includes("Label the delegated work in the next user message"))
				return { content: "<title>Rate Fixture Worker</title>" };
			if (allText.includes("Ephemeral side-channel turn; reuses current conversation context."))
				return { content: "Fixture housekeeping." };
			const users = messages.filter(message => message.role === "user").map(message => modelText(message.content));
			const assigned = specs.find(spec => users.some(user => user.includes(spec)));
			if (assigned && !streams.has(assigned)) {
				const stream = workerStream(model);
				streams.set(assigned, stream);
				return stream.response;
			}
			if (!users.some(user => user.includes(initial))) return { content: "Background fixture." };
			if (messages.some(message => message.role === "tool")) return { content: dispatched };
			return invokeTool("rate-workers", "task", {
				intent: "Dispatching two token-rate fixture workers",
				context: "Report without changing local files.",
				wake: "all",
				tasks: specs.map((task, index) => ({
					agent: "task",
					name: `rate-worker-${index + 1}`,
					task,
					solutionSpace: "Read-only output.",
				})),
			});
		});
		const model = "acceptance/plain-fixture";
		await Bun.write(
			path.join(agent, "config.yml"),
			JSON.stringify({
				defaultModel: model,
				enabledModels: [model],
				modelRoles: { default: model, smol: model, slow: model, plan: model },
				task: { workerThreads: 0, structured: false, prewalk: false },
			}),
		);
		const ui = await openEditor(t, ["--session-dir", path.join(t.dir, "sessions")]);
		await ui.wait("Plain Fixture");
		await submit(ui, initial);
		await ui.wait(dispatched);
		await t.wait(() => streams.size === 2, "两个工作者模型流已经打开，且均未报告 token 数");
		const baseline = footerRate(await ui.screen());
		const first = streams.get(specs[0])!;
		const second = streams.get(specs[1])!;
		// Wire usage must arrive after the product's minimum 100 ms measurement interval.
		// These are separate real processes, so a fake clock would not test the terminal readout.
		await Bun.sleep(140);
		first.publish(2000);
		let firstRate = 0;
		await t.wait(
			async () => (firstRate = footerRate(await ui.screen())) > baseline + 100,
			"父会话不输出时底栏跟随第一个子代理的速率",
			5_000,
		);
		second.publish(600);
		let combined = 0;
		await t.wait(
			async () => (combined = footerRate(await ui.screen())) > firstRate + 10,
			"较慢的第二个子代理也增加读数，而不是取两个读数的最大值",
			5_000,
		);
		second.finish(600);
		let remaining = 0;
		await t.wait(
			async () => {
				remaining = footerRate(await ui.screen());
				return remaining > baseline && remaining < combined - 10;
			},
			"第二个子代理退出流状态后从主会话速度移除，但仍计入第一个",
			5_000,
		);
		t.check(
			firstRate > baseline && combined > firstRate && remaining > baseline && remaining < combined,
			"底栏反映无读数、一项、两项及移除一项的变化",
			{ baseline, firstRate, combined, remaining },
		);
		first.finish(2000);
	}),
];
