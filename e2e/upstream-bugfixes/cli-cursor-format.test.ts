import * as http2 from "node:http2";
import * as path from "node:path";
import * as proto from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { test, type Context } from "../helpers/suite";
import { terminal } from "../helpers/terminal";

function frame(message: proto.AgentServerMessage["message"]): Buffer {
	const value = toBinary(proto.AgentServerMessageSchema, create(proto.AgentServerMessageSchema, { message }));
	const wire = Buffer.alloc(5 + value.length);
	wire.writeUInt32BE(value.length, 1);
	wire.set(value, 5);
	return wire;
}

function update(message: proto.InteractionUpdate["message"]): Buffer {
	return frame({ case: "interactionUpdate", value: create(proto.InteractionUpdateSchema, { message }) });
}

function writeFrame(id: number, toolCallId: string, path: string, fileText: string): Buffer {
	const value = create(proto.WriteArgsSchema, { toolCallId, path, fileText });
	return frame({
		case: "execServerMessage",
		value: create(proto.ExecServerMessageSchema, {
			id,
			execId: `fixture-${id}`,
			message: { case: "writeArgs", value },
		}),
	});
}

async function serveCursor(t: Context, oldFile: string, formatted: string) {
	const server = http2.createServer();
	const sessions = new Set<http2.Http2Session>();
	const answers: { id: number; type: string; path?: string }[] = [];
	server.on("session", session => sessions.add(session));
	server.on("stream", (stream: http2.ServerHttp2Stream, headers) => {
		stream.on("error", () => {}); // An interrupted fixture may close an in-flight local stream.
		if (headers[":path"] !== "/agent.v1.AgentService/Run") {
			stream.respond({ ":status": 404 });
			stream.end();
			return;
		}
		let pending = Buffer.alloc(0);
		let opened = false;
		stream.on("data", (chunk: Buffer) => {
			pending = Buffer.concat([pending, chunk]);
			while (pending.length >= 5 && !stream.destroyed) {
				const size = 5 + pending.readUInt32BE(1);
				if (pending.length < size) break;
				const { message } = fromBinary(proto.AgentClientMessageSchema, pending.subarray(5, size));
				pending = pending.subarray(size);
				if (message.case === "runRequest" && !opened) {
					opened = true;
					stream.respond({ ":status": 200, "content-type": "application/connect+proto" });
					if (answers.length === 0) {
						stream.write(writeFrame(1, "previous-write", oldFile, "previous real change\n"));
					} else {
						// A follow-up may consume the completed local tool batch, but must not write again.
						stream.end(
							Buffer.concat([
								update({
									case: "textDelta",
									value: create(proto.TextDeltaUpdateSchema, { text: "Cursor fixture settled" }),
								}),
								update({ case: "turnEnded", value: create(proto.TurnEndedUpdateSchema, { outputTokens: 3n }) }),
							]),
						);
					}
				} else if (message.case === "execClientMessage" && message.value.message.case === "writeResult") {
					const { result } = message.value.message.value;
					answers.push({ id: message.value.id, type: result.case ?? "unknown", path: result.value?.path });
					if (answers.length === 1) {
						const args = create(proto.EditArgsSchema, { path: formatted });
						const edit = create(proto.EditToolCallSchema, { args });
						const toolCall = create(proto.ToolCallSchema, { tool: { case: "editToolCall", value: edit } });
						stream.write(
							update({
								case: "toolCallStarted",
								value: create(proto.ToolCallStartedUpdateSchema, { callId: "format-write", toolCall }),
							}),
						);
						stream.write(writeFrame(2, "format-write", formatted, "const value=1\n"));
					} else if (answers.length === 2) {
						const args = create(proto.EditArgsSchema, { path: formatted });
						const edit = create(proto.EditToolCallSchema, { args });
						const toolCall = create(proto.ToolCallSchema, { tool: { case: "editToolCall", value: edit } });
						stream.end(
							Buffer.concat([
								update({
									case: "toolCallCompleted",
									value: create(proto.ToolCallCompletedUpdateSchema, { callId: "format-write", toolCall }),
								}),
								update({
									case: "textDelta",
									value: create(proto.TextDeltaUpdateSchema, { text: "CURSOR_FORMAT_DONE" }),
								}),
								update({ case: "turnEnded", value: create(proto.TurnEndedUpdateSchema, { outputTokens: 3n }) }),
							]),
						);
					}
				}
			}
		});
	});
	t.defer(async () => {
		for (const session of sessions) session.destroy();
		const closed = Promise.withResolvers<void>();
		server.close(error => (error ? closed.reject(error) : closed.resolve()));
		await closed.promise;
	});
	const ready = Promise.withResolvers<void>();
	server.once("error", ready.reject);
	server.listen(0, "127.0.0.1", ready.resolve);
	await ready.promise;
	const address = server.address();
	t.check(address && typeof address !== "string", "Cursor 夹具只监听动态环回端口", address);
	return { answers, baseUrl: `http://127.0.0.1:${address.port}` };
}

