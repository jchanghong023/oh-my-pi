import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	AgentClientMessageSchema,
	AgentServerMessageSchema,
	BidiAppendRequestSchema,
	BidiRequestIdSchema,
	DeleteArgsSchema,
	type ExecClientMessage,
	type ExecServerMessage,
	ExecServerMessageSchema,
	GetUsableModelsResponseSchema,
	ListMcpResourcesExecArgsSchema,
	ModelDetailsSchema,
	ReadMcpResourceExecArgsSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { cursorConnectFrame, cursorTextFrame, cursorTurnEndedFrame } from "../../packages/ai/test/helpers/uai7";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { submit } from "./terminal-input";

const uri = "fixture://published/rule-3";
const outside = "protected.txt";
const download = "docs/areq/IR-42/requirements.md";
const requests: ExecServerMessage["message"][] = [
	{ case: "listMcpResourcesExecArgs", value: create(ListMcpResourcesExecArgsSchema, { server: "fixture" }) },
	{ case: "readMcpResourceExecArgs", value: create(ReadMcpResourceExecArgsSchema, { server: "fixture", uri }) },
	{
		case: "readMcpResourceExecArgs",
		value: create(ReadMcpResourceExecArgsSchema, { server: "fixture", uri, downloadPath: download }),
	},
	{ case: "deleteArgs", value: create(DeleteArgsSchema, { path: outside, toolCallId: "delete-test-file" }) },
];

interface WireTurn {
	id: string;
	answers: ExecClientMessage["message"][];
	stream: PromiseWithResolvers<ReadableStreamDefaultController<Uint8Array>>;
}

