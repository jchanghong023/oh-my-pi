import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { client, fileList, yellowGroup } from "../yellow-welink/client";
import { model, textOf } from "./model";

const onePixel = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mNgAAIAAAUAAe2Q70AAAAAASUVORK5CYII=",
	"base64",
);
interface Editor {
	paste(text: string): Promise<void>;
	keys(key: string): Promise<void>;
	wait(text: string, ms?: number): Promise<string>;
}
async function enter(ui: Editor, text: string) {
	await ui.paste(text);
	await ui.wait(text, 6000);
	await ui.keys("enter");
}
async function exitStatus(ui: Editor) {
	try {
		await ui.wait("屏幕不会显示的退出哨兵", 6000);
	} catch (error) {
		return error;
	}
}

export default [
	test(
		"本机回合尚忙时群消息开始读附件，回合完成后只提交一次新回合",
		async (t: Context) => {
			const c = await client(t);
			const m = await model(t, c.env);
			const cache = path.join(c.account, "ReceiveFiles");
			await fs.mkdir(cache);
			const image = path.join(cache, "e2e-steer.png");
			await fs.writeFile(image, onePixel);
			c.rows(c.yellow(100, "基线"));
			const ui = await terminal(t, [...m.args, "--yellow-welink"], { env: m.env, cols: 124, rows: 38 });
			await ui.wait("WeLink 仅接收", 8000);
			const active = Promise.withResolvers<void>();
			m.plans.push({ gate: active.promise, beforeGate: "LOCAL_TURN_RUNNING", text: "_NOW_FINISHED" });
			await enter(ui, "正在执行的本机任务");
			await ui.wait("LOCAL_TURN_RUNNING", 6500);
			c.rows(c.yellow(101, "附件就绪后只接纳一次", fileList("e2e-steer.png", image)));
			await t.wait(
				async () => (await c.events("attachment-codec")).length === 1,
				"原生 Steer 开始准备合成图，尚未接纳输入",
				7000,
			);
			t.equal(m.requests.length, 1);
			active.resolve();
			await ui.wait("LOCAL_TURN_RUNNING_NOW_FINISHED", 6500);
			await ui.wait(/已完成|this turn/, 6500);
			m.plans.push({ text: "IDLE_ADMISSION_ONCE" });
			await c.control("release-steer-image", "");
			await ui.wait("IDLE_ADMISSION_ONCE", 8500);
			t.equal(m.requests.length, 2);
			const users = m.requests[1].messages.filter(message => message.role === "user");
			t.equal(users.length, 2);
			t.equal(textOf(users[0]), "正在执行的本机任务");
			t.check(
				textOf(users[1]).includes("附件就绪后只接纳一次") &&
					Array.isArray(users[1].content) &&
					users[1].content.some(part => part.type === "image_url"),
				"空闲的新回合收到完整文本与图片，不丢、不重",
				users,
			);
			t.equal(await c.events("reply"), []);
		},
		{ exclusive: true, timeoutMs: 38_000 },
	),

	test(
		"没有可用模型时暂不接纳，同批至少十秒才重试，配置可用后仅接纳一次",
		async (t: Context) => {
			const c = await client(t);
			const m = await model(t, c.env);
			const config = path.join(c.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent", "models.yml");
			const parked = config + ".parked";
			await fs.rename(config, parked);
			const cache = path.join(c.account, "ReceiveFiles");
			await fs.mkdir(cache);
			const image = path.join(cache, "e2e-retry.png");
			await fs.writeFile(image, onePixel);
			c.rows(c.yellow(100, "基线"));
			const ui = await terminal(t, [...m.args.slice(0, -2), "--yellow-welink"], { env: m.env, cols: 128, rows: 39 });
			await ui.wait("WeLink 仅接收", 8000);
			c.rows(c.yellow(101, "等待接纳的原始群消息", fileList("e2e-retry.png", image)));
			await ui.wait("WeLink 输入暂未接纳，稍后重试", 8500);
			await t.wait(async () => (await c.events("attachment-read")).length >= 2, "相同附件进入第二次准备", 13_000);
			const [first, retry] = await c.events("attachment-read");
			t.check(
				typeof first.at === "number" && typeof retry.at === "number" && retry.at - first.at >= 10_000,
				"读取同一附件的两次接纳尝试至少间隔十秒",
				[first, retry],
			);
			t.equal(m.requests.length, 0);
			await fs.rename(parked, config);
			m.plans.push({ text: "PREVIOUSLY_REJECTED_BATCH_ACCEPTED" });
			await enter(ui, "/switch");
			await ui.wait(/\bSwitch Model\b|Search, @ for roles/, 7000);
			await t.wait(
				async () => (await ui.screen()).split("Switch Model").at(-1)?.includes("yellow-fixture") === true,
				"模型选择器刷新后展示恢复的合成模型",
				7000,
			);
			await ui.keys("enter");
			await ui.wait("PREVIOUSLY_REJECTED_BATCH_ACCEPTED", 15_000);
			t.equal(m.requests.length, 1);
			const inputs = m.requests[0].messages.filter(message => message.role === "user");
			t.equal(inputs.length, 1);
			t.check(textOf(inputs[0]).includes("等待接纳的原始群消息"), "恢复模型后重新接纳同批文本", inputs);
			t.equal((await ui.screen()).match(/WeLink 输入暂未接纳，稍后重试/g)?.length, 1);
		},
		{ exclusive: true, timeoutMs: 43_000 },
	),

	test(
		"接管中的空会话保留裸退出词，不把 quit 提交模型",
		async (t: Context) => {
			const c = await client(t);
			const m = await model(t, c.env, { input: { bareExitOnEmptySession: true } });
			c.rows(c.yellow(100, "基线"));
			await fs.writeFile(c.reply, "");
			const ui = await terminal(t, [...m.args, "--no-session", "--yellow-welink"], {
				env: m.env,
				cols: 128,
				rows: 46,
			});
			await ui.wait("WeLink 仅接收", 8000);
			await enter(ui, "/welink on");
			await ui.wait("WeLink 接管中", 5000);
			await enter(ui, "quit");
			const exit = await exitStatus(ui);
			t.check(
				exit instanceof Error && /OMP 终端进程已退出（退出码 0）/.test(exit.message),
				"空会话接管中裸 quit 仍正常退出",
				exit,
			);
			t.equal(m.requests.length, 0);
		},
		{ exclusive: true, timeoutMs: 25_000 },
	),

	test(
		"接管保留快捷控制二次确认，但带图的文字不执行命令也不发送",
		async (t: Context) => {
			const c = await client(t);
			const m = await model(t, c.env, { input: { bareSlashCommands: true } });
			c.rows(c.yellow(100, "基线"));
			await fs.writeFile(c.reply, "");
			const ui = await terminal(t, [...m.args, "--yellow-welink"], { env: m.env, cols: 128, rows: 46 });
			await ui.wait("WeLink 仅接收", 8000);
			await enter(ui, "/welink on");
			await ui.wait("WeLink 接管中", 5000);
			m.plans.push({ text: "MAKE_SESSION_NONEMPTY" });
			c.rows(c.yellow(101, "先有一条已完成的输入"));
			await ui.wait("MAKE_SESSION_NONEMPTY", 8000);
			await enter(ui, "hotkeys");
			const confirmation = await ui.wait("Press Enter again to run /hotkeys", 5000);
			t.check(!confirmation.includes("Keyboard Shortcuts"), "非空会话第一次 Enter 只要求确认", confirmation);
			await ui.keys("enter");
			await ui.wait("Keyboard Shortcuts", 6500);
			await ui.keys("escape");
			await ui.wait("WeLink 接管中", 5000);
			const localImage = path.join(t.cwd, "local-picture.png");
			await fs.writeFile(localImage, onePixel);
			await ui.paste(localImage);
			await ui.wait(/📷|\[Image #1|local-picture\.png/, 7000);
			await enter(ui, "hotkeys");
			const rejected = await ui.wait("恢复本地输入", 5500);
			t.check(
				(rejected.match(/Keyboard Shortcuts/g) ?? []).length <= 1 &&
					/📷|\[Image #1|local-picture\.png/.test(rejected) &&
					/hotkeys/.test(rejected),
				"带附件不能以裸命令绕过接管，正文和附件仍在编辑器",
				rejected,
			);
			t.equal(m.requests.length, 1);
			await ui.keys("ctrl+c");
			await ui.keys("ctrl+d");
			const cleanExit = await exitStatus(ui);
			t.check(
				cleanExit instanceof Error && /OMP 终端进程已退出（退出码 0）/.test(cleanExit.message),
				"接管允许清空附件草稿并通过本机快捷键正常退出",
				cleanExit,
			);
		},
		{ exclusive: true, timeoutMs: 48_000 },
	),

	test(
		"后台 Bash 尚未完成也逐条汇报；群里的进度走模型，/stop 只停止等待",
		async (t: Context) => {
			const c = await client(t);
			const m = await model(t, c.env);
			c.rows(c.yellow(100, "基线"));
			await fs.writeFile(c.reply, "");
			const ui = await terminal(t, [...m.args, "--yellow-welink"], { env: m.env, cols: 127, rows: 42 });
			const release = path.join(t.cwd, "release-bg");
			const started = Bun.file(path.join(t.cwd, "bg-started"));
			const finished = Bun.file(path.join(t.cwd, "bg-finished"));
			t.defer(() => fs.writeFile(release, ""));
			await ui.wait("WeLink 仅接收", 8000);
			await enter(ui, "/welink on");
			await ui.wait("WeLink 接管中", 5000);
			m.plans.push(
				{
					text: "后台操作已经开始",
					tool: {
						name: "bash",
						args: {
							command:
								"printf started > bg-started; while [ ! -f release-bg ]; do sleep 0.1; done; printf done > bg-finished",
							timeout: 30,
						},
					},
				},
				{ text: "目前仍在运行，稍后继续" },
			);
			const replies = () => c.events("reply");
			c.rows(c.yellow(101, "开始需要在后台继续的工作"));
			await t.wait(
				async () =>
					(await started.exists()) && (await replies()).some(reply => reply.text === "【OMP】\n后台操作已经开始"),
				"真实后台命令已开跑、正常正文已发出，但未结束",
				10_000,
			);
			t.equal(await finished.exists(), false);
			c.rows(c.yellow(102, "进度"));
			await t.wait(
				async () => (await replies()).some(reply => reply.text === "【OMP】\n目前仍在运行，稍后继续"),
				"进度输入打断前台等待并交给主模型，不结束后台",
				10_000,
			);
			await ui.wait(/等待.*(?:后台|Bash|bash)|background job/i, 8500);
			t.equal(textOf(m.requests[1].messages.filter(message => message.role === "user").at(-1)), "进度");
			t.equal(await finished.exists(), false);
			c.rows(c.yellow(103, "/stop"));
			await t.wait(
				async () => (await replies()).some(reply => reply.text?.includes("已停止等待，后台任务继续运行")),
				"群 /stop 语义是停止等待，不杀后台任务",
				6500,
			);
			await fs.writeFile(release, "");
			await t.wait(() => finished.exists(), "被停止等待后，后台任务仍写出结果", 7000);
			t.equal(await finished.text(), "done");
			m.plans.push({ text: "新任务独立完成" });
			c.rows(c.yellow(104, "下一项独立任务"));
			await t.wait(
				async () => (await replies()).some(reply => reply.text === "【OMP】\n新任务独立完成"),
				"后续回复不重发旧任务正文",
				8500,
			);
			t.equal(
				(await replies()).map(reply => [reply.group, reply.text]),
				[
					[yellowGroup, "【OMP】\n后台操作已经开始"],
					[yellowGroup, "【OMP】\n目前仍在运行，稍后继续"],
					[yellowGroup, "【OMP】\n已停止等待，后台任务继续运行"],
					[yellowGroup, "【OMP】\n新任务独立完成"],
				],
			);
		},
		{ exclusive: true, timeoutMs: 46_000 },
	),

	test(
		"取消会话选择保留旧 Steer；实际切换丢弃旧批次与迟到答复并保留接管",
		async (t: Context) => {
			const c = await client(t);
			const m = await model(t, c.env);
			const earlierId = crypto.randomUUID();
			c.rows(c.yellow(100, "基线"));
			await fs.writeFile(c.reply, "");
			const sessionDir = path.join(t.dir, "session-switch");
			const ui = await terminal(
				t,
				[...m.args, "--session-dir", sessionDir, "--session-id", earlierId, "--yellow-welink"],
				{ env: m.env, cols: 138, rows: 42 },
			);
			await ui.wait("WeLink 仅接收", 8000);
			m.plans.push({ text: "DESTINATION_TRANSCRIPT_READY" });
			await enter(ui, "目的主会话有自己的历史");
			await ui.wait("DESTINATION_TRANSCRIPT_READY", 8000);
			await enter(ui, "/new");
			await t.wait(
				async () => !(await ui.screen()).includes("DESTINATION_TRANSCRIPT_READY"),
				"本地先建立不同的主会话",
				7000,
			);
			await enter(ui, "/welink on");
			await ui.wait("WeLink 接管中", 5500);
			const blocked = Promise.withResolvers<void>();
			m.plans.push({ gate: blocked.promise, beforeGate: "PARTIAL_IN_OLD_SESSION", text: "_LATE_RESULT" });
			c.rows(c.yellow(101, "旧会话运行中的群任务"));
			await ui.wait("PARTIAL_IN_OLD_SESSION", 8500);
			c.rows(c.yellow(102, "STEER_IN_OLD_SESSION"));
			await ui.wait("STEER_IN_OLD_SESSION", 8500);
			await enter(ui, "/resume");
			await ui.wait("Resume Session", 6500);
			await ui.keys("escape");
			await t.wait(async () => !(await ui.screen()).includes("Resume Session"), "取消选择回到原会话", 6000);
			const source = await ui.wait("STEER_IN_OLD_SESSION", 6000);
			t.check(
				source.includes("PARTIAL_IN_OLD_SESSION") && source.includes("WeLink 接管中"),
				"取消切换不丢失已排队的 Steer，旧任务仍在运行且接管不变",
				source,
			);
			c.rows(c.yellow(103, "QUIET_BATCH_IN_OLD_SESSION"));
			await t.wait(
				async () => (await c.events("message-read")).some(e => e.query?.includes("IN (103)")),
				"另一条群消息已读、仍在静默窗口",
				6000,
			);
			await enter(ui, `/resume ${earlierId}`);
			const switched = await ui.wait("DESTINATION_TRANSCRIPT_READY", 8500);
			t.check(
				switched.includes("WeLink 接管中") &&
					!switched.includes("PARTIAL_IN_OLD_SESSION") &&
					!switched.includes("STEER_IN_OLD_SESSION"),
				"提交切换后画面无旧任务、旧队列且仍接管",
				switched,
			);
			blocked.resolve();
			m.plans.push({ text: "ONLY_NEW_SESSION_REPLY" });
			c.rows(c.yellow(104, "切换之后新增的唯一群输入"));
			await ui.wait("ONLY_NEW_SESSION_REPLY", 9000);
			await t.wait(async () => (await c.events("reply")).length > 0, "只发送新主会话结果", 5000);
			t.equal(m.requests.length, 3);
			t.equal(m.requests[2].messages.filter(msg => msg.role === "user").map(textOf), [
				"目的主会话有自己的历史",
				"切换之后新增的唯一群输入",
			]);
			t.equal(
				(await c.events("reply")).map(reply => reply.text),
				["【OMP】\nONLY_NEW_SESSION_REPLY"],
			);
		},
		{ exclusive: true, timeoutMs: 60_000 },
	),

	test(
		"跨设备文字与图片合批：回显没有重启两秒静默计时",
		async (t: Context) => {
			const c = await client(t);
			const m = await model(t, c.env);
			const cache = path.join(c.account, "ReceiveFiles");
			await fs.mkdir(cache);
			const image = path.join(cache, "phone-photo.png");
			await fs.writeFile(image, onePixel);
			c.rows(c.yellow(100, "启动前基线"));
			const epoch = Date.now();
			await c.control("virtual-chat-clock", String(epoch));
			const ui = await terminal(t, [...m.args, "--yellow-welink"], { env: m.env, cols: 124, rows: 38 });
			await ui.wait("WeLink 仅接收", 8000);
			const moveClock = async (ms: number) => {
				await c.control("virtual-chat-clock", String(epoch + ms));
				await t.wait(
					async () => (await c.events("chat-clock")).some(e => e.at === epoch + ms),
					"模拟时钟已前进至分阶段采样点",
					2500,
				);
			};
			const seen = async (id: number) => {
				await t.wait(
					async () => (await c.events("message-read")).some(e => e.query?.includes(`IN (${id})`)),
					`已发现记录 ${id}`,
					4500,
				);
			};
			c.rows(c.yellow(101, "PHONE_AT_SECOND_ZERO"));
			await seen(101);
			await moveClock(1000);
			c.rows(c.yellow(102, "DESKTOP_AT_SECOND_ONE", fileList("phone-photo.png", image)));
			await seen(102);
			await moveClock(2000);
			c.rows(c.yellow(103, "【OMP】第二秒同步的回显"));
			await seen(103);
			t.equal(m.requests.length, 0);
			m.plans.push({ text: "AT_THIRD_SECOND" });
			await moveClock(3000);
			await ui.wait("AT_THIRD_SECOND", 8000);
			t.equal(m.requests.length, 1);
			const user = m.requests[0].messages.filter(msg => msg.role === "user");
			t.equal(user.length, 1);
			const text = textOf(user[0]);
			t.check(
				text.startsWith("PHONE_AT_SECOND_ZERO") &&
					text.includes("DESKTOP_AT_SECOND_ONE") &&
					!text.includes("回显") &&
					Array.isArray(user[0].content) &&
					user[0].content.some(part => part.type === "image_url"),
				"有限时钟第三秒即送达有序文字和图片，没有把回显当成新输入或推迟合批",
				user,
			);
			t.equal(await c.events("reply"), []);
		},
		{ exclusive: true, timeoutMs: 37_000 },
	),
];
