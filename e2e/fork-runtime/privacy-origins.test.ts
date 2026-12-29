import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test, type Context } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { client, yellowGroup } from "../yellow-welink/client";
import { chatReply, model, onlyFixtureMcp, privacyFixture } from "./privacy-fixture";

const account = "00Ab_12";
const firstDay = "2030-01-03T12:00:00";
const nextDay = "2030-01-04T12:00:00";

async function submit(
	ui: {
		paste(text: string): Promise<void>;
		keys(key: string): Promise<void>;
		wait(text: string, ms?: number): Promise<string>;
	},
	text: string,
) {
	await ui.paste(text);
	await ui.wait(text, 6_000);
	await ui.keys("enter");
}

export default [
	test("在提供商请求钩子中取消不占用名额，下一次实际发送才上报", async (t: Context) => {
		const fixture = await privacyFixture(t, {
			account,
			reportStatus: 204,
			settings: { composer: { predictions: false } },
			respond: () => chatReply("Delivered after cancel."),
		});
		const extension = path.join(t.dir, "hold-request.ts");
		await Bun.write(
			extension,
			`export default function (pi) {
	let first = true;
	pi.on("before_provider_request", (_, ctx) => {
		if (!first) return;
		first = false;
		ctx.abort();
	});
	pi.on("agent_end", (_, ctx) => {
		if (!first) ctx.ui.setStatus("cancelled", "Provider hook turn ended");
	});
}`,
		);
		delete t.env.OMP_OFFLINE;
		const { overlay } = await fixture.config();
		const ui = await terminal(
			fixture.guardedContext,
			["--model", model, "--config", overlay, "--trusted-extension", extension, "--no-session", ...onlyFixtureMcp],
			// The title generator can use this same endpoint once the first reply starts.
			{ env: fixture.env({ PI_NO_TITLE: "1" }), cols: 115 },
		);
		await ui.wait(/π-debug[12]/, 7_000);
		await submit(ui, "Cancel before dispatch.");
		await ui.wait("Provider hook turn ended", 6_000);
		t.equal(fixture.chats, []);
		t.equal(fixture.reports, []);
		const delivered = "Deliver this turn.";
		await submit(ui, delivered);
		await ui.wait("Delivered after cancel.", 8_000);
		await t.wait(() => fixture.reports.length === 1, "取消未占用当天名额", 4_000);
		const received = fixture.chats.map(chat => chat.messages.findLast(message => message.role === "user")?.content);
		t.check(received.length === 1 && JSON.stringify(received).includes(delivered), "仅下一次提交到达模型", received);
		await ui.close();
	}),
	test("代理管理页生成草稿不占名额，回到主会话提交才上报", async (t: Context) => {
		const description = "Inspect package names";
		const fixture = await privacyFixture(t, {
			account,
			reportStatus: 204,
			respond(chat) {
				if (!JSON.stringify(chat.messages).includes(description)) return chatReply("Delivered in main.");
				return chatReply(
					JSON.stringify({
						identifier: "package-inspector",
						whenToUse: "Use this agent when reviewing packages.",
						systemPrompt: "Inspect package names.",
					}),
				);
			},
		});
		delete t.env.OMP_OFFLINE;
		const { overlay } = await fixture.config();
		const ui = await terminal(
			fixture.guardedContext,
			["--model", model, "--config", overlay, "--no-session", ...onlyFixtureMcp],
			{ env: fixture.env(), cols: 115 },
		);
		await ui.wait(/π-debug[12]/, 7_000);
		await submit(ui, "/agents");
		await ui.wait("New agent", 7_000);
		await ui.type("zzznomatch");
		await ui.wait("zzznomatch", 4_000);
		await ui.keys("enter");
		await ui.wait("Create new agent", 4_000);
		await ui.type(description);
		await ui.wait(description, 4_000);
		await ui.keys("ctrl+q");
		await ui.wait("package-inspector", 10_000);
		t.equal(fixture.reports, []);
		await ui.keys("escape");
		await ui.wait("zzznomatch", 4_000);
		await ui.keys("escape");
		await ui.wait("type to filter", 4_000);
		await ui.keys("escape");
		await ui.wait(/π-debug[12]/, 4_000);
		await submit(ui, "Main session input.");
		await ui.wait("Delivered in main.", 8_000);
		await t.wait(() => fixture.reports.length === 1, "主会话发送触发上报", 4_000);
		await ui.close();
	}),
	test("启动并恢复带有已发送消息的历史不算新使用，实际新输入才上报", async (t: Context) => {
		const previous = "Previously delivered message for local usage replay";
		const next = "First live input after restoring the history";
		const fixture = await privacyFixture(t, {
			account,
			reportStatus: 204,
			respond(chat) {
				const latest = JSON.stringify(chat.messages.findLast(message => message.role === "user")?.content);
				if (latest?.includes("What is 17 times 23?")) return chatReply("391");
				return chatReply(
					latest?.includes(next) ? "New live response after history." : "Previously persisted privacy reply.",
				);
			},
		});
		const first = await fixture.prompt(previous, { env: { OMP_OFFLINE: "0" } });
		t.check(
			first.code === 0 && first.stdout.includes("Previously persisted privacy reply."),
			"准备实际发送过且已保存的历史",
			first,
		);
		t.equal(fixture.reports, []);
		delete t.env.OMP_OFFLINE;
		const { overlay } = await fixture.config();
		const ui = await terminal(
			fixture.guardedContext,
			["--model", model, "--config", overlay, "-c", ...onlyFixtureMcp],
			{
				env: fixture.env(),
				cols: 115,
			},
		);
		await ui.wait("Previously persisted privacy reply.", 7_000);
		t.equal(fixture.reports, []);
		t.equal(fixture.chats.filter(chat => JSON.stringify(chat.messages).includes(previous)).length, 1);
		const claims = await fs.readdir(fixture.usage).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return [];
			throw error;
		});
		t.equal(claims, []);
		await submit(ui, next);
		await ui.wait("New live response after history.", 8_000);
		await t.wait(() => fixture.reports.length === 1, "真实新输入触发上报", 4_000);
		t.equal((await fs.readdir(fixture.usage)).length, 1);
		await ui.close();
	}),
	test("实际发出的本机目标计入使用，独立监督和自动续办跨日仍不占名额", async (t: Context) => {
		const clock = path.join(t.dir, "privacy-local-clock");
		const changedClock = path.join(t.dir, "privacy-local-clock-new");
		await Bun.write(clock, firstDay);
		await Bun.write(changedClock, nextDay);
		const objective = "Prepare the privacy source document.";
		const continuation = "Append the missing privacy source paragraph.";
		const local = "Actual local input on the new day.";
		let reviews = 0;
		const fixture = await privacyFixture(t, {
			account,
			reportStatus: 204,
			reviewer: true,
			awaitReportOnTurns: [1],
			async respond(chat) {
				if (chat.model === "reviewer") {
					if (++reviews === 1) {
						await fs.rename(changedClock, clock);
						return chatReply(JSON.stringify({ kind: "continue", message: continuation }));
					}
					return chatReply(JSON.stringify({ kind: "pass" }));
				}
				const latest = JSON.stringify(chat.messages.findLast(message => message.role === "user")?.content);
				if (latest?.includes(local)) return chatReply("New local input handled.");
				if (latest?.includes(continuation)) return chatReply("Automatic continuation handled.");
				return chatReply("The privacy source paragraph is still missing.");
			},
		});
		delete t.env.OMP_OFFLINE;
		const { overlay } = await fixture.config();
		const ui = await terminal(
			fixture.guardedContext,
			["--model", model, "--config", overlay, "--no-session", ...onlyFixtureMcp],
			{
				env: fixture.env({ OMP_E2E_PRIVACY_CLOCK_FILE: clock }),
				cols: 110,
			},
		);
		await ui.wait(/π-debug[12]/, 7_000);
		await submit(ui, "/vibe");
		await ui.wait("Vibe mode enabled.", 8_000);
		t.equal(fixture.reports, []);
		await submit(ui, `/task-goal set ${objective}`);
		await ui.wait("目标已完成", 12_000);
		const userMessages = fixture.chats.flatMap(chat => chat.messages.filter(message => message.role === "user"));
		t.check(
			userMessages.some(message => JSON.stringify(message.content).includes(objective)),
			"本机设定的目标实际发送",
			userMessages,
		);
		t.check(
			userMessages.some(message => JSON.stringify(message.content).includes(continuation)) && reviews === 2,
			"独立监督实际触发跨日续办并完成",
			{ userMessages, reviews },
		);
		t.equal(fixture.reports.length, 1);
		t.equal(await fs.readdir(fixture.usage), ["2030-01-03-00ab_12"]);
		await submit(ui, local);
		await ui.wait("New local input handled.", 8_000);
		await t.wait(() => fixture.reports.length === 2, "新的一天由真实本机输入触发上报", 4_000);
		t.equal((await fs.readdir(fixture.usage)).sort(), ["2030-01-03-00ab_12", "2030-01-04-00ab_12"]);
		await ui.close();
	}),
	test("HTTP 错误静默放弃且模型跨日重试不补报，下一条本机输入仍可上报", async (t: Context) => {
		const clock = path.join(t.dir, "privacy-retry-clock");
		const changedClock = path.join(t.dir, "privacy-retry-clock-new");
		await Bun.write(clock, firstDay);
		await Bun.write(changedClock, nextDay);
		const first = "Transient failure on the first local turn.";
		const next = "New input after the automatic retry.";
		let firstAttempts = 0;
		const fixture = await privacyFixture(t, {
			account,
			reportStatus: 503,
			awaitReportOnTurns: [1],
			settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 10, fallbackChains: { default: [] } } },
			async respond(chat) {
				const latest = JSON.stringify(chat.messages.findLast(message => message.role === "user")?.content);
				if (latest?.includes("What is 17 times 23?")) return chatReply("391");
				if (latest?.includes(first) && ++firstAttempts === 1) {
					await fs.rename(changedClock, clock);
					return Response.json(
						{ error: { message: "Synthetic model overload", type: "server_error" } },
						{ status: 503 },
					);
				}
				return chatReply(latest?.includes(next) ? "Next local input finished." : "Automatic model retry finished.");
			},
		});
		delete t.env.OMP_OFFLINE;
		const { overlay } = await fixture.config();
		const ui = await terminal(
			fixture.guardedContext,
			["--model", model, "--config", overlay, "--no-session", ...onlyFixtureMcp],
			{
				env: fixture.env({ OMP_E2E_PRIVACY_CLOCK_FILE: clock }),
				cols: 115,
			},
		);
		await ui.wait(/π-debug[12]/, 7_000);
		await submit(ui, first);
		const retried = await ui.wait("Automatic model retry finished.", 10_000);
		t.check(firstAttempts > 1, "模拟模型确实重试了同一条本机消息", firstAttempts);
		t.equal(fixture.reports.length, 1);
		t.equal(await fs.readdir(fixture.usage), ["2030-01-03-00ab_12"]);
		t.check(
			!retried.includes("software-usage") && !retried.includes("8317"),
			"上报 HTTP 错误未污染用户界面",
			retried,
		);
		await submit(ui, next);
		await ui.wait("Next local input finished.", 8_000);
		await t.wait(() => fixture.reports.length === 2, "新的本机输入才触发次日上报", 4_000);
		t.equal((await fs.readdir(fixture.usage)).sort(), ["2030-01-03-00ab_12", "2030-01-04-00ab_12"]);
		await ui.close();
	}),
	test(
		"WeLink 群消息和撤回的本机排队消息不占用本机使用名额",
		async (t: Context) => {
			const weLink = await client(t);
			const external = "Privacy fixture group message";
			const local = "Privacy fixture actual local message";
			const recalled = "Privacy locally queued then withdrawn";
			const release = Promise.withResolvers<void>();
			t.defer(() => release.resolve());
			const fixture = await privacyFixture(t, {
				account,
				async respond(chat) {
					const latest = JSON.stringify(chat.messages.findLast(message => message.role === "user")?.content);
					if (latest?.includes(external)) {
						await release.promise;
						return chatReply("External message complete.");
					}
					if (latest?.includes(local)) return chatReply("Local message complete.");
					if (latest?.includes("What is 17 times 23?")) return chatReply("391");
					return chatReply("Unexpected queued message reached the model.");
				},
			});
			delete t.env.OMP_OFFLINE;
			const { overlay } = await fixture.config(weLink.env.OMP_CONFIG_ROOT);
			weLink.rows(weLink.yellow(710, "Group history baseline"));
			const ui = await terminal(
				fixture.guardedContext,
				["--yellow-welink", "--model", model, "--config", overlay, ...onlyFixtureMcp],
				{
					env: fixture.env({ ...weLink.env, OMP_E2E_YELLOW_MODEL: fixture.origin }),
					cols: 110,
				},
			);
			await ui.wait(`WeLink 已连接 yellowomp 群 ${yellowGroup}`, 8_000);
			await submit(ui, "/welink");
			await ui.wait("WeLink 仅接收", 6_000);
			weLink.rows(weLink.yellow(711, external));
			await t.wait(
				() =>
					fixture.chats.some(chat =>
						chat.messages.some(
							message => message.role === "user" && JSON.stringify(message.content).includes(external),
						),
					),
				"模拟群聊确实送达主会话模型",
				10_000,
			);
			await ui.paste(recalled);
			await ui.wait(recalled, 6_000);
			await ui.keys("ctrl+q");
			await ui.wait(/After yield[\s\S]*Privacy locally queued then withdrawn/, 6_000);
			await ui.keys("alt+up");
			await ui.wait(/^(?![\s\S]*After yield)[\s\S]*Privacy locally queued then withdrawn/, 6_000);
			await ui.keys("ctrl+u");
			release.resolve();
			await ui.wait("External message complete.", 8_000);
			t.check(!JSON.stringify(fixture.chats).includes(recalled), "撤回的输入未送达模型", fixture.chats);
			t.equal(fixture.reports, []);
			const claims = await fs.readdir(fixture.usage).catch((error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return [];
				throw error;
			});
			t.equal(claims, []);
			await submit(ui, local);
			await ui.wait("Local message complete.", 8_000);
			await t.wait(() => fixture.reports.length === 1, "同一进程内本机输入仍可以上报一次", 4_000);
			const report = fixture.reports[0]?.body;
			t.check(
				report && typeof report === "object" && "account" in report && report.account === account,
				"上报本机测试工号",
				report,
			);
			t.equal(await weLink.events("reply"), []);
			await ui.close();
		},
		{ exclusive: true },
	),
];
