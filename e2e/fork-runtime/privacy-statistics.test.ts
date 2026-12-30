import { test, type CommandResult, type Context } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { model, onlyFixtureMcp, privacyFixture, reply } from "./privacy-fixture";

const account = "00Ab_12";
const turn = "Summarize the project layout.";

function checkReply(t: Context, result: CommandResult) {
	t.check(result.code === 0 && result.stdout.includes(reply), "收到模型回复并成功退出，不受统计影响", result);
}
export default [
	test("单次离线发送消息仍仅上报账号、产品和版本", async (t: Context) => {
		const fixture = await privacyFixture(t, { account, awaitReport: true });
		// Only this preloaded subprocess path ever receives an absent OMP_OFFLINE.
		delete t.env.OMP_OFFLINE;
		const version = await fixture.run(["--version"]);
		t.check(version.code === 0 && version.stdout.trim().length > 0, "当前 CLI 给出自身版本", version);
		t.step("通过 --offline 把本机用户输入发送到模拟模型");
		checkReply(t, await fixture.prompt(turn, { args: ["--offline"] }));
		t.equal(fixture.reports.length, 1);
		const report = fixture.reports[0]!;
		const body = { account, product: "OMP", version: version.stdout.trim().replace(/^omp\//, "") };
		t.equal(report.method, "POST");
		t.equal(report.path, "/software-usage");
		t.check(
			report.body && typeof report.body === "object" && !Array.isArray(report.body),
			"顶层统计值是 JSON 对象",
			typeof report.body,
		);
		const payload = report.body as Record<string, unknown>;
		t.equal(Object.keys(payload).sort(), ["account", "product", "version"]);
		t.equal(payload.account, account);
		t.equal(payload.product, "OMP");
		t.equal(payload.version, body.version);
	}),
	test("内网切换模型后保留会话用量且不上报", async t => {
		const fixture = await privacyFixture(t, { account, reviewer: true });
		const { overlay } = await fixture.config();
		const ui = await terminal(fixture.guardedContext, ["--model", model, "--config", overlay, ...onlyFixtureMcp], {
			cols: 150,
			env: fixture.env({ OMP_OFFLINE: "1" }),
		});
		await ui.wait(/π-debug[12]/, 7_000);
		await ui.keys("ctrl+t");
		await ui.wait(/Switch Model/i, 7_000);
		await ui.type("reviewer");
		await ui.wait(/reviewer[\s\S]*reviewer/, 5_000);
		await ui.keys("enter");
		await ui.wait("Session-only model: privacy-loopback/reviewer", 6_000);
		const afterSwitch = "Review the project layout.";
		await ui.paste(afterSwitch);
		await ui.wait(afterSwitch, 5_000);
		await ui.keys("enter");
		await ui.wait(reply, 8_000);
		const switched = fixture.chats.find(chat =>
			chat.messages.some(
				message => message.role === "user" && JSON.stringify(message.content).includes(afterSwitch),
			),
		);
		t.equal(switched?.model, "reviewer");
		await ui.quit();
		t.equal(fixture.reports, []);
		const stats = await fixture.run(["stats", "--json"], { OMP_OFFLINE: "1" });
		t.equal(stats.code, 0);
		// Interactive turns can also request titles and suggestions. Count the
		// actual responses served by the fixture, not just the visible turn.
		type Usage = { totalOutputTokens: number; successfulRequests: number };
		const { overall, byModel } = JSON.parse(stats.stdout) as {
			overall: Usage;
			byModel: (Usage & { model: string })[];
		};
		t.equal(overall.successfulRequests, fixture.chats.length);
		t.equal(overall.totalOutputTokens, 13 * fixture.chats.length);
		const reviewer = byModel.find(row => row.model === "reviewer");
		const replies = fixture.chats.filter(chat => chat.model === "reviewer").length;
		t.equal(reviewer?.successfulRequests, replies);
		t.equal(reviewer?.totalOutputTokens, 13 * replies);
	}),
];
