import * as path from "node:path";
import { test, type CommandResult, type Context } from "../helpers/suite";

async function configValue(t: Context, profile: string, key: string, env: Record<string, string> = {}) {
	const result = await t.cli(["--profile", profile, "config", "get", key, "--json"], { env });
	t.check(result.code === 0, `成功读取 ${profile} 的 ${key}`, result);
	const setting = JSON.parse(result.stdout) as { key: string; value: unknown };
	t.equal(setting.key, key);
	return setting.value;
}

function startupFailure(t: Context, result: CommandResult, phase: string, reason: string) {
	t.check(result.code === 1 && result.stdout === "", "启动失败，退出码 1 且 stdout 为空", result);
	t.equal(result.stderr.match(/\[Fatal Error\]/g)?.length, 1);
	for (const detail of [phase, reason, "Version:", "Platform:", "Working directory:"]) {
		t.check(result.stderr.includes(detail), `stderr 包含 ${detail}`, result.stderr);
	}
}

export default [
	test("绝对配置根保存设置，另一进程读取且其他配置档不受影响", async (t: Context) => {
		const root = path.join(t.dir, "absolute-config");
		const env = { OMP_CONFIG_ROOT: root };
		const key = "compaction.thresholdPercent";
		t.step("分别读取默认阈值并用公开命令只修改 work");
		t.equal(await configValue(t, "work", key, env), 80);
		const write = await t.cli(["--profile", "work", "config", "set", key, "73"], { env });
		t.check(write.code === 0, "保存 work 专属设置", write);
		t.step("从新进程读取同一配置档及另一配置档，并核对实际落盘路径");
		t.equal(await configValue(t, "work", key, env), 73);
		t.equal(await configValue(t, "personal", key, env), 80);
		const saved = Bun.file(path.join(root, "profiles", "work", "agent", "config.yml"));
		t.check(await saved.exists(), "配置保存在显式根的 work 目录", saved.name);
	}),
	test("波浪号配置根展开到隔离的用户目录，后续启动恢复配置", async (t: Context) => {
		const env = { HOME: t.dir, USERPROFILE: t.dir, OMP_CONFIG_ROOT: "~/tilde-config" };
		const write = await t.cli(["--profile", "work", "config", "set", "lsp.enabled", "true"], { env });
		t.check(write.code === 0, "成功写入 ~/tilde-config", write);
		t.equal(await configValue(t, "work", "lsp.enabled", env), true);
		t.equal(
			await configValue(t, "work", "lsp.enabled", { ...env, OMP_CONFIG_ROOT: path.join(t.dir, "tilde-config") }),
			true,
		);
	}),
	test("默认关闭启动向导、语言服务和辅助提交，可显式保存开启设置", async (t: Context) => {
		for (const key of ["startup.setupWizard", "lsp.enabled", "commit.enabled"]) {
			t.step(`读取 ${key} 默认值并在 work 中显式开启`);
			t.equal(await configValue(t, "work", key), false);
			const write = await t.cli(["--profile", "work", "config", "set", key, "true"]);
			t.check(write.code === 0, `保存 ${key}=true`, write);
			t.equal(await configValue(t, "work", key), true);
		}
	}),
	test("顾问默认冷却三步，显式十步和关闭冷却均可保留", async (t: Context) => {
		const key = "advisor.immuneTurns";
		t.equal(await configValue(t, "work", key), 3);
		for (const value of [10, 0]) {
			const write = await t.cli(["--profile", "work", "config", "set", key, String(value)]);
			t.check(write.code === 0, "保存顾问冷却步数", write);
			t.equal(await configValue(t, "work", key), value);
		}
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
	test("非法配置档名称只在 stderr 提示纠正，不回显粘贴内容", async (t: Context) => {
		const marker = "e2e-private-profile-marker";
		const result = await t.cli([
			"--profile",
			`${marker}/${"a".repeat(500)}`,
			"config",
			"get",
			"compaction.enabled",
			"--json",
		]);
		startupFailure(t, result, "Startup phase: profile selection", "Invalid OMP profile");
		t.equal(result.stderr.match(/Invalid OMP profile/g)?.length, 1);
		t.check(
			result.stderr.includes('Use a name like "work"') && !result.stderr.includes(marker),
			"stderr 提供合法示例但不回显非法名称",
			result.stderr,
		);
	}),
	test("显式覆盖配置文件不存在时退出，JSON stdout 不受错误污染", async (t: Context) => {
		const result = await t.cli(["config", "list", "--json", "--config", path.join(t.dir, "missing.yml")]);
		startupFailure(t, result, "Startup phase: loading configuration", "Config overlay not found");
		t.check(
			result.stderr.includes("missing.yml") && result.stderr.includes("PI_DEBUG_STARTUP=1"),
			"报告故障文件与排查提示",
			result.stderr,
		);
	}),
	test("指定不存在的工作目录时启动失败，只在 stderr 指出故障路径", async (t: Context) => {
		const result = await t.cli(["--prepaint", "force", "--cwd", path.join(t.dir, "missing-project")]);
		startupFailure(t, result, "Startup phase:", "Cannot change working directory");
		t.check(result.stderr.includes("missing-project"), "指出无法进入的目录", result.stderr);
	}),
];
