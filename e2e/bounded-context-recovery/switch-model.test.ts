import { rpc } from "../helpers/rpc";
import { test } from "../helpers/suite";
import { command, configure, lean, type ObjectFrame, prompt, provider, result, startup } from "./fixture";

export default [
	test("运行中切换模型取启动限制和模型窗口的较小值", async t => {
		const remote = provider(t);
		await configure(t, remote.url);
		const client = await rpc(t, [...startup, ...lean, "--max-context", "30k", "--no-session"]);
		for (const [model, width, question] of [
			["e2e-main", 30_000, "推荐两处杭州景点。"],
			["e2e-small", 16_000, "怎么坐地铁过去？"],
			["e2e-main", 30_000, "帮我整理成行程表。"],
		] as const) {
			await command(t, client, { type: "set_model", provider: "openai", modelId: model });
			const id = `measure-${remote.requests.length}`;
			await prompt(t, client, id, question);
			await result(t, client, id);
			const state = await command(t, client, { type: "get_state" });
			t.equal((state.contextUsage as ObjectFrame).contextWindow, width);
			t.equal(remote.requests.at(-1)?.body.model, model);
		}
	}),
];
