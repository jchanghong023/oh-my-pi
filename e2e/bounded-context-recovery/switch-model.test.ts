import * as path from "node:path";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { checkUpload, codexGateway } from "./codex";
import {
	answer,
	command,
	configure,
	content,
	lean,
	type ObjectFrame,
	prompt,
	provider,
	replies,
	result,
} from "./fixture";

export default [
	test("运行中窗口跟随当前模型，切回 Codex 恢复受限传输", async (t: Context) => {
		const remote = provider(t);
		await configure(t, remote.url);
		const models = Bun.file(path.join(t.env.OMP_CONFIG_ROOT!, "profiles", t.profile, "agent", "models.yml"));
		const { openai } = (await models.json()).providers;
		const gateway = await codexGateway(t, (_, index) => answer("杭州行程", index), undefined, {
			compaction: { enabled: false, idleEnabled: false },
		});
		const config = await models.json();
		openai.models[0].contextWindow = 128_000;
		config.providers.openai = openai;
		await Bun.write(models, JSON.stringify(config));
		const origin = new URL(remote.url).origin;
		const origins = JSON.parse(gateway.context.env.OMP_E2E_NETWORK_ORIGINS!);
		const client = await rpc(gateway.context, [...lean, "--max-context", "--no-session", "--no-title"], {
			env: {
				OMP_E2E_NETWORK_ORIGINS: JSON.stringify({ ...origins, [origin]: origin }),
				PI_CODEX_WEBSOCKET: "1",
			},
		});
		const listings = Array.from(
			{ length: 700 },
			(_, i) =>
				`${i + 1},${i % 2 ? "Museum" : "Gallery"},International visitors can request additional information about accessible transportation and temporary exhibitions at the reception desk.`,
		).join("\n");
		const turns = [
			["openai-codex", "e2e-main", 480_000, "周末想去杭州。"],
			["openai", "e2e-main", 128_000, "推荐两处杭州景点。"],
			["openai", "e2e-small", 16_000, "怎么坐地铁过去？"],
			["openai", "e2e-main", 128_000, `参考场馆清单，帮我整理成行程表。\n${listings}`],
			["openai-codex", "e2e-main", 480_000, "再补充出行提醒。"],
		] as const;
		for (const [i, [provider, model, width, question]] of turns.entries()) {
			await command(t, client, { type: "set_model", provider, modelId: model });
			const id = `measure-${i}`;
			await prompt(t, client, id, question);
			await result(t, client, id);
			const state = await command(t, client, { type: "get_state" });
			t.equal((state.contextUsage as ObjectFrame).contextWindow, width);
			const request = (provider === "openai" ? remote.requests : gateway.http).at(-1)!;
			t.equal(request.body.model, model);
			const users = (request.body.input as ObjectFrame[]).filter(item => item.role === "user").map(content);
			t.check(users.at(-1)?.includes(question), "当前通道收到完整本轮提问", users.at(-1)?.length);
			if (provider === "openai") t.equal(request.encoding, "identity");
			else await checkUpload(t, request, 22);
		}
		t.equal(await replies(t, client), ["杭州行程", "MODEL-OK", "MODEL-OK", "MODEL-OK", "杭州行程"]);
		t.equal(remote.requests.length, 3);
		const ordinary = remote.requests.at(-1)!;
		t.check(ordinary.wireBytes! > 100_000, "普通通道不套用 Codex 单次上传限制", ordinary.wireBytes);
		const resumed = gateway.http.at(-1)!.body.input as ObjectFrame[];
		t.check(
			resumed.some(item => item.role === "user" && content(item).includes(listings)),
			"切回 Codex 后无损压缩场馆清单并继续原行程",
			gateway.http.at(-1)?.wireBytes,
		);
		t.equal(gateway.http.length, 2);
		t.equal(gateway.socket.upgrades.length, 0);
		t.equal(gateway.summaries.length, 0);
	}),
];
