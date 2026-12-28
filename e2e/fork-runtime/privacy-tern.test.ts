import * as net from "node:net";
import * as path from "node:path";
import { test, type Context } from "../helpers/suite";
import { chatReply, privacyFixture, reply } from "./privacy-fixture";

interface TernOp {
	op: string;
	block?: number;
	function?: string;
	args?: unknown[];
	events?: { type: string; action?: string; x?: number; y?: number; key?: string }[];
}
interface TernFrame {
	hello?: unknown;
	id?: number;
	browser?: TernOp;
}

function send(socket: net.Socket, value: object) {
	const payload = Buffer.from(JSON.stringify(value));
	const frame = Buffer.allocUnsafe(4 + payload.length);
	frame.writeUInt32LE(payload.length);
	frame.set(payload, 4);
	socket.write(frame);
}

export default [
	test("PI 的 eval 通过隔离 Tern 协议读取并操作指定模拟页面，不导航或接管邻页", async (t: Context) => {
		const endpoint =
			process.platform === "win32"
				? `\\\\.\\pipe\\omp-e2e-privacy-tern-${crypto.randomUUID()}`
				: path.join(t.dir, "privacy-tern.sock");
		const sockets = new Set<net.Socket>();
		const ops: TernOp[] = [];
		const target = { block: 27, title: "Privacy pane", url: "about:blank", owner: null, shown: true, driven: false };
		const neighbor = { ...target, block: 28, title: "Neighbor pane" };
		let clicked = false;
		let typed = "";
		function handle(op: TernOp) {
			ops.push(op);
			if (op.op === "blocks") return { ok: { blocks: [neighbor, target] } };
			if (op.block !== target.block) return { error: { kind: "invalid", message: "Cannot operate another block" } };
			switch (op.op) {
				case "state":
					return { ok: { ...target, width: 800, height: 600, loading: false } };
				case "events":
					return { ok: { events: [], next: 1, dropped: 0 } };
				case "scripts":
				case "release":
					return { ok: {} };
				case "input": {
					for (const event of op.events ?? []) {
						if (event.type === "mouse" && event.action === "up" && event.x === 42 && event.y === 37)
							clicked = true;
						if (event.type === "key" && event.action === "down" && clicked) typed += event.key ?? "";
					}
					return { ok: {} };
				}
				case "eval": {
					const value = op.function?.includes("document.body.textContent")
						? `Privacy form: ${typed || "empty"}`
						: op.args?.[0] === "frames"
							? []
							: true;
					return { ok: { value: { value } } };
				}
				default:
					return { error: { kind: "invalid", message: `Unsupported fixture operation: ${op.op}` } };
			}
		}
		const server = net.createServer(socket => {
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
			let buffer = Buffer.alloc(0);
			socket.on("data", (chunk: Buffer) => {
				buffer = Buffer.concat([buffer, chunk]);
				while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE()) {
					const end = 4 + buffer.readUInt32LE();
					const input = JSON.parse(buffer.toString("utf8", 4, end)) as TernFrame;
					buffer = buffer.subarray(end);
					if (input.hello !== undefined) send(socket, { welcome: { version: 99 } });
					else if (input.browser && input.id !== undefined)
						send(socket, { id: input.id, browser: handle(input.browser) });
				}
			});
		});
		t.defer(async () => {
			for (const socket of sockets) socket.destroy();
			if (!server.listening) return;
			const closed = Promise.withResolvers<void>();
			server.close(error => (error ? closed.reject(error) : closed.resolve()));
			await closed.promise;
		});
		const listening = Promise.withResolvers<void>();
		server.once("error", listening.reject).listen(endpoint, listening.resolve);
		await listening.promise;
		const fixture = await privacyFixture(t, {
			settings: { browser: { enabled: true, relay: false } },
			respond(_chat, count) {
				return count === 1
					? chatReply("", {
							name: "eval",
							args: {
								language: "js",
								code: `const targets = await browser.targets({ app: "tern" });
const selected = targets.find(target => target.title === "Privacy pane");
const handle = await browser.open({ app: "tern", target: selected.target, name: "privacy-fixture" });
console.log(await handle.run(async ({ tab }) => {
  const before = await tab.evaluate(() => document.body.textContent);
  await tab.clickAt(42, 37, { css: true });
  await tab.press("Q");
  const after = await tab.evaluate(() => document.body.textContent);
  return { before, after };
}));
await handle.close();`,
							},
						})
					: chatReply(reply);
			},
		});
		const result = await fixture.prompt("Inspect and interact with the specified simulated pane", {
			args: ["--pi", "--no-session", "--approval-mode", "yolo"],
			env: { OMP_OFFLINE: "1", PI_BROWSER_RELAY: "0", TERN_PANE: "25", TERN_PANE_SOCKET: endpoint },
		});
		t.check(result.code === 0 && result.stdout.includes(reply), "通过实际 PI eval 执行浏览器命令并完成对话", result);
		const output = JSON.stringify(
			fixture.chats.flatMap(chat => chat.messages.filter(message => message.role === "tool")),
		);
		t.check(
			output.includes("Privacy form: empty") && output.includes("Privacy form: Q"),
			"模型看到协议返回的操作前后页面内容",
			{ output, ops },
		);
		t.check(clicked && typed === "Q", "模拟服务收到了目标块上的实际点击与受信任按键", { clicked, typed, ops });
		t.check(
			ops.every(op => op.block === undefined || op.block === target.block) &&
				ops.some(op => op.op === "release") &&
				!ops.some(op => ["open", "goto", "close"].includes(op.op)),
			"只驱动并释放指定块，不导航、不关闭用户块、不触碰邻块",
			ops,
		);
	}),
];
