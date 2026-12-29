import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { submit, type Terminal, terminal } from "../helpers/terminal";
import { type Context, test } from "../helpers/suite";
import { runtimeProvider, startDaemon, toolCall } from "./state-provider";

async function quit(t: Context, ui: Terminal) {
	await submit(ui, "/quit");
	let exit: unknown;
	try {
		await ui.wait("E2E-interactive-exit-sentinel-that-is-never-printed", 5000);
	} catch (error) {
		exit = error;
	}
	t.check(
		exit instanceof Error && exit.message.includes("OMP 终端进程已退出（退出码 0）"),
		"/quit 正常退出真实终端进程",
		String(exit),
	);
	await ui.close();
}

interface CapacityPhase {
	name: string;
	cap: number;
	command?: string;
	displayed?: string;
}

async function verifyBackgroundCaps(t: Context, phases: CapacityPhase[], configuredCap?: number) {
	const caps = new Map(phases.map(phase => [phase.name, phase.cap]));
	const gates = new Map<string, PromiseWithResolvers<string>>();
	const starts = new Set<string>();
	const fixture = await runtimeProvider(
		t,
		async chat => {
			const user = JSON.stringify(chat.messages.filter(message => message.role === "user").at(-1)?.content) ?? "";
			const child = user.match(/E2E-CAP-CHILD-([a-z]+)-\d+/);
			if (child) {
				starts.add(child[0]);
				return gates.get(child[1])?.promise ?? "Unexpected child";
			}
			const phase = user.match(/E2E-CAP-PHASE-([a-z]+)/)?.[1];
			const cap = phase && caps.get(phase);
			if (!phase || !cap) return "Background work drained";
			const id = `check-${phase}`;
			if (chat.messages.some(message => message.role === "tool" && message.tool_call_id === id)) {
				return `Checked cap for ${phase}`;
			}
			const code = `
let admitted = [];
let refusal = '';
for (let index = 1; index <= ${cap + 1}; ++index) {
  try {
    const handle = await agent(${JSON.stringify(`E2E-CAP-CHILD-${phase}-`)} + index, { agent: 'task' });
    admitted.push(handle);
  } catch (error) {
    refusal = String(error);
    break;
  }
}
await write(${JSON.stringify(`capacity-${phase}.txt`)}, 'ADMITTED=' + admitted.length + '\\n' + refusal);
await wait(admitted, { raiseErrors: false });
print('Finished admitted background jobs');`;
			return [toolCall(id, "eval", { language: "js", code })];
		},
		{
			async: { ...(configuredCap === undefined ? {} : { maxJobs: configuredCap }), widgets: false },
			task: {
				completionProbe: false,
				crossInstance: false,
				workerThreads: 0, // All fixture agents share the product process; no subprocess farm.
				isolation: { enabled: false },
				agentModelOverrides: { task: "runtime-local/runtime-fixture" },
			},
		},
	);
	await startDaemon(t, fixture.env);
	t.defer(() => {
		for (const gate of gates.values()) gate.resolve("Child released");
	});
	const ui = await terminal(t, [...fixture.args, "--tools", "eval,task,wait", "--no-session"], {
		env: fixture.env,
		cols: 150,
	});
	await ui.wait("Runtime Fixture");
	for (const { name, cap, command, displayed } of phases) {
		t.step(`验证 ${name} 阶段实际接纳的后台任务与拒绝提示`);
		const gate = Promise.withResolvers<string>();
		gates.set(name, gate);
		if (command && displayed) {
			await submit(ui, command);
			await ui.wait(displayed);
		}
		try {
			await submit(ui, `E2E-CAP-PHASE-${name}`);
			const file = Bun.file(path.join(t.cwd, `capacity-${name}.txt`));
			await t.wait(() => file.exists(), "Eval 写下实际接纳数与拒绝原因");
			const outcome = await file.text();
			t.check(
				outcome.includes(`ADMITTED=${cap}\n`) && outcome.includes(`Background job limit reached (${cap})`),
				`第 ${cap + 1} 个后台任务被拒，已接纳 ${cap} 个`,
				outcome,
			);
			// Core admission is independent of per-provider sockets; don't wait for one socket per job.
			await t.wait(
				() =>
					Array.from(starts).filter(child => child.startsWith(`E2E-CAP-CHILD-${name}-`)).length >=
					Math.min(cap, 2),
				"已接纳的任务实际向本机模型发出请求",
			);
		} finally {
			gate.resolve("Child released");
		}
		await ui.wait(`Checked cap for ${name}`);
	}
	await quit(t, ui);
}