export default [
	test("Cursor 写入经实际语言服务还原后，紧凑预览保留上一批有效改动", async (t: Context) => {
		const previous = path.join(t.cwd, "previous-change.txt");
		const formatted = path.join(t.cwd, "no-fake-diff.curf");
		const callLog = path.join(t.dir, "format-request.txt");
		const bootLog = path.join(t.dir, "formatter-ready.txt");
		const original = "const value = 1;\n";
		await Bun.write(formatted, original);
		const lsp = path.join(t.dir, "formatter.ts");
		await Bun.write(
			lsp,
			`await Bun.write(${JSON.stringify(bootLog)}, "ready");
let pending = Buffer.alloc(0);
for await (const chunk of process.stdin) {
	pending = Buffer.concat([pending, Buffer.from(chunk)]);
	for (;;) {
		const boundary = pending.indexOf("\\r\\n\\r\\n");
		if (boundary < 0) break;
		const length = Number(/Content-Length:\\s*(\\d+)/i.exec(pending.subarray(0, boundary).toString())?.[1]);
		const end = boundary + 4 + length;
		if (pending.length < end) break;
		const message = JSON.parse(pending.subarray(boundary + 4, end).toString());
		pending = pending.subarray(end);
		if (message.method === "exit") process.exit(0);
		if (message.id === undefined) continue;
		let result = null;
		if (message.method === "initialize") result = { capabilities: { documentFormattingProvider: true, textDocumentSync: 1 } };
		if (message.method === "textDocument/formatting") {
			await Bun.write(${JSON.stringify(callLog)}, message.params.textDocument.uri);
			result = [{ range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } }, newText: ${JSON.stringify(original)} }];
		}
		const body = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
		process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\\r\\n\\r\\n" + body);
	}
}
`,
		);
		const marker = "formatter-root";
		await Bun.write(path.join(t.cwd, marker), "");
		const agent = path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent");
		await Bun.write(
			path.join(agent, "lsp.json"),
			JSON.stringify({
				servers: {
					fixture: {
						command: process.execPath,
						args: [lsp],
						fileTypes: [".curf"],
						rootMarkers: [marker],
						languageId: "curf",
						isLinter: true,
					},
				},
			}),
		);
		const service = await serveCursor(t, previous, formatted);
		const extension = path.join(t.dir, "cursor-provider.ts");
		const model = "cursorfixture/fixture";
		const token = "cursor-loopback-only";
		t.secret(token);
		// The static YAML vocabulary excludes cursor-agent; the public extension API can register it.
		const provider = JSON.stringify({
			baseUrl: service.baseUrl,
			api: "cursor-agent",
			apiKey: token,
			models: [
				{
					id: "fixture",
					name: "Cursor isolated fixture",
					contextWindow: 128_000,
					maxTokens: 4096,
				},
			],
		});
		await Bun.write(extension, `export default pi => pi.registerProvider("cursorfixture", ${provider});\n`);
		const overlay = path.join(t.dir, "cursor-settings.json");
		await Bun.write(
			overlay,
			JSON.stringify({
				modelRoles: { default: model, smol: model, slow: model, tiny: model, plan: model },
				retry: { enabled: false, modelFallback: false },
				advisor: { enabled: false },
				tools: { approvalMode: "yolo" },
				display: { toolActivity: "compact" },
				lsp: { enabled: true, lazy: false, shared: false, formatOnWrite: true, diagnosticsOnWrite: false },
			}),
		);
		const ui = await terminal(
			t,
			["-e", extension, "--model", model, "--config", overlay, "--no-title", "--no-session"],
			{ cols: 120, rows: 40 },
		);
		await ui.wait("Cursor isolated fixture", 5_000);
		await t.wait(() => Bun.file(bootLog).exists(), "真实子进程启动了配置的语言服务", 5_000);
		t.step("通过环回 Cursor 协议执行两次真实写入，第二次由独立语言服务恢复成原始内容");
		await ui.type("Run the local Cursor format fixture");
		await ui.keys("enter");
		await ui.wait("CURSOR_FORMAT_DONE");
		t.capture("cursor-write-replies", JSON.stringify(service.answers));
		const formattingUri = await Bun.file(callLog).text();
		t.check(formattingUri.endsWith("/no-fake-diff.curf"), "语言服务收到目标文件的格式化请求", formattingUri);
		t.equal(
			service.answers.map(answer => [answer.id, answer.type]),
			[
				[1, "success"],
				[2, "success"],
			],
		);
		t.equal(await Bun.file(previous).text(), "previous real change\n");
		t.equal(await Bun.file(formatted).text(), original);
		await ui.keys("ctrl+o");
		const screen = await ui.wait("previous real change");
		t.check(
			screen.includes("previous-change.txt") && !screen.includes("no-fake-diff.curf"),
			"展开后仅显示上一批实际写入，不显示被格式化撤销的编辑",
			screen,
		);
	}),
];
