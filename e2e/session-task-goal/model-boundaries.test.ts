import { type Context, test } from "../helpers/suite";
import { companySettings } from "../model-providers/fixtures";
import { goalFixture, PRIMARY, REVIEWER, say, submit } from "./fixture";

export default ["local/removed-reviewer", "company/Qwen3.8-27B"].map(smol =>
	test(`监督角色 ${smol} 缺失或认证无效时不向可用备用发送目标`, async (t: Context) => {
		if (smol.startsWith("company/")) {
			Object.assign(t.env, await companySettings(t, "http://127.0.0.1:1", undefined, ""));
		}
		const model = await goalFixture(t, {
			modelRoles: { smol },
			retry: { enabled: false, fallbackChains: { smol: [`goal-e2e/${REVIEWER}`] } },
		});
		const ui = await model.open();
		await submit(ui, "/vibe");
		await ui.wait("Vibe mode enabled.");
		const objective = "Review the report without changing its destination BOUNDARY-931.";
		await submit(ui, `/task-goal set ${objective}`);
		say(await model.call(0, PRIMARY, objective), "Report completed BOUNDARY-932.");
		await ui.wait("待验收");
		t.equal(
			model.calls.map(call => call.body.model),
			[PRIMARY],
		);
	}),
);
