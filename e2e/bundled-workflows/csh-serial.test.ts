import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { submit } from "../restricted-document-planning/terminal-input";
import { localModel, type Reply, tool } from "./model-fixture";

const shellQuote = (text: string) => `'${text.replaceAll("'", `'"'"'`)}'`;

export default [
	test(
		"内网 Team 的 C Shell 串行入口核对真实外部命令、业务失败和仅重跑受影响步骤",
		async (t: Context) => {
			const bash = path.join(t.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe");
			if (!(await Bun.file(bash).exists())) t.block("实验需要已安装的 Git Bash 来启动隔离的 C Shell 外部程序替代件");
			const shim = path.join(t.dir, "csh");
			const code = path.join(t.dir, "record-csh.js");
			const input = path.join(t.cwd, "fixture flow.csh");
			const log = path.join(t.cwd, "business.jsonl");
			await Bun.write(input, "# 本地测试数据，不依赖公司安装\nsetenv PACKAGE_PHASE test\n");
			await Bun.write(
				shim,
				`#!/usr/bin/env bash\nexec ${shellQuote(process.execPath.replaceAll("\\", "/"))} ${shellQuote(code.replaceAll("\\", "/"))} "$@"\n`,
			);
			await fs.chmod(shim, 0o755);
			// External simulator only: no OMP internals are replaced and no real C Shell semantics are claimed.
			await Bun.write(
				code,
				String.raw`
import * as fs from 'node:fs';
const argv = process.argv.slice(2);
const log = ${JSON.stringify(log)};
const last = argv.at(-1) ?? '';
const [_, step] = /; (prepare|validate|deliver)$/.exec(last) ?? [];
const prior = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
const attempt = prior.filter(entry => entry.step === step).length + 1;
const predecessor = step === 'validate' ? 'prepare' : step === 'deliver' ? 'validate' : null;
const precondition = !predecessor || prior.some(entry => entry.step === predecessor && entry.outcome === 'OK');
const outcome = argv.length !== 2 || argv[0] !== '-c' || !step || !precondition || (step === 'validate' && attempt === 1) ? 'BUSINESS_FAIL' : 'OK';
fs.appendFileSync(log, JSON.stringify({ argv, cwd: process.cwd(), step, attempt, outcome }) + '\n');
console.log(step + ':' + attempt + ':' + outcome);
// Intentionally return zero even when validation's first business log indicates failure.
`,
			);
			const model = await localModel(t, {
				shellPath: bash,
				task: { isolation: { enabled: false }, agentModelOverrides: { sonic: "e2e-local/fixture" } },
				mcp: { allowedServers: ["fixture-no-mcp"] },
			});
			const phases = ["prepare", "validate", "validate", "deliver"];
			const markers = ["FIXTURE-PREPARE", "FIXTURE-VALIDATE-1", "FIXTURE-VALIDATE-2", "FIXTURE-DELIVER"];
			const names = ["prepare", "validate-first", "validate-repeat", "deliver"];
			for (const [index, step] of phases.entries()) {
				const command = `${shellQuote(shim.replaceAll("\\", "/"))} -c ${shellQuote(`source ${shellQuote(input.replaceAll("\\", "/"))}; ${step}`)}`;
				model.scriptWorker(markers[index]!, tool("bash", { command }), request => {
					const body = request.messages.at(-1)?.content;
					return typeof body === "string" ? body : JSON.stringify(body ?? []);
				});
			}
			const spawn = (index: number) =>
				tool("vibe_spawn", {
					cli: "fast",
					name: names[index]!,
					prompt: `${markers[index]}：在 ${t.cwd} 执行 ${input} 对应的 ${phases[index]} 阶段，以本次 business.jsonl 的新增记录确认为准。不要运行其他阶段。`,
				});
			const checked = ["prepare:1:OK", "validate:1:BUSINESS_FAIL", "validate:2:OK", "deliver:1:OK"];
			const follow =
				(index: number) =>
				(request: { messages: { role: string; content: unknown }[] }): Reply => {
					if (
						!JSON.stringify(request.messages.findLast(message => message.role === "tool")?.content)?.includes(
							checked[index]!,
						)
					)
						return "CSH-BUSINESS-EVIDENCE-MISSING";
					return index === phases.length - 1 ? "CSH-ALL-STEPS-VERIFIED" : spawn(index + 1);
				};
			model.script(
				spawn(0),
				tool("vibe_wait", { timeout: 5 }),
				follow(0),
				tool("vibe_wait", { timeout: 5 }),
				follow(1),
				tool("vibe_wait", { timeout: 5 }),
				follow(2),
				tool("vibe_wait", { timeout: 5 }),
				follow(3),
			);
			const env = { ...model.env, OMP_OFFLINE: "1", CLAUDE_CONFIG_DIR: path.join(t.dir, "absent-claude") };
			const ui = await terminal(t, [...model.args, "--only-mcp", "fixture-no-mcp"], { env, cols: 140 });
			await ui.wait("Fixture Model", 10_000);
			await submit(ui, "/team");
			await ui.wait(/👥 \/team|Vibe mode enabled/, 6_000);
			await submit(ui, `/skill:jch-run-csh-serial "${input}"`);
			const finished = await ui.wait(/CSH-ALL-STEPS-VERIFIED|CSH-BUSINESS-EVIDENCE-MISSING/, 20_000);
			if (!finished.includes("CSH-ALL-STEPS-VERIFIED")) {
				t.capture(
					"team-tool-results",
					JSON.stringify(model.requests.slice(1).map((_, index) => model.result(index + 1))),
				);
				t.capture(
					"worker-last-messages",
					JSON.stringify(model.workerRequests.map(request => request.messages.slice(-1))),
				);
			}
			t.check(
				finished.includes("CSH-ALL-STEPS-VERIFIED"),
				"等待工作者的真实日志证据再推进",
				model.requests.map((_, index) => model.result(index)).at(-1),
			);
			const rows = (await fs.readFile(log, "utf8"))
				.trim()
				.split("\n")
				.map(line => JSON.parse(line));
			t.equal(
				rows.map(row => `${row.step}:${row.attempt}:${row.outcome}`),
				checked,
			);
			for (const [index, row] of rows.entries()) {
				t.equal(path.resolve(row.cwd), path.resolve(t.cwd));
				t.equal(row.argv, ["-c", `source ${shellQuote(input.replaceAll("\\", "/"))}; ${phases[index]}`]);
			}
			t.check(
				model.requests[0]?.messages.some(message => JSON.stringify(message.content).includes("真正的 csh")),
				"手动技能经过真实 Team 入口提供给主代理",
				model.requests[0]?.messages.map(message => message.role),
			);
			model.settled();
		},
		{ timeoutMs: 55_000 },
	),
];
