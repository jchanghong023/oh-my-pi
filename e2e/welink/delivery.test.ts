import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { encodeArchive } from "@oh-my-pi/pi-utils/ar";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { batch, greenTrans } from "./green-trans";
import { fixtureModel, isolatedHome, launch, MCP_SCOPE, queue } from "./launch";

const options = { exclusive: true, timeoutMs: 45_000 };
const pixel = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
	"base64",
);

function toolCall(name: string, args: Record<string, unknown>) {
	return {
		tool_calls: [
			{
				index: 0,
				id: `welink-fixture-${name}`,
				type: "function",
				function: { name, arguments: JSON.stringify(args) },
			},
		],
	};
}

async function submit(ui: { type(text: string): Promise<void>; keys(key: string): Promise<void> }, text: string) {
	await ui.type(text);
	await ui.keys("enter");
}

export default [
	test(
		"查看其他房间时仅附件仍投递给 main，当前页面不切换",
		async (t: Context) => {
			const ftp = await greenTrans(t);
			const env = await isolatedHome(t);
			const worker = "inbox-review";
			const workerTask = "Review this separate room for the fixture.";
			const workerAnswer = "Separate room delivered its review.";
			const mainInput = "Create a second room for the fixture.";
			const mainAnswer = "Main handled the attachment.";
			const model = await fixtureModel(t, request => {
				const text = JSON.stringify(request.messages);
				if (text.includes("data:image/")) return { content: mainAnswer };
				if (text.includes(workerTask) && !text.includes(mainInput)) {
					if (request.messages?.some(message => message.role === "tool")) return { content: "" };
					return toolCall("yield", { data: { result: workerAnswer } });
				}
				if (request.messages?.some(message => message.role === "tool"))
					return { content: "Main opened a second room." };
				if (text.includes(mainInput))
					return toolCall("task", {
						intent: "Open a separate room",
						context: "Use only mock data from this isolated project.",
						tasks: [
							{
								agent: "task",
								name: worker,
								task: workerTask,
								solutionSpace: "Report without writing files.",
								outputSchema: {
									type: "object",
									properties: { result: { type: "string" } },
									required: ["result"],
								},
							},
						],
					});
				return undefined;
			});
			const ui = await launch(t, env, "--tools", "task", "--welink", mainInput);
			await ui.wait("Main opened a second room.", 15_000);
			await submit(ui, "/hub");
			await ui.wait(/completed · Review this separate room for the fixture/, 10_000);
			await ui.keys("1");
			await ui.wait("2:activity");
			await ui.wait(worker);
			await ui.keys("enter");
			await t.wait(async () => !(await ui.screen()).includes("Agent Hub"), "打开真实子代理会话");
			await ui.wait(workerAnswer);

			const name = batch("1");
			ftp.files.set(name, Buffer.from(await encodeArchive("zip", [["nested/picture.png", pixel]])));
			await t.wait(() => !ftp.files.has(name), "查看其他房间时远端附件仍被领取并确认", 8_000);
			await t.wait(
				() => model.requests.some(request => JSON.stringify(request.messages).includes("data:image/")),
				"附件实际进入主会话的模型请求",
				8_000,
			);
			const attachmentRequests = model.requests.filter(request =>
				JSON.stringify(request.messages).includes("data:image/"),
			);
			t.equal(attachmentRequests.length, 1);
			const messages = attachmentRequests[0]?.messages ?? [];
			t.check(
				messages.some(message => message.role === "user" && JSON.stringify(message.content).includes(mainInput)),
				"附件请求属于先前的主会话而非子房间",
				messages,
			);
			const attachment = messages.find(
				message => message.role === "user" && JSON.stringify(message.content).includes("data:image/"),
			);
			t.check(Array.isArray(attachment?.content), "附件保持多媒体用户消息", attachment);
			t.equal(
				attachment.content.filter(
					part =>
						part?.type === "text" &&
						part.text?.trim() &&
						!/^<system-reminder>[\s\S]*<\/system-reminder>$/.test(part.text),
				),
				[],
			);
			const focused = await ui.screen();
			t.check(focused.includes(workerAnswer) && !focused.includes(mainAnswer), "当前子代理画面未切换", focused);
			await ui.keys("esc");
			await ui.wait(mainAnswer);
			await submit(ui, "/quit");
		},
		options,
	),

	test(
		"主会话没有可用模型拒绝提交时保留归档，选定模型后自动重试",
		async (t: Context) => {
			const ftp = await greenTrans(t);
			const env = await isolatedHome(t);
			const model = await fixtureModel(t);
			const unavailable = `${model.config}.disabled`;
			await fs.rename(model.config, unavailable);
			const ui = await terminal(
				t,
				["--welink", "--no-session", "--no-tools", "--no-extensions", "--no-judge", "--no-spotlight", ...MCP_SCOPE],
				{
					env: { ...env, OMP_SKIP_SETUP: "1" },
					cols: 145,
					rows: 38,
				},
			);
			await ui.wait(/\bWeLink\b/, 15_000);
			const name = batch("2");
			const text = "Retry this original admission fixture.";
			const archive = Buffer.from(await encodeArchive("zip", [["retry.txt", text]]));
			ftp.files.set(name, archive);
			await t.wait(() => !ftp.files.has(name), "主会话未配置时仍保存并确认远端文件", 8_000);
			await ui.wait(/WeLink delivery: (?:No model selected|Company provider unavailable)/, 7_000);
			const before = queue(model.db);
			t.equal(
				before.pending.map(bytes => bytes.toString("base64")),
				[archive.toString("base64")],
			);
			t.equal(before.last, undefined);
			t.equal(model.requests, []);

			await fs.rename(unavailable, model.config);
			await submit(ui, "/switch");
			await ui.wait("Switch Model", 5_000);
			await ui.type("welink-loopback/inbox-fixture");
			await ui.wait("Inbox Fixture", 5_000);
			await ui.keys("enter");
			await ui.wait("Session-only model: welink-loopback/inbox-fixture", 8_000);
			const screen = await ui.wait(/模拟回执 \d+ 完成/, 12_000);
			await t.wait(() => queue(model.db).last === Bun.MD5.hash(archive, "hex"), "无需重发原消息即完成确认", 5_000);
			t.equal(screen.split(text).length - 1, 1);
			const admissions = model.requests.map(
				request =>
					request.messages?.filter(
						message => message.role === "user" && JSON.stringify(message.content).includes(text),
					).length ?? 0,
			);
			t.check(
				admissions.includes(1) && admissions.every(count => count <= 1),
				"恢复后将原消息作为单条用户输入，且未在同一对话重放",
				admissions,
			);
			t.equal(queue(model.db), { pending: [], last: Bun.MD5.hash(archive, "hex") });
			await submit(ui, "/quit");
		},
		options,
	),

	test(
		"主会话已接收但 SQLite 写锁阻止确认时只重试确认，不重复投递",
		async t => {
			const ftp = await greenTrans(t);
			const env = await isolatedHome(t);
			const model = await fixtureModel(t);
			const temp = path.join(t.dir, "ack-extract");
			const held = `${temp}-held`;
			await fs.mkdir(temp);
			const ui = await launch(t, { ...env, TEMP: temp, TMP: temp, TMPDIR: temp }, "--welink");
			await t.wait(() => ftp.listings > 0, "收件器完成首轮空目录轮询");
			await fs.rename(temp, held);
			await Bun.write(temp, "hold the extraction path until the SQLite writer is ready");
			const a = batch("1");
			const b = batch("2");
			const firstText = "First accepted before SQLite confirmation";
			const secondText = "Second accepted after confirmation recovers";
			const first = Buffer.from(await encodeArchive("zip", [["a.txt", firstText]]));
			const second = Buffer.from(await encodeArchive("zip", [["b.txt", secondText]]));
			ftp.files.set(a, first);
			await t.wait(() => !ftp.files.has(a), "第一批保存在本地，远端确认已完成");
			await ui.wait(/WeLink delivery:/, 7_000);

			// A separate database connection models real writer contention: no schema edits, triggers, or injected queue records.
			const lock = new Database(model.db, { create: false });
			let open = true;
			function release() {
				if (!open) return;
				open = false;
				try {
					if (lock.inTransaction) lock.exec("ROLLBACK");
				} finally {
					lock.close();
				}
			}
			t.defer(release);
			lock.exec("BEGIN IMMEDIATE");
			try {
				await fs.rm(temp);
				await fs.rename(held, temp);
				await ui.wait("消息已接收，数据库写入失败，将仅重试确认", 10_000);
				await ui.wait("模拟回执 1 完成", 8_000);
				const unconfirmed = queue(model.db);
				t.equal(
					unconfirmed.pending.map(bytes => bytes.toString("base64")),
					[first.toString("base64")],
				);
				t.equal(unconfirmed.last, undefined);
				ftp.files.set(b, second);
				await t.wait(
					() => ftp.requests.some(({ command }) => command === `RETR ${b}`),
					"确认受阻时下载仍尝试下一份远端文件",
					7_000,
				);
				await ui.wait(/WeLink download: database is locked/, 5_000);
				t.equal(ftp.files.has(b), true);
			} finally {
				release();
			}
			await t.wait(
				() => !ftp.files.has(b) && queue(model.db).last === Bun.MD5.hash(second, "hex"),
				"释放写锁后两份按序完成确认",
				12_000,
			);
			await ui.wait("模拟回执 2 完成");
			const inputs = model.requests.map(
				request =>
					request.messages?.filter(message => message.role === "user").map(message => message.content) ?? [],
			);
			t.capture("fixture user messages", JSON.stringify(inputs));
			const delivered = inputs
				.map(messages =>
					messages
						.flatMap(content =>
							Array.isArray(content)
								? content.filter(part => part?.type === "text").map(part => part.text)
								: [content],
						)
						.filter(text => text === firstText || text === secondText),
				)
				.filter(messages => messages.length > 0);
			t.equal(delivered, [[firstText], [firstText, secondText]]);
			await submit(ui, "/quit");
		},
		{ ...options, timeoutMs: 65_000 },
	),
];
