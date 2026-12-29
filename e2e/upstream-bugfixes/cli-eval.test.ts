import * as path from "node:path";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { localModel, modelReply } from "./cli-model-fixture";

export default [
	...([false, true] as const).map(abort =>
		test(`Python Eval 内核启动时${abort ? "主动中止不记为超时" : "超时返回超时标记"}`, async (t: Context) => {
			const started = path.join(t.cwd, "python-started");
			// Let the interpreter probe (-c) finish, then hold the real runner before its first cell.
			await Bun.write(
				path.join(t.cwd, "sitecustomize.py"),
				[
					"import pathlib, sys, time",
					"if sys.argv[0].endswith('.py'):",
					`    pathlib.Path(${JSON.stringify(started)}).touch()`,
					"    time.sleep(15)",
				].join("\n"),
			);
			const fixture = await localModel(
				t,
				chat =>
					chat.messages.some(message => message.role === "tool")
						? modelReply("Eval continuation")
						: modelReply("", {
								name: "eval",
								args: { language: "py", code: "print(42)", timeout: abort ? 20 : 2, title: "Python startup" },
							}),
				{ eval: { py: true, autoProvision: false } },
			);
			const client = await rpc(t, [...fixture.args, "--no-session"], { env: { PYTHONPATH: t.cwd } });
			t.step("等待解释器探测成功、真实 Python 内核开始启动");
			const prompt = await client.send({ type: "prompt", message: "Run the Python startup fixture" });
			t.check(prompt.success === true, "公开 RPC 接收到用户提示", prompt);
			await t.wait(() => Bun.file(started).exists(), "Python 内核进入启动等待");
			if (abort) {
				const response = await client.send({ type: "abort" });
				t.check(response.success === true, "启动期间接受用户中止", response);
			}
			await t.wait(
				() => client.events.some(event => event.type === "tool_execution_end" && event.toolName === "eval"),
				"收到 Eval 前台返回事件",
			);
			const ended = client.events.find(event => event.type === "tool_execution_end" && event.toolName === "eval");
			type EvalResult = {
				content?: { type: string; text?: string }[];
				details?: { timedOut?: boolean; isError?: boolean; async?: { state: string; jobId: string } };
			};
			const result = ended?.result as EvalResult | undefined;
			const job = result?.details?.async;
			if (job?.state === "running") {
				// A promoted call sends its terminal frame as an update, possibly before the foreground return.
				const terminal = () =>
					client.events.find(event => {
						if (event.type !== "tool_execution_update" || event.toolCallId !== ended?.toolCallId) return false;
						const frame = (event.partialResult as EvalResult | undefined)?.details?.async;
						return frame?.jobId === job.jobId && frame.state !== "running";
					});
				await t.wait(() => !!terminal(), "收到同一 Python Eval 后台任务的最终结果");
				const final = terminal()?.partialResult as EvalResult | undefined;
				const details = final?.details;
				t.check(
					!abort && details?.async?.state === "failed" && details.isError === true && details.timedOut === true,
					"后台启动超时报告失败并标记为超时",
					final,
				);
				return;
			}
			const cancelled = result?.content?.some(
				item => item.type === "text" && /abort|cancel|interrupt/i.test(item.text ?? ""),
			);
			t.check(
				ended?.isError === true &&
					result?.details !== undefined &&
					(abort ? cancelled === true && result.details.timedOut !== true : result.details.timedOut === true),
				abort ? "用户中止报告取消且不标记为超时" : "启动超时与普通失败可区分",
				ended,
			);
		}),
	),
	test("中止正在忙循环的 JS Eval 时，保留已同步打印的两行", async (t: Context) => {
		const started = path.join(t.cwd, "eval-started");
		const release = path.join(t.cwd, "eval-release");
		const printed = path.join(t.cwd, "eval-printed");
		const code = [
			'const fs = process.getBuiltinModule("node:fs");',
			'console.log("CLI_EVAL_FIRST_LINE");',
			`fs.writeFileSync(${JSON.stringify(started)}, "started");`,
			`while (!fs.existsSync(${JSON.stringify(release)})) await Bun.sleep(10);`,
			'console.log("CLI_EVAL_SECOND_LINE");',
			`fs.writeFileSync(${JSON.stringify(printed)}, "printed");`,
			"for (;;) {}",
		].join("\n");
		const fixture = await localModel(
			t,
			chat =>
				chat.messages.some(message => message.role === "tool")
					? modelReply("Eval continuation")
					: modelReply("", {
							name: "eval",
							args: { language: "js", code, timeout: 20, title: "CLI cancellation fixture" },
						}),
			{
				eval: { py: false, autoProvision: false },
			},
		);
		const client = await rpc(t, [...fixture.args, "--no-session"]);
		t.step("让独立进程执行受控的 JS Eval，等待第一行和启动标记后才放行第二行");
		const prompt = await client.send({ type: "prompt", message: "Run the local JavaScript cancellation fixture" });
		t.check(prompt.success === true, "公开 RPC 接收到用户提示", prompt);
		await t.wait(() => Bun.file(started).exists(), "被测 JS 代码在独立内核运行");
		await Bun.write(release, "continue");
		await t.wait(() => Bun.file(printed).exists(), "内核已打印第二行并进入忙循环");
		t.step("通过公开 RPC 中止当前轮次并核对 Eval 实际返回的文本");
		const abort = await client.send({ type: "abort" });
		t.check(abort.success === true, "正在运行的轮次接受中止", abort);
		await t.wait(
			() => client.events.some(event => event.type === "tool_execution_end" && event.toolName === "eval"),
			"收到 Eval 完成事件",
		);
		const ended = client.events.find(event => event.type === "tool_execution_end" && event.toolName === "eval");
		const result = ended?.result as { content?: { type: string; text?: string }[] } | undefined;
		const text =
			result?.content
				?.filter(item => item.type === "text")
				.map(item => item.text)
				.join("\n") ?? "";
		t.check(
			ended?.isError === true && /CLI_EVAL_FIRST_LINE\s+CLI_EVAL_SECOND_LINE/.test(text),
			"已中止且两行同步输出按顺序保留在工具结果，而非仅存在于输入代码",
			ended,
		);
	}),
];
