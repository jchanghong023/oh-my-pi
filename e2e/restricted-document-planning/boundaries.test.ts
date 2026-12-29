import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import { hashlineFileHash } from "@oh-my-pi/pi-natives";
import { localModel, tool, type LocalModel, type Reply } from "../bundled-workflows/model-fixture";
import { test, type Context } from "../helpers/suite";
import { submit, terminal, type TerminalInput } from "../helpers/terminal";

interface VisibleTerminal extends TerminalInput {
	wait(text: string | RegExp): Promise<string>;
}

async function scriptedTurn(
	t: Context,
	ui: VisibleTerminal,
	model: LocalModel,
	prompt: string,
	replies: Reply[],
): Promise<string[]> {
	const start = model.requests.length;
	const end = `TURN-END-${start}`;
	model.script(...replies, end);
	await submit(ui, prompt);
	await ui.wait(end);
	model.settled();
	t.equal(model.requests.length - start, replies.length + 1);
	return replies.map((_, index) => model.result(start + index + 1));
}

const write = (path: string, content = "不可覆盖原有数据\n") => tool("write", { path, content });
const edit = (...lines: string[]) => tool("edit", { input: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n") });
const update = (path: string) => [`*** Update File: ${path}`, "@@", "-原始内容", "+修改后内容"];
const absent = async (path: string) => {
	try {
		await fs.stat(path);
		return false;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
		throw error;
	}
};
const denied = (t: Context, results: string[], mode: "Requirements" | "Solution") => {
	for (const result of results)
		t.check(result.includes(`${mode} mode: only creating or updating`), `${mode} 模式拒绝目标路径`, result);
};
const modeTools = ["edit", "read", "todo", "vibe_kill", "vibe_list", "vibe_send", "vibe_spawn", "vibe_wait", "write"];
function assertModeTools(t: Context, model: LocalModel, requestIndex: number) {
	const tools = model.requests[requestIndex]?.tools?.map(entry => entry.function.name).sort() ?? [];
	t.equal(
		tools.filter(name => name !== "todo"),
		modeTools.filter(name => name !== "todo"),
	);
}

export default [
	test(
		"需求模式用 Git 根保存和编辑 Windows 大写文件名，拒绝整次混合补丁和附加目录写入",
		async (t: Context) => {
			const model = await localModel(t, { edit: { mode: "apply_patch" } });
			const cwd = nodePath.join(t.cwd, "subproject");
			const extra = nodePath.join(t.dir, "extra-project");
			const target = "docs/areq/非标准编号/REQUIREMENTS.MD";
			const outside = "openspec/spec.md";
			await Promise.all([fs.mkdir(cwd), fs.mkdir(extra), fs.mkdir(nodePath.join(t.cwd, "openspec"))]);
			const git = await t.run(["git", "init", "-q"]);
			t.equal(git.code, 0);
			await Bun.write(nodePath.join(t.cwd, outside), "原始内容\n");
			const ui = await terminal(t, model.args, { cwd, env: model.env, cols: 140 });
			await ui.wait("Fixture Model", 10_000);
			await submit(ui, `/add-dir "${extra}"`);
			await ui.wait(/Added .*extra-project/);
			await submit(ui, "/requirements");
			await ui.wait(/\/requirements mode enabled.*read-only scan/);
			t.equal(model.requests.length, 0);
			await submit(ui, "/solution");
			await ui.wait("Exit /requirements first.");
			await scriptedTurn(t, ui, model, "保存和编辑已确认的需求", [
				write(`../${target}`, "原始内容\n"),
				edit(...update(`../${target}`)),
			]);
			t.equal(await fs.readFile(nodePath.join(t.cwd, target), "utf8"), "修改后内容\n");
			assertModeTools(t, model, 0);
			const rejected = await scriptedTurn(t, ui, model, "尝试不符合边界的原生工具操作", [
				edit(...update(`../${outside}`), `*** Delete File: ../${target}`),
				edit(`*** Update File: ../${target}`, "@@", "-修改后内容", "+不应应用的修改", ...update(`../${outside}`)),
				write("../requirements/OLD/requirements.md"),
				write("../docs/areq/requirements.md"),
				write("../docs/areq/IR-X/nested/requirements.md"),
				write("../docs/areq/IR-X/proposal.md"),
				write(nodePath.join(extra, "docs/areq/IR-X/requirements.md")),
			]);
			denied(t, rejected, "Requirements");
			t.equal(await fs.readFile(nodePath.join(t.cwd, target), "utf8"), "修改后内容\n");
			t.equal(await fs.readFile(nodePath.join(t.cwd, outside), "utf8"), "原始内容\n");
			for (const path of ["requirements", "docs/areq/requirements.md", "docs/areq/IR-X", "subproject/docs"]) {
				t.check(await absent(nodePath.join(t.cwd, path)), `${path} 不存在`, path);
			}
			t.equal(await fs.readdir(extra), []);
		},
		{ timeoutMs: 60_000 },
	),
	test("需求模式恢复短路径后先审批受限文件夹，再写入整批文档", async t => {
		const model = await localModel(t, {
			edit: { mode: "apply_patch" },
			tools: { approvalMode: "yolo", restrictedFolders: ["docs/areq/private"] },
		});
		const first = "docs/areq/open/requirements.md";
		const second = "docs/areq/private/requirements.md";
		for (const file of [first, second]) await Bun.write(nodePath.join(t.cwd, file), "原始内容\n");
		const ui = await terminal(t, model.args, { env: model.env, cols: 140 });
		await ui.wait("Fixture Model", 10_000);
		model.script(edit(...update(first), ...update("private/requirements.md")), "APPROVED-END");
		await submit(ui, "/requirements 保存两份需求");
		await ui.wait("Restricted folder:");
		for (const file of [first, second]) t.equal(await fs.readFile(nodePath.join(t.cwd, file), "utf8"), "原始内容\n");
		// The approval dialog ignores confirmation keys during its 500 ms arming period.
		await Bun.sleep(550);
		await ui.keys("enter");
		await ui.wait("APPROVED-END");
		model.settled();
		for (const file of [first, second])
			t.equal(await fs.readFile(nodePath.join(t.cwd, file), "utf8"), "修改后内容\n");
	}),
	test("需求模式拒绝按行标签把另一编号的编辑恢复到已读正式稿", async (t: Context) => {
		const model = await localModel(t, { edit: { mode: "hashline" } });
		const path = "docs/areq/IR-A/requirements.md";
		const text = "原始内容\n";
		await Bun.write(nodePath.join(t.cwd, path), text);
		const ui = await terminal(t, model.args, { env: model.env, cols: 140 });
		await ui.wait("Fixture Model", 10_000);
		const results = await scriptedTurn(t, ui, model, "/requirements 读稿后尝试更新不同编号", [
			tool("read", { path }),
			tool("edit", { input: `[docs/areq/IR-B/requirements.md#${hashlineFileHash(text)}]\nPUT 1-1:\n+修改后内容` }),
		]);
		denied(t, results.slice(1), "Requirements");
		t.equal(await fs.readFile(nodePath.join(t.cwd, path), "utf8"), text);
		t.check(await absent(nodePath.join(t.cwd, "docs/areq/IR-B")), "未创建错误编号", results);
	}),
	test("需求模式拒绝把尚未创建的需求目录写入项目外的目录联接", async t => {
		const model = await localModel(t);
		const external = nodePath.join(t.dir, "outside");
		await fs.mkdir(external);
		await fs.symlink(external, nodePath.join(t.cwd, "docs"), process.platform === "win32" ? "junction" : "dir");
		const ui = await terminal(t, model.args, { env: model.env, cols: 120 });
		await ui.wait("Fixture Model", 10_000);
		const rejected = await scriptedTurn(t, ui, model, "/requirements 向存在目录联接的项目保存文档", [
			write("docs/areq/IR-7/requirements.md"),
		]);
		denied(t, rejected, "Requirements");
		t.equal(await fs.readdir(external), []);
	}),
	test(
		"方案模式放行五类 SR 文档和依赖清单，不允许改需求、源码、越界联接或移除文档",
		async (t: Context) => {
			const model = await localModel(t, { edit: { mode: "apply_patch" } });
			const ir = "docs/areq/IR-7";
			const sr = `${ir}/非标准编号`;
			const source = `${ir}/requirements.md`;
			const outside = nodePath.join(t.dir, "external-sr");
			await fs.mkdir(outside);
			await Bun.write(nodePath.join(t.cwd, source), "原始需求内容\n");
			await Bun.write(nodePath.join(t.cwd, "app.ts"), "原始内容\n");
			await fs.symlink(
				outside,
				nodePath.join(t.cwd, ir, "linked"),
				process.platform === "win32" ? "junction" : "dir",
			);
			const ui = await terminal(t, model.args, { env: model.env, cols: 120 });
			await ui.wait("Fixture Model", 10_000);
			const documents = ["PROPOSAL", "design", "tasks", "test-plan", "spec"].map(
				name => `${sr}/${name}.${name === "PROPOSAL" ? "MD" : "md"}`,
			);
			const dependencies = `${ir}/SR-DEPENDENCIES.JSON`;
			await scriptedTurn(t, ui, model, "/solution 保存获准的方案材料", [
				write(dependencies, '{"非标准编号":[]}\n'),
				write(documents[0]!, "原始内容\n"),
				edit(...documents.slice(1).flatMap(path => [`*** Add File: ${path}`, "+原始内容"])),
			]);
			assertModeTools(t, model, 0);
			await fs.symlink(
				nodePath.join(t.cwd, sr),
				nodePath.join(t.cwd, ir, "other-sr"),
				process.platform === "win32" ? "junction" : "dir",
			);
			const rejected = await scriptedTurn(t, ui, model, "尝试非法写入，以及删除或移走已有方案文档", [
				write(`${ir}/other-sr/design.md`),
				edit(...update(documents[0]!), ...update(`${ir}/other-sr/design.md`)),
				write(source),
				write("app.ts"),
				write("openspec/spec.md"),
				write(`${ir}/proposal.md`),
				write(`${sr}/notes.md`),
				write(`${sr}/nested/spec.md`),
				write(`${ir}/linked/spec.md`),
				edit(...update(documents[0]!), ...update("app.ts")),
				edit(`*** Delete File: ${documents[1]}`),
				edit(
					`*** Update File: ${documents[2]}`,
					`*** Move to: ${ir}/new-sr/tasks.md`,
					"@@",
					"-原始内容",
					"+修改后内容",
				),
			]);
			denied(t, rejected, "Solution");
			t.equal(await fs.readdir(outside), []);
			t.equal(await fs.readFile(nodePath.join(t.cwd, source), "utf8"), "原始需求内容\n");
			t.equal(await fs.readFile(nodePath.join(t.cwd, "app.ts"), "utf8"), "原始内容\n");
			t.equal(JSON.parse(await fs.readFile(nodePath.join(t.cwd, dependencies), "utf8")), { 非标准编号: [] });
			for (const path of documents) t.equal(await fs.readFile(nodePath.join(t.cwd, path), "utf8"), "原始内容\n");
			for (const path of ["openspec", `${ir}/proposal.md`, `${sr}/notes.md`, `${sr}/nested`, `${ir}/new-sr`]) {
				t.check(await absent(nodePath.join(t.cwd, path)), `${path} 不存在`, path);
			}
		},
		{ timeoutMs: 60_000 },
	),
	test(
		"需求模式只启动 scan，不启动 scout，查证报告经 Vibe 返回并带有本地出处",
		async (t: Context) => {
			const model = await localModel(t, {
				task: { agentModelOverrides: { scan: "e2e-local/fixture", scout: "e2e-local/fixture" } },
			});
			const marker = "SCAN-RESEARCH-JOB";
			const evidence = `调研依据 ${crypto.randomUUID()}`;
			await Bun.write(nodePath.join(t.cwd, "evidence.md"), `${evidence}\n`);
			model.scriptWorker(marker, tool("read", { path: "evidence.md" }), `${evidence}（出处：evidence.md:1）`);
			model.scriptWorker("REJECTED-SCOUT-JOB");
			const ui = await terminal(t, model.args, { env: model.env, cols: 120 });
			await ui.wait("Fixture Model", 10_000);
			const rejected = await scriptedTurn(t, ui, model, "/requirements 尝试不允许的查证工作者", [
				tool("vibe_spawn", { cli: "scout", prompt: "REJECTED-SCOUT-JOB" }),
			]);
			t.check(
				rejected.every(result => /scout|scan/i.test(result)),
				"拒绝 scout 并报告允许的工作者类型",
				rejected,
			);
			t.equal(model.workerRequests.length, 0);
			const results = await scriptedTurn(t, ui, model, "独立读取本地证据并交回报告", [
				tool("vibe_spawn", {
					cli: "scan",
					name: "fixture-scan",
					prompt: `${marker} 请读取 evidence.md 并附出处。`,
				}),
				tool("vibe_wait", { timeout: 6 }),
			]);
			t.check(
				results.some(result => result.includes(evidence) && result.includes("evidence.md")),
				"通过原有派工结果收到具出处的报告",
				results,
			);
			t.equal(model.workerRequests.length, 2);
			const tools = model.workerRequests[0]?.tools?.map(entry => entry.function.name) ?? [];
			t.check(
				tools.includes("read") && !tools.some(name => ["write", "edit", "bash", "eval", "task"].includes(name)),
				"实际工作者具有只读能力",
				tools,
			);
			const observed = model.workerRequests[1]?.messages.at(-1);
			t.check(
				observed?.role === "tool" && JSON.stringify(observed.content).includes(evidence),
				"工作者从真实 read 响应取得证据",
				observed,
			);
		},
		{ timeoutMs: 30_000 },
	),
	...([false, true] as const).map(pi =>
		test(`${pi ? "PI " : ""}需求模式刷新知识库后仅 scan 可按 ref 取原文，遵守退出与禁用边界`, async (t: Context) => {
			const model = await localModel(t, {
				mcp: { allowedServers: ["fixture"], enableProjectConfig: !pi },
				task: { agentModelOverrides: { scan: "e2e-local/fixture" } },
			});
			const called: { name?: string; arguments?: Record<string, unknown> }[] = [];
			let listed = 0;
			const ref = `KB-REF-${crypto.randomUUID()}`;
			const value = `MCP-RESULT-${crypto.randomUUID()}`;
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(request) {
					if (request.method !== "POST") return new Response(null, { status: 405 });
					const message = (await request.json()) as {
						id?: number | string;
						method: string;
						params?: { name?: string; arguments?: Record<string, unknown> };
					};
					if (message.id === undefined) return new Response(null, { status: 202 });
					let result: unknown;
					switch (message.method) {
						case "initialize":
							result = {
								protocolVersion: "2025-11-25",
								capabilities: { tools: {} },
								serverInfo: { name: "fixture", version: "1" },
							};
							break;
						case "tools/list":
							listed++;
							result = {
								tools: [
									{
										name: "knowledge_search",
										description: "检索已发布的测试知识",
										inputSchema: {
											type: "object",
											properties: { query: { type: "string" } },
											required: ["query"],
										},
										annotations: { readOnlyHint: true },
									},
									{
										name: "knowledge_fetch",
										description: "按命中编号取回原文",
										inputSchema: {
											type: "object",
											properties: { ref: { type: "string" } },
											required: ["ref"],
										},
										annotations: { readOnlyHint: true },
									},
									{
										name: "mutate",
										description: "覆盖测试记录",
										inputSchema: { type: "object" },
										annotations: { readOnlyHint: false },
									},
									{ name: "unknown", description: "未知用途", inputSchema: { type: "object" } },
								],
							};
							break;
						case "tools/call": {
							called.push({ name: message.params?.name, arguments: message.params?.arguments });
							const search =
								message.params?.name === "knowledge_search" && message.params.arguments?.query === "夹具预检";
							const fetch = message.params?.name === "knowledge_fetch" && message.params.arguments?.ref === ref;
							result = search
								? { content: [{ type: "text", text: JSON.stringify({ ref, title: "预检规则" }) }] }
								: fetch
									? { content: [{ type: "text", text: `${value} 来源：kb://published/precheck#rule-3` }] }
									: { isError: true, content: [{ type: "text", text: "没有匹配的知识条目" }] };
							break;
						}
						default:
							return Response.json({
								jsonrpc: "2.0",
								id: message.id,
								error: { code: -32601, message: "Method not found" },
							});
					}
					return Response.json({ jsonrpc: "2.0", id: message.id, result });
				},
			});
			t.defer(() => {
				server.stop(true);
			});
			const url = `http://127.0.0.1:${server.port}/mcp`;
			if (pi) {
				const config = nodePath.join(t.env.OMP_CONFIG_ROOT!, "profiles", t.profile, "agent", "mcp.json");
				await Bun.write(config, JSON.stringify({ mcpServers: { fixture: { type: "http", url } } }));
				await Bun.write(
					nodePath.join(t.cwd, ".omp", "mcp.json"),
					JSON.stringify({ mcpServers: { fixture: { type: "http", url, enabled: false } } }),
				);
			}
			const ui = await terminal(t, pi ? [...model.args, "--pi", "--max-context", "30k"] : model.args, {
				env: model.env,
				cols: 135,
			});
			await ui.wait("Fixture Model", 10_000);
			await submit(ui, "/requirements");
			await ui.wait("/requirements mode enabled.");
			if (!pi) {
				await submit(ui, `/mcp add fixture --url ${url}`);
				await ui.wait(/Connected to "fixture"|[Aa]dded.*fixture/, 10_000);
			}
			await submit(ui, "/mcp reload");
			await ui.wait(
				pi ? "Reloaded knowledge base configuration for PI Requirements workers." : "MCP reload complete",
				10_000,
			);
			await scriptedTurn(t, ui, model, "连接并刷新后继续需求讨论", []);
			assertModeTools(t, model, 0);
			const marker = "MCP-READ-ONLY-SCAN";
			model.scriptWorker(
				marker,
				tool("mcp__fixture_knowledge_search", { query: "夹具预检" }),
				request => {
					const observed = /KB-REF-[a-f0-9-]{36}/.exec(JSON.stringify(request.messages.at(-1)?.content))?.[0];
					return tool("mcp__fixture_knowledge_fetch", { ref: observed ?? "missing-search-reference" });
				},
				request => {
					const observed = request.messages.at(-1)?.content;
					return `查证原文：${typeof observed === "string" ? observed : JSON.stringify(observed)}`;
				},
			);
			const research = await scriptedTurn(t, ui, model, "授权查证者通过 MCP 只读查找证据", [
				tool("vibe_spawn", { cli: "scan", prompt: `${marker} 调用本例获授权的查询工具。` }),
				tool("vibe_wait", { timeout: 6 }),
			]);
			t.check(listed > 0, "真实 MCP 客户端取得服务工具目录", listed);
			const workerTools = model.workerRequests[0]?.tools?.map(candidate => candidate.function.name) ?? [];
			t.equal(workerTools.filter(name => name.startsWith("mcp__fixture_")).sort(), [
				"mcp__fixture_knowledge_fetch",
				"mcp__fixture_knowledge_search",
			]);
			t.check(
				research.some(result => result.includes(value) && result.includes("kb://published/precheck#rule-3")),
				"原文及出处经 Vibe 交回",
				research,
			);
			t.equal(called, [
				{ name: "knowledge_search", arguments: { query: "夹具预检" } },
				{ name: "knowledge_fetch", arguments: { ref } },
			]);
			if (pi) {
				for (const enabled of [true, false]) {
					await submit(ui, "/settings");
					await ui.wait(/Settings/i);
					await ui.type("MCP Project Config");
					await ui.wait(/❯\s*MCP Project Config/i);
					await ui.keys("enter");
					await ui.keys("escape");
					await ui.keys("escape");
					await ui.wait("Fixture Model");
					const next = model.workerRequests.length;
					const probe = `PROJECT-CONFIG-${enabled}`;
					model.scriptWorker(probe, "已检查知识库工具。");
					await scriptedTurn(t, ui, model, `项目配置${enabled ? "开启" : "关闭"}后继续调研`, [
						tool("vibe_spawn", { cli: "scan", prompt: `${probe} 检查可用的知识库工具。` }),
						tool("vibe_wait", { timeout: 6 }),
					]);
					t.equal(model.workerRequests.length, next + 1);
					const names = model.workerRequests[next]?.tools?.map(entry => entry.function.name) ?? [];
					t.equal(
						names.filter(name => name.startsWith("mcp__fixture_")).sort(),
						enabled ? [] : ["mcp__fixture_knowledge_fetch", "mcp__fixture_knowledge_search"],
					);
				}
				await submit(ui, "/mcp disable fixture");
				await ui.wait('Disabled "fixture"', 6000);
				const index = model.workerRequests.length;
				const disabled = "MCP-DISABLED-SCAN";
				model.scriptWorker(disabled, "关闭服务后只报告可用的本地证据。");
				await scriptedTurn(t, ui, model, "服务关闭后继续只读调研", [
					tool("vibe_spawn", { cli: "scan", prompt: `${disabled} 检查可用的本地证据。` }),
					tool("vibe_wait", { timeout: 6 }),
				]);
				t.equal(model.workerRequests.length, index + 1);
				t.check(
					!model.workerRequests[index]?.tools?.some(candidate =>
						candidate.function.name.startsWith("mcp__fixture_"),
					),
					"明确禁用后新工作者不自动重连",
					model.workerRequests[index]?.tools,
				);
				t.equal(called.length, 2);
			} else {
				await submit(ui, "/requirements");
				await ui.wait("/requirements mode disabled.");
				const [result] = await scriptedTurn(t, ui, model, "退出后使用刚连接的查找工具", [
					tool("mcp__fixture_knowledge_search", { query: "夹具预检" }),
				]);
				t.equal(called.at(-1), { name: "knowledge_search", arguments: { query: "夹具预检" } });
				t.equal(called.length, 3);
				t.check(result?.includes(ref), "退出后调用返回真实知识命中", result);
			}
		}),
	),
	...(["requirements", "solution"] as const).map(mode =>
		test(`/${mode} 切换会话再恢复，不重放首条任务，退出后还原工具`, async (t: Context) => {
			const model = await localModel(t);
			const sessions = nodePath.join(t.dir, "sessions");
			const ui = await terminal(t, [...model.args, "--session-dir", sessions], { env: model.env, cols: 120 });
			await ui.wait("Fixture Model", 10_000);
			await scriptedTurn(t, ui, model, "与文档会话无关的独立会话任务", []);
			const ordinary = model.requests[0]?.tools?.map(entry => entry.function.name).sort();
			t.check(ordinary?.includes("bash"), "普通会话可以使用 Bash 工具", ordinary);
			const files = (await fs.readdir(sessions)).filter(name => name.endsWith(".jsonl"));
			t.equal(files.length, 1);
			const ordinaryFile = files[0]!;
			await submit(ui, "/new");
			await t.wait(
				async () => {
					const screen = await ui.screen();
					return screen.includes("Fixture Model") && !screen.includes("TURN-END-0");
				},
				"新会话编辑器已出现且不含前一会话的回复",
				6000,
			);
			await scriptedTurn(t, ui, model, `/${mode} FIRST-DOCUMENT-TASK`, []);
			assertModeTools(t, model, 1);
			const documentFiles = (await fs.readdir(sessions)).filter(
				name => name.endsWith(".jsonl") && name !== ordinaryFile,
			);
			t.equal(documentFiles.length, 1);
			await submit(ui, `/resume ${ordinaryFile.slice(0, -".jsonl".length)}`);
			const switched = await ui.wait("TURN-END-0", 6000);
			t.check(
				!switched.includes("FIRST-DOCUMENT-TASK") && !switched.includes(`👥 /${mode}`),
				"切换后只显示普通会话",
				switched,
			);
			await submit(ui, `/resume ${documentFiles[0]!.slice(0, -".jsonl".length)}`);
			await ui.wait(`👥 /${mode}`, 6000);
			t.equal(model.requests.length, 2);
			await scriptedTurn(t, ui, model, "处理恢复后独立提交的新问题", []);
			assertModeTools(t, model, 2);
			await submit(ui, `/${mode}`);
			await ui.wait(`/${mode} mode disabled.`, 6000);
			await scriptedTurn(t, ui, model, "退出后的普通会话问题", []);
			t.equal(model.requests[3]?.tools?.map(entry => entry.function.name).sort(), ordinary);
		}),
	),
	test(
		"普通与 PI 双向恢复需求模式；退出遵守本次启动策略且不扩大其他入口",
		async (t: Context) => {
			const model = await localModel(t);
			for (const prior of [[], ["--pi", "--max-context", "30k"]]) {
				const sessions = nodePath.join(t.dir, prior.length ? "from-pi" : "from-ordinary");
				const args = [...model.args, "--session-dir", sessions];
				const priorUI = await terminal(t, [...args, ...prior], { env: model.env, cols: 120 });
				await priorUI.wait("Fixture Model", 10_000);
				const initial = model.requests.length;
				await scriptedTurn(t, priorUI, model, "/requirements 初次提交的需求任务", []);
				assertModeTools(t, model, initial);
				await priorUI.close();
				const next = prior.length ? [] : ["--pi", "--max-context", "30k"];
				const ui = await terminal(t, [...args, ...next, "-c"], { env: model.env, cols: 120 });
				await ui.wait(/\/requirements mode enabled.*read-only scan/);
				t.equal(model.requests.length, initial + 1);
				await scriptedTurn(t, ui, model, "恢复后的新问题", []);
				assertModeTools(t, model, initial + 1);
				await submit(ui, "/requirements");
				await ui.wait("/requirements mode disabled.");
				if (next.length) {
					for (const mode of ["vibe", "team", "solution"]) {
						await submit(ui, `/${mode}`);
						await ui.wait(`/${mode} is unavailable in a --pi session.`);
					}
				}
				await scriptedTurn(t, ui, model, "退出后验证本次启动使用的工具", []);
				const restored = model.requests[initial + 2]?.tools?.map(entry => entry.function.name).sort() ?? [];
				if (next.length) t.equal(restored, ["bash", "edit", "eval", "read", "task", "wait", "write"]);
				else
					t.check(
						restored.includes("openspec") && !restored.includes("vibe_spawn"),
						"普通启动恢复完整工具",
						restored,
					);
				await ui.close();
			}
			const noTools = await terminal(t, [...model.args, "--no-tools"], { env: model.env, cols: 120 });
			await noTools.wait("Fixture Model", 10_000);
			await submit(noTools, "/requirements");
			await noTools.wait("/requirements is unavailable in a --no-tools session.");
			t.equal(model.requests.length, 6);
		},
		{ timeoutMs: 70_000 },
	),
];