export default [
	test("两个终端没有内置重启命令，正常退出后仍能恢复本终端记录", async (t: Context) => {
		const fixture = await runtimeProvider(
			t,
			chat => {
				const text = chat.messages.filter(message => message.role === "user").at(-1)?.content;
				const request = JSON.stringify(text) ?? "";
				if (request.includes("/restart")) return "Literal slash request reached the local model";
				if (request.includes("E2E-FIRST-TERMINAL-RECORD")) return "First terminal wrote this answer";
				return "Auxiliary runtime fixture";
			},
			{ task: { crossInstance: false }, spelling: { autocomplete: "ngram" } },
		);
		await startDaemon(t, fixture.env);
		const id = randomUUID();
		const history = path.join(t.dir, "terminal-history");
		await fs.mkdir(history);
		const first = await terminal(t, [...fixture.args, "--session-id", id, "--session-dir", history], {
			env: fixture.env,
			cols: 150,
		});
		const second = await terminal(t, [...fixture.args, "--no-session"], { env: { OMP_OFFLINE: "0" }, cols: 150 });
		await Promise.all([first.wait("Runtime Fixture"), second.wait("Runtime Fixture")]);
		t.step("检查两个 OMP 实例由各自的 ConPTY 直接启动，没有重启管理层");
		const caseMarker = path.basename(t.dir);
		const script = `
$matching = @(Get-CimInstance Win32_Process -Filter "Name = '${path.basename(process.execPath)}' AND CommandLine LIKE '%${caseMarker}%'")
$hosts = @($matching | Where-Object { $_.CommandLine -match '[\\\\/]helpers[\\\\/]terminal\\.ts[ "\\t]' })
$frontends = @($matching | Where-Object {
	$_.CommandLine -notmatch '[\\\\/]helpers[\\\\/]terminal\\.ts[ "\\t]' -and
	$_.CommandLine -match '[\\\\/]src[\\\\/]cli\\.ts[ "\\t]' -and
	$_.CommandLine -match 'runtime-model-config\\.yml'
})
@{
	hosts = @($hosts | ForEach-Object { [int]$_.ProcessId })
	frontendParents = @($frontends | ForEach-Object { [int]$_.ParentProcessId })
} | ConvertTo-Json -Compress
`;
		const windows = t.env.SystemRoot || t.env.WINDIR || "C:\\Windows";
		const snapshot = await t.run([
			path.join(windows, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			script,
		]);
		t.check(snapshot.code === 0, "Windows 为本例提供进程关系快照", snapshot.stderr);
		const tree = JSON.parse(snapshot.stdout) as { hosts: number[]; frontendParents: number[] };
		t.equal(tree.hosts.length, 2);
		t.equal(
			tree.frontendParents.sort((a, b) => a - b),
			tree.hosts.sort((a, b) => a - b),
		);
		t.step("两个终端共用后台，普通词语仍能补全，/restart 不作为补全候选");
		await first.type("/resta");
		const typed = await first.wait("/resta");
		t.check(!typed.includes("/restart"), "原重启命令不出现在交互补全中", typed);
		await first.keys("ctrl+u");
		await second.type("please check t");
		await second.wait("please check t");
		await second.type("h");
		await second.wait(/please check th[a-z]+/i);
		await second.keys("right");
		await second.type("!");
		await second.wait(/please check th[a-z]+!/i);
		await second.keys("ctrl+u");
		await second.type("E2E-OTHER-TERMINAL-DRAFT");
		const other = await second.wait("E2E-OTHER-TERMINAL-DRAFT");
		t.check(!other.includes("/resta"), "另一终端仅显示自身草稿", other);
		t.step("提交原命令作为普通消息，再继续在同一终端输入");
		await submit(first, "/restart");
		await first.wait("Literal slash request reached the local model");
		await submit(first, "E2E-FIRST-TERMINAL-RECORD");
		const firstAnswer = await first.wait("First terminal wrote this answer");
		t.check(!firstAnswer.includes("E2E-OTHER-TERMINAL-DRAFT"), "两终端都能独立输入且无串话", firstAnswer);
		t.step("等终端完成会话持久化后，使用正常退出命令");
		const sessionFiles = new Bun.Glob(`**/*_${id}.jsonl`);
		let sessionFile = "";
		await t.wait(async () => {
			for await (const file of sessionFiles.scan({ cwd: history, absolute: true })) {
				const transcript = await Bun.file(file).text();
				if (
					transcript.includes("E2E-FIRST-TERMINAL-RECORD") &&
					transcript.includes("First terminal wrote this answer")
				) {
					sessionFile = file;
					return true;
				}
			}
			return false;
		}, "本次终端会话已落盘并包含用户消息和真实产品接收的回复");
		await quit(t, first);
		const resumed = await terminal(t, [...fixture.args, "--session-dir", history, "--resume", sessionFile], {
			env: fixture.env,
			cols: 150,
		});
		const restored = await resumed.wait("First terminal wrote this answer");
		t.check(
			restored.includes("E2E-FIRST-TERMINAL-RECORD") && !restored.includes("E2E-OTHER-TERMINAL-DRAFT"),
			"恢复原终端已保存的用户消息及回复",
			restored,
		);
		const chatUsers = fixture.chats.flatMap(chat => chat.messages.filter(message => message.role === "user"));
		t.check(
			!JSON.stringify(chatUsers).includes("E2E-OTHER-TERMINAL-DRAFT"),
			"未提交的另一终端草稿没有被转发",
			chatUsers,
		);
		await quit(t, resumed);
		await second.keys("ctrl+u");
		await quit(t, second);
	}),
	test("降低后台任务额度可拒绝额外派生任务，临时提高及恢复不改变持久额度", async (t: Context) => {
		await verifyBackgroundCaps(
			t,
			[
				{ name: "lowered", cap: 1 },
				{ name: "raised", cap: 2, command: "/maxconcurrency 2", displayed: "Max concurrent tasks: 2" },
				{ name: "reset", cap: 1, command: "/maxconcurrency reset", displayed: "Max concurrent tasks: 32" },
			],
			1,
		);
	}),
	test(
		"后台任务默认接纳 32 个，临时设为 100 后准确拒绝第 101 个",
		async (t: Context) => {
			await verifyBackgroundCaps(t, [
				{ name: "default", cap: 32 },
				{ name: "maximum", cap: 100, command: "/maxconcurrency 100", displayed: "Max concurrent tasks: 100" },
			]);
		},
		{ timeoutMs: 45_000 },
	),
];
