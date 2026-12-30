import * as nodePath from "node:path";
import { type Context, test } from "../helpers/suite";
import {
	companySettings,
	fence,
	headless,
	reply,
	service,
	settings,
	testToken,
	testVectorToken,
	toolCall,
	type WireRequest,
} from "./fixtures";

const query = "orchard launch checklist";

function embeddingReply(wire: WireRequest) {
	const inputs = Array.isArray(wire.body.input) ? wire.body.input : [wire.body.input];
	return Response.json({ data: inputs.map((_, index) => ({ index, embedding: [0, 1, 0] })) });
}

export default [
	test(
		"内网召回使用默认公司向量模型和专用凭据",
		async (t: Context) => {
			let chats = 0;
			const server = service(t, wire => {
				if (wire.path === "/chat/v1/chat/completions") {
					chats++;
					return chats % 2 === 1 ? toolCall(wire, "recall", { query }) : reply(wire, "Fixture recall complete.");
				}
				if (wire.path === "/company-vectors/v1/embeddings") {
					return embeddingReply(wire);
				}
				return new Response(null, { status: 404 });
			});
			const env = {
				...(await companySettings(t, `${server.origin}/chat`, `${server.origin}/company-vectors/v1`)),
				...(await fence(t, server.origin)),
			};
			const dbPath = nodePath.join(t.dir, "embedding-fixture.sqlite");
			await settings(t, {
				memory: { backend: "mnemopi" },
				mnemopi: {
					llmMode: "none",
					scoping: "global",
					autoRecall: false,
					autoRetain: false,
					recallRelevance: "off",
					dbPath,
				},
			});
			t.step("启动一次内网对话，外部模型请求真实 recall 工具");
			const run = await t.cli(
				[...headless, "--tools", "recall", "-p", "Search the saved memory for the orchard checklist."],
				{ env },
			);

			t.check(
				run.code === 0 && run.stdout.includes("Fixture recall complete."),
				"在实际 recall 工具结果后收到模型最终回复",
				run,
			);
			const chat = server.requests.filter(r => r.path === "/chat/v1/chat/completions");
			t.equal(
				chat.map(r => r.auth),
				[`Bearer ${testToken}`, `Bearer ${testToken}`],
			);
			const messages = chat[1].body.messages as Record<string, unknown>[];
			t.check(
				messages.some(m => m.role === "tool" && m.tool_call_id === "fixture-call"),
				"公司模型收到 recall 工具执行结果",
				messages,
			);
			const vectors = server.requests.filter(r => r.path.endsWith("/embeddings"));
			t.equal(
				vectors.map(r => [r.method, r.path, r.auth, r.body.model]),
				[["POST", "/company-vectors/v1/embeddings", `Bearer ${testVectorToken}`, "Qwen3-Embedding-8B"]],
			);
			t.check(
				vectors.length > 0 && vectors.every(r => JSON.stringify(r.body.input).includes(query)),
				"向量服务收到当前召回的查询文本",
				vectors.map(r => r.body.input),
			);
		},
		{ timeoutMs: 45_000 },
	),
];
