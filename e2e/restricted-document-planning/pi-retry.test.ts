import { localModel } from "../bundled-workflows/model-fixture";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { submit } from "./terminal-input";

export default (["进入", "退出"] as const).map(transition =>
	test(
		`PI 主代理等待重试时${transition}需求模式，旧任务不会续跑`,
		async (t: Context) => {
			const delay = 4000;
			const model = await localModel(t, {
				retry: { enabled: true, maxRetries: 1, baseDelayMs: delay, maxDelayMs: delay * 2, modelFallback: false },
			});
			const ui = await terminal(t, [...model.args, "--pi", "--max-context", "30k"], {
				env: model.env,
				cols: 130,
			});
			await ui.wait("Fixture Model", 10_000);
			const entering = transition === "进入";
			if (!entering) {
				await submit(ui, "/requirements");
				await ui.wait("/requirements mode enabled.", 6_000);
			}
			const old = "OLD-PI-TURN-FIXTURE";
			let failedAt = 0;
			model.script(() => {
				failedAt = performance.now();
				return { status: 403, error: "Permission denied by fixture model provider" };
			});
			await submit(ui, old);
			await ui.wait(/秒后重试|Retrying \(/, 6_000);
			await submit(ui, "/requirements");
			await ui.wait(`/requirements mode ${entering ? "enabled" : "disabled"}.`, 6_000);
			t.check(
				failedAt > 0 && performance.now() < failedAt + delay,
				"用户在旧任务原定重试前成功切换模式",
				model.requests.length,
			);
			model.script("NEW-PI-TURN-DONE");
			await submit(ui, "NEW-PI-TURN-FIXTURE");
			await ui.wait("NEW-PI-TURN-DONE", 6_000);
			await t.wait(
				() => performance.now() > failedAt + delay * 1.5,
				"越过原定重试时间，观察是否出现迟到请求",
				delay * 2,
			);
			t.equal(model.requests.length, 2);
			t.check(model.result(1).includes("NEW-PI-TURN-FIXTURE"), "模型只接到明确发送的新任务", model.result(1));
			const tools = model.requests[1]?.tools?.map(candidate => candidate.function.name) ?? [];
			if (entering) {
				t.check(
					tools.includes("vibe_spawn") &&
						tools.includes("write") &&
						!tools.includes("bash") &&
						!tools.includes("eval"),
					"新的需求轮使用受限工具，而非残留 PI 工具",
					tools,
				);
			} else {
				t.equal(tools.sort(), ["bash", "edit", "eval", "read", "task", "wait", "write"]);
			}
			model.settled();
		},
		{ timeoutMs: 25_000 },
	),
);
