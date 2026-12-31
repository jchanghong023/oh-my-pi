import * as nodePath from "node:path";
import { modelBlocked, modelSessionDirectory, modelSessionEntries } from "../helpers/model";
import { type Context, test } from "../helpers/suite";
import { submit, terminal } from "../helpers/terminal";

interface Entry {
	type: string;
	customType?: string;
	data?: { objective: string; tokensUsed: number };
	message?: {
		role: string;
		stopReason?: string;
		toolName?: string;
		isError?: boolean;
		content: string | { text?: string }[];
		details?: { op?: string; goal?: { status: string }; completionBudgetReport?: string | null };
	};
}

async function monitorRelease(t: Context) {
	const file = nodePath.join(t.cwd, "acceptance.txt");
	await Bun.write(file, "pending");
	const id = crypto.randomUUID();
	const ui = await terminal(t, ["--no-title", "--session-id", id, "--tools", "read,ask"], { cols: 150, rows: 65 });
	const startup = await ui.wait(new RegExp(`π-${t.profile} >`), 15_000);
	if (modelBlocked(startup) || startup.includes("No model selected.")) t.block("无法选用 opencode-go/free");
	let journal = "";
	async function entries() {
		if (!journal) {
			for await (const path of new Bun.Glob(`*_${id}.jsonl`).scan({
				cwd: modelSessionDirectory(t),
				absolute: true,
			})) {
				journal = path;
			}
		}
		const records = journal ? await modelSessionEntries<Entry>(journal) : [];
		const last = records.findLast(entry => entry.message?.role === "assistant")?.message;
		if (last?.stopReason === "error") {
			if (modelBlocked(JSON.stringify({ type: "message_end", message: last }))) {
				t.block("没有可用的 opencode-go/free 免费候选或凭据");
			}
			t.check(false, "模型正常响应", last);
		}
		return records;
	}
	const objective =
		"每轮读取 acceptance.txt；pending 时只汇报进度并结束本轮，等自动续跑；通过后报告发布编号并用 goal 完成目标。";
	await submit(ui, `/goal-autopilot ${objective}`);
	await t.wait(async () => {
		const records = await entries();
		return (
			records.some(
				({ message }) =>
					message?.toolName === "read" && !message.isError && JSON.stringify(message.content).includes("pending"),
			) && records.findLast(entry => entry.message?.role === "assistant")?.message?.stopReason === "stop"
		);
	}, "真实模型查到发布待验收，结束本轮并保留目标");
	return { ui, file, objective, entries };
}

export default [
	test(
		"无人值守目标自动续跑、复核验收结果并报告完成用量",
		async (t: Context) => {
			const { ui, file, objective, entries } = await monitorRelease(t);
			const release = `RC-${crypto.randomUUID().slice(0, 8)}`;
			await Bun.write(file, `验收通过，发布编号 ${release}`);
			await ui.wait("无人值守执行", 30_000);
			let continuation = -1;
			await t.wait(async () => {
				continuation = (await entries()).findIndex(
					entry => entry.type === "custom_message" && entry.customType === "goal-continuation",
				);
				return continuation >= 0;
			}, "自动续跑已记入会话");
			await t.wait(async () => {
				const records = (await entries()).slice(continuation + 1);
				const completed = records.find(entry => entry.customType === "goal-completed");
				const resumed = records.flatMap(entry => entry.message ?? []);
				const last = resumed.at(-1);
				if (!completed || last?.role !== "assistant" || last.stopReason !== "stop") return false;
				t.check(
					completed.data?.objective === objective && completed.data.tokensUsed > 0,
					"原目标完成并记录用量",
					completed,
				);
				t.check(
					resumed.some(
						message =>
							message.toolName === "read" &&
							!message.isError &&
							JSON.stringify(message.content).includes(release),
					),
					"自动续跑后实际读取新发布编号",
					release,
				);
				const requests = resumed.filter(
					message => message.toolName === "goal" && !message.isError && message.details?.op === "complete",
				);
				t.check(
					requests.length === 2 && requests[0]?.details?.goal?.status === "active",
					"首次申请后仍在复核，复核后再次申请完成",
					requests,
				);
				const reports = requests.filter(message => message.details?.completionBudgetReport);
				t.check(
					reports.length === 1 && reports[0]?.details?.goal?.status === "complete",
					"复核通过后仅报告一次用量",
					reports,
				);
				const text = resumed
					.filter(message => message.role === "assistant")
					.map(({ content }) =>
						typeof content === "string" ? content : content.map(block => block.text).join(""),
					)
					.join("\n");
				t.check(text.includes(release), "回复包含续跑后才可读取的发布编号", text);
				return true;
			}, "等待无人值守目标复核完成");
		},
		{ kind: "model", timeoutMs: 180_000 },
	),
	test(
		"设置无人值守目标预算、暂停、恢复并删除目标",
		async (t: Context) => {
			const { ui, objective } = await monitorRelease(t);
			const command = (args: string) => submit(ui, `/goal-autopilot ${args}`);
			await command("budget 200000");
			await ui.wait("Goal budget set to 200000.");
			await command("show");
			const active = await ui.wait(`Objective: ${objective}`);
			t.check(/Status: active/.test(active) && /200[,.\s]?000/.test(active), "原目标及显式预算可在详情查看", active);
			await command("pause");
			await ui.wait("Goal mode paused.");
			await command("resume");
			await ui.wait("Goal mode resumed.");
			await command("drop");
			await ui.wait("Drop goal?");
			await ui.keys("enter");
			await ui.wait("Goal dropped.");
		},
		{ kind: "model" },
	),
];
