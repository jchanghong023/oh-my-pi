import * as path from "node:path";
import { test, type Context } from "../helpers/suite";

async function configValue(t: Context, profile: string, key: string, env: Record<string, string> = {}) {
	const result = await t.cli(["--profile", profile, "config", "get", key, "--json"], { env });
	t.check(result.code === 0, `成功读取 ${profile} 的 ${key}`, result);
	const setting = JSON.parse(result.stdout) as { key: string; value: unknown };
	t.equal(setting.key, key);
	return setting.value;
}

export default [
	test("绝对配置根保存设置，另一进程读取且其他配置档不受影响", async (t: Context) => {
		const root = path.join(t.dir, "absolute-config");
		const env = { OMP_CONFIG_ROOT: root };
		const key = "startup.setupWizard";
		t.step("读取启动向导默认设置并用公开命令只修改 work");
		t.equal(await configValue(t, "work", key, env), false);
		const write = await t.cli(["--profile", "work", "config", "set", key, "true"], { env });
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
