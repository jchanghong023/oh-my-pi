import * as path from "node:path";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { fence } from "../model-providers/fixtures";
import { command, configure, lean, type ObjectFrame, prompt, provider, replies, result, startup } from "./fixture";

export default [
	test("目录未发布上下文窗口时使用本次启动限制，切回已知窗口不沾染原模型", async (t: Context) => {
		const unknownId = "fixture/window-unpublished";
		let directoryCalls = 0;
		const remote = provider(t, {
			roster() {
				directoryCalls++;
				return {
					data: [
						{
							id: unknownId,
							name: "Undisclosed model window",
							supported_parameters: ["tools"],
							architecture: { input_modalities: ["text"] },
							pricing: { prompt: "0", completion: "0" },
							top_provider: { max_completion_tokens: 1024 },
						},
					],
				};
			},
		});
		await configure(t, remote.url);
		const modelsFile = path.join(t.env.OMP_CONFIG_ROOT!, "profiles", t.profile, "agent", "models.yml");
		const config = await Bun.file(modelsFile).json();
		config.providers["e2e-roster"] = {
			baseUrl: remote.url,
			api: "openai-responses",
			auth: "none",
			discovery: { type: "openrouter" },
		};
		await Bun.write(modelsFile, JSON.stringify(config));
		const env = await fence(t, new URL(remote.url).origin, { "https://openrouter.ai": "" });
		const uncapped = await rpc(t, [...startup, ...lean, "--no-session"], { env });
		try {
			const all = (await command(t, uncapped, { type: "get_available_models" })).models as ObjectFrame[];
			const published = all.find(row => row.id === unknownId && row.provider === "e2e-roster");
			t.check(
				published && directoryCalls > 0,
				"真实目录请求发现了未发布窗口的模型",
				all.map(row => row.id).slice(-20),
			);
			t.equal(published.contextWindow, null);
		} finally {
			await uncapped.close();
		}
		const client = await rpc(t, [...startup, ...lean, "--max-context", "30k", "--no-session"], { env });
		await command(t, client, { type: "get_available_models" });
		for (const [providerName, id, window] of [
			["openai", "e2e-small", 16_000],
			["e2e-roster", unknownId, 30_000],
			["openai", "e2e-main", 30_000],
		] as const) {
			await command(t, client, { type: "set_model", provider: providerName, modelId: id });
			await prompt(t, client, id, `MEASURE-MODEL-${id}`);
			await result(t, client, id);
			const state = await command(t, client, { type: "get_state" });
			t.equal((state.contextUsage as ObjectFrame).contextWindow, window);
			t.equal(remote.requests.at(-1)?.body.model, id);
		}
		t.equal(await replies(t, client), ["MODEL-OK", "MODEL-OK", "MODEL-OK"]);
	}),
];