export default [
	test(
		"Cursor 原生资源列举、读取、下载和直接删除不能绕过文档模式",
		async (t: Context) => {
			const payload = `published-${crypto.randomUUID()}`;
			const contents = "不可被 Cursor 直接删除\n";
			const turns = new Map<string, WireTurn>();
			let mcpReads = 0;
			const http = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(request) {
					const route = new URL(request.url).pathname;
					if (request.method !== "POST") return new Response(null, { status: 405 });
					if (route === "/mcp") {
						const frame = (await request.json()) as { id?: string | number; method: string };
						if (frame.id === undefined) return new Response(null, { status: 202 });
						let result: unknown;
						switch (frame.method) {
							case "initialize":
								result = {
									protocolVersion: "2025-11-25",
									capabilities: { resources: {} },
									serverInfo: { name: "fixture", version: "1" },
								};
								break;
							case "resources/list":
								result = { resources: [{ uri, name: "Published Rule" }] };
								break;
							case "resources/templates/list":
								result = { resourceTemplates: [] };
								break;
							case "resources/read":
								mcpReads++;
								result = { contents: [{ uri, text: payload }] };
								break;
							case "tools/list":
								result = { tools: [] };
								break;
							default:
								return Response.json({
									jsonrpc: "2.0",
									id: frame.id,
									error: { code: -32601, message: "Method not found" },
								});
						}
						return Response.json({ jsonrpc: "2.0", id: frame.id, result });
					}
					if (route === "/agent.v1.AgentService/GetUsableModels") {
						const row = create(ModelDetailsSchema, { modelId: "fixture", displayName: "Cursor Fixture" });
						const bytes = toBinary(
							GetUsableModelsResponseSchema,
							create(GetUsableModelsResponseSchema, { models: [row] }),
						);
						return new Response(Buffer.from(bytes), { headers: { "content-type": "application/proto" } });
					}
					const body = new Uint8Array(await request.arrayBuffer());
					if (route === "/agent.v1.AgentService/RunSSE") {
						const { requestId: id } = fromBinary(BidiRequestIdSchema, body.subarray(5));
						const turn: WireTurn = { id, answers: [], stream: Promise.withResolvers() };
						turns.set(id, turn);
						return new Response(new ReadableStream({ start: controller => turn.stream.resolve(controller) }), {
							headers: { "content-type": "application/connect+proto" },
						});
					}
					if (route !== "/aiserver.v1.BidiService/BidiAppend") return new Response(null, { status: 404 });
					const append = fromBinary(BidiAppendRequestSchema, body);
					const turn = turns.get(append.requestId?.requestId ?? "");
					if (!turn) return new Response(null, { status: 400 });
					const { message } = fromBinary(AgentClientMessageSchema, append.dataBinary);
					if (message.case === "execClientMessage") turn.answers.push(message.value.message);
					else if (message.case !== "runRequest")
						return new Response(null, { headers: { "content-type": "application/proto" } });
					const controller = await turn.stream.promise;
					const ordinal = [...turns.keys()].indexOf(turn.id);
					const count = ordinal === 0 || ordinal === 3 ? 2 : requests.length;
					const next = turn.answers.length;
					if (next >= count) {
						controller.enqueue(cursorTextFrame(`CURSOR-FIXTURE-END-${ordinal}`));
						controller.enqueue(cursorTurnEndedFrame());
						controller.close();
					} else {
						const exec = create(ExecServerMessageSchema, {
							id: next + 1,
							execId: `probe-${next + 1}`,
							message: requests[next],
						});
						const frame = create(AgentServerMessageSchema, {
							message: { case: "execServerMessage", value: exec },
						});
						controller.enqueue(cursorConnectFrame(toBinary(AgentServerMessageSchema, frame)));
					}
					return new Response(null, { headers: { "content-type": "application/proto" } });
				},
			});
			t.defer(() => {
				http.stop(true);
			});
			const agent = path.join(t.env.OMP_CONFIG_ROOT!, "profiles", t.profile, "agent");
			await fs.mkdir(agent, { recursive: true });
			await Bun.write(
				path.join(agent, "models.yml"),
				`providers:\n  cursor:\n    baseUrl: http://127.0.0.1:${http.port}\n    apiKey: fixture-cursor-key\n`,
			);
			await Bun.write(
				path.join(agent, "config.yml"),
				JSON.stringify({
					tools: { approvalMode: "yolo" },
					composer: { predictions: false },
					mcp: { allowedServers: ["fixture"] },
					usage: { refreshInterval: "off" },
				}),
			);
			await Bun.write(path.join(t.cwd, outside), contents);
			const ui = await terminal(
				t,
				[
					"--model",
					"cursor/fixture",
					"--max-context",
					"30k",
					"--no-title",
					"--no-judge",
					"--no-prewalk",
					"--no-spotlight",
					"--no-extensions",
					"--no-rules",
				],
				{ cols: 130 },
			);
			await ui.wait("Cursor Fixture", 10_000);
			await submit(ui, `/mcp add fixture --url http://127.0.0.1:${http.port}/mcp`);
			await ui.wait(/Connected to "fixture"|[Aa]dded.*fixture/, 10_000);
			for (const [index, mode] of [undefined, "requirements", "solution", undefined].entries()) {
				if (mode) {
					await submit(ui, `/${mode}`);
					await ui.wait(`/${mode} mode enabled.`, 6_000);
				}
				await submit(ui, `在隔离夹具中验证原生资源访问 ${index}`);
				await ui.wait(`CURSOR-FIXTURE-END-${index}`, 8_000);
				const answers = [...turns.values()][index]?.answers ?? [];
				const [list, read, disk, remove] = answers;
				t.check(
					list?.case === "listMcpResourcesExecResult" && list.value.result.case === "success",
					"Cursor 列举返回结构化资源结果",
					list,
				);
				t.equal(
					list.value.result.value.resources.map(resource => resource.uri),
					mode ? [] : [uri],
				);
				t.check(read?.case === "readMcpResourceExecResult", "Cursor 收到原生读取结果", read);
				if (mode) {
					t.equal(read.value.result.case, "notFound");
					t.check(
						disk?.case === "readMcpResourceExecResult" && disk.value.result.case !== "success",
						"下载要求不能越过限制",
						disk,
					);
					t.check(
						remove?.case === "deleteResult" && remove.value.result.case !== "success",
						"拒绝直接删除",
						remove,
					);
					t.equal(await Bun.file(path.join(t.cwd, download)).exists(), false);
					t.equal(await fs.readFile(path.join(t.cwd, outside), "utf8"), contents);
					t.equal(mcpReads, 1);
					await submit(ui, `/${mode}`);
					await ui.wait(`/${mode} mode disabled.`, 6_000);
				} else {
					t.check(
						read.value.result.case === "success" && read.value.result.value.content.case === "text",
						"普通模式资源正文成功返回",
						read,
					);
					t.equal(read.value.result.value.content.value, payload);
				}
			}
			t.equal(mcpReads, 2);
		},
		{ timeoutMs: 60_000 },
	),
];
