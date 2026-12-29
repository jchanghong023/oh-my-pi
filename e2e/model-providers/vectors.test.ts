import { Database } from "bun:sqlite";
import * as nodePath from "node:path";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import {
	companySettings,
	fence,
	headless,
	modelArgs,
	reply,
	service,
	settings,
	testToken,
	testVectorToken,
	toolCall,
	type WireRequest,
} from "./fixtures";
import { connectProxy, fixtureTls } from "./tls-proxy";

const query = "fixture orchard espresso launch checklist";
const explicitKey = "fixture-custom-embedding-key";
const managedOpenRouterKey = "fixture-managed-openrouter-key";
const openRouterUrl = "https://openrouter.ai/api/v1";
const openRouterPath = "/api/v1/embeddings";

function embeddingReply(wire: WireRequest) {
	const inputs = Array.isArray(wire.body.input) ? wire.body.input : [wire.body.input];
	return Response.json({ data: inputs.map((_, index) => ({ index, embedding: [0, 1, 0] })) });
}

export default (
	["company", "settings", "environment", "no-key", "chat-only", "official-settings", "official-environment"] as const
).map(route =>
	test(
		{
			company: "公司默认向量可分批重建，召回和补齐各自累计四次过载后停止",
			settings: "显式向量配置只发送专用凭据，项目查询失败后共享库独立召回",
			environment: "环境变量配置向量地址和凭据时不回退聊天密钥",
			"no-key": "自定义向量地址无专用密钥时不泄漏公司或通用聊天凭据",
			"chat-only": "只配置公司聊天地址时，离线召回从不向聊天接口发送向量请求",
			"official-settings": "配置指定官方 OpenRouter 向量地址时仍通过托管凭据召回",
			"official-environment": "环境变量指定官方 OpenRouter 向量地址时仍通过托管凭据召回",
		}[route],
		async (t: Context) => {
			const official = route === "official-settings" || route === "official-environment";
			let chats = 0;
			let customCalls = 0;
			let phase: "recall" | "rebuild" | "backfill" = "recall";
			let documentCalls = 0;
			const server = service(t, wire => {
				if (wire.path === "/chat/v1/chat/completions") {
					chats++;
					return chats % 2 === 1 ? toolCall(wire, "recall", { query }) : reply(wire, "Fixture recall complete.");
				}
				if (wire.path === "/company-vectors/v1/embeddings") {
					if (phase !== "recall") {
						if (!JSON.stringify(wire.body.input).includes("fixture document ")) return embeddingReply(wire);
						documentCalls++;
						// One overload, two successful batches, then sustained overload across the commit boundary.
						if (phase === "rebuild" || documentCalls === 2 || documentCalls === 3) return embeddingReply(wire);
					}
					return new Response("fixture vector gateway overloaded", {
						status: 503,
						headers: { "retry-after": "0" },
					});
				}
				if (wire.path === "/custom-vectors/v1/embeddings") {
					if (route === "settings" && ++customCalls === 1) return new Response("denied", { status: 403 });
					return embeddingReply(wire);
				}
				return new Response(null, { status: 404 });
			});
			const embeddingUrl = official ? openRouterUrl : `${server.origin}/custom-vectors/v1`;
			const hosted = official
				? service(
						t,
						wire => (wire.path === openRouterPath ? embeddingReply(wire) : new Response(null, { status: 404 })),
						fixtureTls,
					)
				: undefined;
			const proxy = hosted ? await connectProxy(t, hosted.origin, ["openrouter.ai"]) : undefined;
			const ca = nodePath.join(t.dir, "openrouter-test-ca.pem");
			if (proxy) await Bun.write(ca, fixtureTls.cert);
			const env = {
				...(await companySettings(
					t,
					`${server.origin}/chat`,
					route === "chat-only" ? undefined : `${server.origin}/company-vectors/v1`,
				)),
				...(await fence(
					t,
					server.origin,
					{},
					proxy ? { proxyOrigin: proxy.origin, tunnelOrigins: ["https://openrouter.ai"] } : {},
				)),
				...(proxy ? { NODE_TLS_REJECT_UNAUTHORIZED: "1", NODE_EXTRA_CA_CERTS: ca } : {}),
				OPENAI_API_KEY: "fixture-ineligible-openai-key",
				OPENROUTER_API_KEY: managedOpenRouterKey,
				OPENROUTER_BASE_URL: `${server.origin}/disallowed-chat-route`,
				...(route === "environment" || route === "official-environment"
					? {
							MNEMOPI_EMBEDDING_API_URL: embeddingUrl,
							...(official ? {} : { MNEMOPI_EMBEDDING_API_KEY: explicitKey }),
							MNEMOPI_EMBEDDING_MODEL: "openai/text-embedding-3-small",
						}
					: {}),
			};
			const dbPath = nodePath.join(t.dir, "embedding-fixture.sqlite");
			await settings(t, {
				memory: { backend: "mnemopi" },
				mnemopi: {
					llmMode: "none",
					scoping: route === "settings" ? "per-project-tagged" : "global",
					...(route === "settings" ? { bank: "orchard" } : {}),
					autoRecall: false,
					autoRetain: false,
					recallRelevance: "off",
					dbPath,
					...(route === "settings" || route === "no-key" || route === "official-settings"
						? {
								embeddingModel: "openai/text-embedding-3-small",
								embeddingApiUrl: embeddingUrl,
								...(route === "settings" ? { embeddingApiKey: explicitKey } : {}),
							}
						: {}),
				},
			});
			t.step("启动一次内网对话，外部模型请求真实 recall 工具");
			const recall = () =>
				t.cli(
					[
						...headless,
						...(route === "chat-only" ? ["--offline"] : []),
						"--tools",
						"recall",
						"-p",
						"Search the saved memory for the orchard checklist.",
					],
					{ env },
				);
			const run = await recall();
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
			const vectors = [...server.requests, ...(hosted?.requests ?? [])].filter(r => r.path.endsWith("/embeddings"));
			if (proxy)
				t.check(
					proxy.requested.includes("openrouter.ai:443"),
					"向量子进程只经回环代理连接测试 TLS 端点",
					proxy.requested,
				);
			if (route === "chat-only") {
				t.equal(
					server.requests.map(r => r.path),
					["/chat/v1/chat/completions", "/chat/v1/chat/completions"],
				);
				t.step("检查未配置向量时，设置界面当前选择的本地模型");
				const ui = await terminal(t, [...modelArgs, "--offline"], { env, cols: 140, rows: 38 });
				await ui.wait(/Deepseek.*Flash/i, 8000);
				await ui.type("/settings");
				await ui.keys("enter");
				await ui.wait(/Settings/i, 5000);
				await ui.type("Embedding variant");
				const current = await ui.wait(/Embedding variant\s+multilingual\s/i, 5000);
				if (/❯ Mnemopi Embedding Model/.test(current)) await ui.keys("up");
				await ui.wait(/❯ Embedding variant\s+multilingual\s/i, 5000);
				await ui.keys("enter");
				await ui.wait(/❯\s*Multilingual[^\n]*intfloat\/multilingual-e5-large/i, 5000);
				return;
			}
			const expectedPath =
				route === "company"
					? "/company-vectors/v1/embeddings"
					: official
						? openRouterPath
						: "/custom-vectors/v1/embeddings";
			const expectedKey = route === "company" ? testVectorToken : official ? managedOpenRouterKey : explicitKey;
			const expectedAuth = route === "no-key" ? null : `Bearer ${expectedKey}`;
			const expectedModel = route === "company" ? "Qwen3-Embedding-8B" : "openai/text-embedding-3-small";
			const attempts = route === "company" ? 4 : route === "settings" ? 3 : 1;
			t.equal(
				vectors.map(r => [r.method, r.path, r.auth, r.body.model]),
				Array.from({ length: attempts }, () => ["POST", expectedPath, expectedAuth, expectedModel]),
			);
			if (route === "settings") {
				t.equal(
					vectors.map(r => r.body.input),
					[[query], [query], [query.replace("orchard ", "")]],
				);
				return;
			}
			t.check(
				vectors.every(r => JSON.stringify(r.body.input).includes(query)),
				"向量服务收到当前召回的查询文本",
				vectors.map(r => r.body.input),
			);
			if (route !== "company") return;

			t.step("用旧模型的 385 条记忆重新启动，检查所有批次已切换到公司模型");
			{
				using db = new Database(dbPath, { readwrite: true });
				db.run(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n < 385)
					INSERT INTO working_memory(id, content, timestamp)
					SELECT 'fixture-' || n, 'fixture document ' || n, datetime('now') FROM ids`);
				db.run(`INSERT INTO memory_embeddings(memory_id, embedding_json, model)
					SELECT id, '[1,0,0]', 'old-model' FROM working_memory WHERE id LIKE 'fixture-%'`);
			}
			phase = "rebuild";
			const rebuilt = await recall();
			t.equal(rebuilt.code, 0);
			t.check(documentCalls > 4, "成功批次不消耗过载限额", documentCalls);
			{
				using db = new Database(dbPath, { readwrite: true });
				t.equal(
					db
						.query(
							"SELECT model, COUNT(*) AS count FROM memory_embeddings WHERE memory_id LIKE 'fixture-%' GROUP BY model",
						)
						.all(),
					[{ model: expectedModel, count: 385 }],
				);
				db.run("DELETE FROM memory_embeddings WHERE memory_id LIKE 'fixture-%'");
			}

			t.step("补齐缺失向量时跨批次累计过载，第四次失败后不再请求后续批次");
			phase = "backfill";
			documentCalls = 0;
			const resumed = await recall();
			t.equal(resumed.code, 0);
			t.equal(documentCalls, 6);
		},
		{ timeoutMs: 45_000 },
	),
);
