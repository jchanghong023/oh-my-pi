import * as path from "node:path";
import { PROMPT_NAME, RESOURCE_URI, TOOL_NAME } from "../../packages/coding-agent/test/fixtures/delayed-catalog-mcp";
import { rpc } from "../helpers/rpc";
import { test, type Context } from "../helpers/suite";
import { runtimeProvider } from "./state-provider";

async function configValue(t: Context, profile: string, key: string, env: Record<string, string> = {}) {
	const result = await t.cli(["--profile", profile, "config", "get", key, "--json"], { env });
	t.check(result.code === 0, `成功读取 ${profile} 的 ${key}`, result);
	const setting = JSON.parse(result.stdout) as { key: string; value: unknown };
	t.equal(setting.key, key);
	return setting.value;
}

function knowledgeOverride(source: "user" | "project") {
	const scenario = source === "user" ? "查询同名覆盖的知识服务" : "使用项目发现的知识服务";
	return test(`内网打印和 RPC 模式${scenario}`, async (t: Context) => {
		const fixture = await runtimeProvider(t, () => "Unexpected model request");
		const server = path.resolve(import.meta.dir, "../../packages/coding-agent/test/fixtures/delayed-catalog-mcp.ts");
		if (source === "user") {
			await Bun.write(
				path.join(t.env.OMP_CONFIG_ROOT!, "profiles", t.profile, "agent", "mcp.json"),
				JSON.stringify({ mcpServers: { knowledge: { type: "stdio", command: process.execPath, args: [server] } } }),
			);
		} else {
			await Bun.write(
				path.join(t.cwd, "opencode.json"),
				JSON.stringify({ mcp: { knowledge: { type: "local", command: [process.execPath, server] } } }),
			);
		}
		const args = [...fixture.args, "--no-session"];
		const client = await rpc(t, args, { env: fixture.env });
		for (const [verb, expected] of [
			["list", "knowledge | stdio | enabled"],
			["test knowledge", TOOL_NAME],
			["resources", `knowledge/${RESOURCE_URI}`],
			["prompts", `knowledge/${PROMPT_NAME}`],
		] as const) {
			const message = `/mcp ${verb}`;
			const start = client.events.length;
			const response = await client.send({ type: "prompt", message });
			t.check(response.success === true, `RPC 接纳 ${message}`, response);
			t.equal(response.data, { agentInvoked: false });
			const events = client.events.slice(start);
			t.check(
				events.some(event => event.type === "command_output" && String(event.text).includes(expected)),
				`RPC 本地查询 ${message} 返回 ${expected}`,
				events,
			);
			const result = await t.cli([...args, "-p", message], { env: fixture.env });
			t.check(result.code === 0 && result.stderr.includes(expected), `打印 ${message} 返回 ${expected}`, result);
		}
		t.equal(fixture.chats.length, 0);
	});
}

export default [
	test("内网打印模式列出默认知识服务", async (t: Context) => {
		const fixture = await runtimeProvider(t, () => "Unexpected model request");
		const result = await t.cli([...fixture.args, "--no-session", "-p", "/mcp list"], { env: fixture.env });
		t.check(result.code === 0, "打印 MCP 服务列表", result);
		t.check(
			result.stderr.includes("knowledge | http | enabled | http://10.239.93.104:9333/mcp [builtin]"),
			"列出内网默认知识服务及其地址",
			result.stderr,
		);
		t.equal(fixture.chats.length, 0);
	}),
	knowledgeOverride("user"),
	knowledgeOverride("project"),
	test("绝对配置根保存设置，另一进程读取且其他配置档不受影响", async (t: Context) => {
		const root = path.join(t.dir, "absolute-config");
		const env = { OMP_CONFIG_ROOT: root };
		const key = "startup.setupWizard";
		t.step("读取启动向导默认设置并用公开命令只修改 work");
		t.equal(await configValue(t, "work", key, env), false);
		const write = await t.cli(["--profile=work", "config", "set", key, "true"], { env });
		t.check(write.code === 0, "保存 work 专属设置", write);
		t.step("从新进程读取同一配置档及另一配置档，并核对实际落盘路径");
		t.equal(await configValue(t, "work", key, env), true);
		t.equal(await configValue(t, "personal", key, env), false);
		const saved = Bun.file(path.join(root, "profiles", "work", "agent", "config.yml"));
		t.check(await saved.exists(), "配置保存在显式根的 work 目录", saved.name);
	}),
	test("启动显式选 work 只读取其配置覆盖，不继承 personal 覆盖", async t => {
		const root = path.join(t.dir, "selection-config");
		await Promise.all([
			Bun.write(path.join(root, "profiles", "personal", "agent", ".env"), "PI_CONFIG_FILES=personal.yml\n"),
			Bun.write(path.join(root, "profiles", "work", "agent", ".env"), "PI_CONFIG_FILES=work.yml\n"),
			Bun.write(path.join(t.cwd, "personal.yml"), "compaction:\n  enabled: true\n"),
			Bun.write(path.join(t.cwd, "work.yml"), "compaction:\n  enabled: false\n"),
		]);
		const env = { OMP_CONFIG_ROOT: root, OMP_PROFILE: "personal" };
		t.equal(await configValue(t, "personal", "compaction.enabled", env), true);
		t.equal(await configValue(t, "work", "compaction.enabled", env), false);
	}),
];
