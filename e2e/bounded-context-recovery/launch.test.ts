import * as path from "node:path";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { answer, command, configure, type ObjectFrame, prompt, provider, replies, result, startup } from "./fixture";

export default [
	test("30k 窗口完成对话，-c 恢复原会话及回复但不继承窗口限制", async (t: Context) => {
		const question = "周末去杭州，两天时间可以怎么安排？";
		const itinerary = "第一天游西湖，第二天去西溪湿地。";
		const remote = provider(t, { http: (_, index) => answer(itinerary, index) });
		await configure(t, remote.url);
		const common = [...startup, "--session-dir", path.join(t.dir, "saved-sessions")];
		const opening = await rpc(t, [...common, "--max-context", "30k"]);
		await prompt(t, opening, "opening", question);
		await result(t, opening, "opening");
		const first = await command(t, opening, { type: "get_state" });
		t.equal((first.contextUsage as ObjectFrame).contextWindow, 30_000);
		t.check(typeof first.sessionId === "string" && first.sessionId.length > 0, "对话已创建会话", first.sessionId);
		t.equal(await replies(t, opening), [itinerary]);
		await opening.close();
		const continued = await rpc(t, [...common, "-c"]);
		const state = await command(t, continued, { type: "get_state" });
		t.equal(state.sessionId, first.sessionId);
		t.equal((state.contextUsage as ObjectFrame).contextWindow, 480_000);
		t.equal(await replies(t, continued), [itinerary]);
	}),
];
