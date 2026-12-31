import * as path from "node:path";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { checkUpload, codexGateway } from "./codex";
import { answer, command, content, type ObjectFrame, prompt, replies, result } from "./fixture";

export default [
	test("--max-context 完成对话，-c 恢复原会话及回复但不继承上传限制", async (t: Context) => {
		const question = "周末去杭州，两天时间可以怎么安排？";
		const itinerary = "第一天游西湖，第二天去西溪湿地。";
		const gateway = await codexGateway(t, (_, index) => answer(itinerary, index));
		const common = [
			"--no-title",
			"--no-lsp",
			"--no-context-files",
			"--session-dir",
			path.join(t.dir, "saved-sessions"),
		];
		const env = { PI_CODEX_WEBSOCKET: "1", OMP_MAX_UPLOAD_BYTES: "80000" };
		const opening = await rpc(gateway.context, [...common, "--max-context"], { env });
		await prompt(t, opening, "opening", question);
		await result(t, opening, "opening");
		const first = await command(t, opening, { type: "get_state" });
		t.equal((first.contextUsage as ObjectFrame).contextWindow, 480_000);
		t.equal(gateway.socket.upgrades.length, 0);
		t.equal(gateway.http.length, 1);
		await checkUpload(t, gateway.http[0]!, 22, 80_000);
		t.check(typeof first.sessionId === "string" && first.sessionId.length > 0, "对话已创建会话", first.sessionId);
		t.equal(await replies(t, opening), [itinerary]);
		await opening.close();
		const continued = await rpc(gateway.context, [...common, "-c"], { env });
		const state = await command(t, continued, { type: "get_state" });
		t.equal(state.sessionId, first.sessionId);
		t.equal((state.contextUsage as ObjectFrame).contextWindow, 480_000);
		t.equal(await replies(t, continued), [itinerary]);
		const followup = "第二天怎么去？";
		await prompt(t, continued, "continue", followup);
		await result(t, continued, "continue");
		t.equal(await replies(t, continued), [itinerary, "WS-REPLY"]);
		t.equal(gateway.http.length, 1);
		const input = gateway.socket.requests.at(-1)!.body.input as ObjectFrame[];
		const text = input.map(content).join("\n");
		t.check(
			[question, itinerary, followup].every(part => text.includes(part)),
			"恢复后通过普通 WebSocket 发送原问答和追问",
			text.slice(-500),
		);
	}),
];
