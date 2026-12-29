import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { fence, jsonl, modelArgs, reply, service } from "./fixtures";

export default [
	test("同名自定义 Ascend 服务保留非 Qwen 识图能力，不为普通 Qwen 自动开启识图", async (t: Context) => {
		const server = service(t, wire =>
			wire.path === "/v1/chat/completions"
				? reply(wire, "Custom vision reply")
				: new Response(null, { status: 404 }),
		);
		const env = await fence(t, server.origin);
		// Declare the fixture's lack of reasoning so dialect probes don't add chat requests.
		const imported = await t.cli(["auth", "import", "-"], {
			env,
			stdin: JSON.stringify({
				version: 1,
				credentials: [
					{ provider: "ascend", credential: { type: "api_key", key: "fixture-official", source: "login" } },
				],
			}),
		});
		t.check(imported.code === 0, "保存隔离的 Ascend 测试账号", imported);
		await Bun.write(
			path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent", "models.yml"),
			JSON.stringify({
				providers: {
					ascend: {
						baseUrl: `${server.origin}/v1`,
						api: "openai-completions",
						apiKey: "fixture-custom-ascend",
						models: [{ id: "fixture-vision", input: ["text", "image"], reasoning: false }, { id: "Qwen99" }],
					},
				},
			}),
		);
		const listing = await t.cli(["models", "ls", "ascend", "--json", "--no-extensions"], { env });
		t.check(listing.code === 0, "读取同名自定义服务目录", listing);
		const models = jsonl(listing.stdout).find(row => Array.isArray(row.models))?.models as Record<string, unknown>[];
		t.equal(models.find(row => row.id === "Qwen99")?.input, ["text"]);
		t.equal(models.find(row => row.id === "fixture-vision")?.input, ["text", "image"]);
		await Bun.write(
			path.join(t.cwd, "pixel.png"),
			Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+evZkAAAAASUVORK5CYII=",
				"base64",
			),
		);
		const prompt = "Describe the custom Ascend fixture pixel.";
		const start = server.requests.length;
		const chat = await t.cli([...modelArgs, "--model", "ascend/fixture-vision", "-p", "@pixel.png", prompt], { env });
		t.check(chat.code === 0 && chat.stdout.includes("Custom vision reply"), "自定义识图服务返回回复", chat);
		const turns = server.requests
			.slice(start)
			.filter(
				wire =>
					wire.method === "POST" && wire.path === "/v1/chat/completions" && wire.body.model === "fixture-vision",
			);
		t.equal(
			turns.map(turn => turn.auth),
			["Bearer fixture-custom-ascend"],
		);
		const user = turns
			.flatMap(wire => wire.body.messages as Record<string, unknown>[])
			.find(message => message.role === "user" && JSON.stringify(message.content).includes(prompt));
		t.check(user !== undefined, "找到非 Qwen 用户对话请求", turns.length);
		const parts = user?.content;
		t.check(
			Array.isArray(parts) &&
				parts.some(part => part.type === "image_url" && /^data:image\/[^;]+;base64,.+/.test(part.image_url?.url)),
			"非 Qwen 请求实际携带图片",
			Array.isArray(parts) ? parts.map(part => part.type) : typeof parts,
		);
		t.step("同名网关改为免认证后不发送官方登录密钥");
		await Bun.write(
			path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent", "models.yml"),
			JSON.stringify({
				providers: {
					ascend: {
						baseUrl: `${server.origin}/v1`,
						api: "openai-completions",
						auth: "none",
						models: [{ id: "gateway", reasoning: false }],
					},
				},
			}),
		);
		const before = server.requests.length;
		const keyless = await t.cli([...modelArgs, "--model", "ascend/gateway", "-p", prompt], { env });
		t.check(keyless.code === 0 && keyless.stdout.includes("Custom vision reply"), "免认证请求成功", keyless);
		const posts = server.requests.slice(before).filter(wire => wire.method === "POST");
		t.equal(
			posts.map(wire => wire.auth),
			[null],
		);
	}),
];
