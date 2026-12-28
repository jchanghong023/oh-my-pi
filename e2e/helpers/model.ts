import * as fs from "node:fs/promises";
import { createRequire } from "node:module";
import * as path from "node:path";
import { YAML } from "bun";
import { Database } from "bun:sqlite";
import type { Context } from "./suite";

const provider = "opencode-go";
export const freeModel = `${provider}/free`;
export const modelSessionDirectory = (t: Context) => path.join(t.dir, "model-sessions");

/** A worker can be registered before its file exists, or still be appending the last record. */
export async function modelSessionEntries<T>(filename: string): Promise<T[]> {
	let data: Uint8Array;
	try {
		data = await Bun.file(filename).bytes();
	} catch (error) {
		if (absent(error)) return [];
		throw error;
	}
	const end = data.lastIndexOf(10) + 1;
	if (!end) return [];
	const { values, error } = Bun.JSONL.parseChunk(data, 0, end);
	if (error) throw error;
	return values as T[];
}

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function absent(error: unknown): boolean {
	return record(error).code === "ENOENT";
}

async function exists(file: string): Promise<boolean> {
	try {
		await fs.lstat(file);
		return true;
	} catch (error) {
		if (absent(error)) return false;
		throw error;
	}
}

async function checkLocalProfile(t: Context, profileRoot: string, agentDir: string, base: string, home: string) {
	// Bare OMP startup reads dotenv before the settings overlay. Refuse it rather than
	// evaluating credential commands, proxy/endpoint overrides, or extra Bun options.
	const dotenvDirs = [home, base, path.join(base, "agent"), profileRoot, agentDir, t.cwd];
	for (const file of new Set(dotenvDirs.map(dir => path.join(dir, ".env")))) {
		try {
			const stat = await fs.lstat(file);
			if (!stat.isFile() || stat.size !== 0) t.block(`无法在模型启动前隔离 dotenv：${file}`);
		} catch (error) {
			if (!absent(error)) throw error;
		}
	}
	for (const name of [".env.local", ".env.development", ".env.development.local", "bunfig.toml"]) {
		if (await exists(path.join(t.cwd, name))) t.block(`测试项目含有启动覆盖：${name}`);
	}
	if (await exists(path.join(home, ".bunfig.toml"))) t.block("本机 Bun 全局配置可能为本例注入 preload");
	for (const name of ["models.yml", "models.yaml", "models.json", "settings.json"]) {
		if (await exists(path.join(agentDir, name))) {
			t.block(`长期 Profile 含有无法由启动参数隔离的模型覆盖或旧配置：${name}`);
		}
	}
	// Native user agents can override the bundled agents even with --no-extensions.
	const agents = await fs.readdir(path.join(agentDir, "agents")).catch(error => {
		if (absent(error)) return [];
		throw error;
	});
	if (agents.length) t.block("长期 Profile 含有自定义代理，无法仅使用本例限定的派工路由");

	for (const name of ["config.yml", "config.yaml"]) {
		let parsed: unknown;
		try {
			parsed = YAML.parse(await fs.readFile(path.join(agentDir, name), "utf8"));
		} catch (error) {
			if (absent(error)) continue;
			t.block(`无法安全审核长期 Profile 的 ${name}`);
		}
		if (parsed != null && (typeof parsed !== "object" || Array.isArray(parsed))) {
			t.block(`长期 Profile 的 ${name} 不是配置映射`);
		}
		const config = record(parsed);
		// Broker discovery deliberately uses persisted config, not the --config overlay.
		if (config["auth.broker.url"] || record(config.auth)["broker.url"] || record(record(config.auth).broker).url) {
			t.block("长期 Profile 配置了认证代理；真实模型验收不连接或向其报告用量");
		}
		return config;
	}
	// Without YAML, OMP may migrate old settings out of the named profile DB
	// before applying the overlay. Only inspect whether that settings table has
	// rows; never read credential rows or open the shared login database.
	const dbPath = path.join(agentDir, "agent.db");
	if (await exists(dbPath)) {
		let hasLegacySettings: boolean;
		try {
			using db = new Database(dbPath, { readonly: true });
			hasLegacySettings =
				db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='settings'").get() != null &&
				db.query("SELECT 1 FROM settings LIMIT 1").get() != null;
		} catch {
			t.block("无法以只读方式判断长期 Profile 是否含有旧设置");
		}
		if (hasLegacySettings) t.block("长期 Profile 含有待迁移的旧设置；验收不触发迁移");
	}
	return {};
}

/** Constrain the real CLI without editing the long-lived Profile or its shared login. */
export async function prepareModel(t: Context, bundledSkills = false): Promise<string[]> {
	t.step("检查真实模型与统计隔离");
	const base = t.env.OMP_CONFIG_ROOT;
	const home = t.env.USERPROFILE || t.env.HOME;
	if (
		process.platform !== "win32" ||
		!base ||
		!home ||
		!path.isAbsolute(base) ||
		!path.isAbsolute(home) ||
		!["debug1", "debug2"].includes(t.profile) ||
		t.env.OMP_PROFILE !== t.profile ||
		t.env.OMP_OFFLINE !== "0"
	) {
		t.block("真实模型启动需要 Windows、长期 debug Profile、本机配置根和 OMP_OFFLINE=0");
	}
	if (
		Object.keys(t.env).some(key =>
			/^(?:OMP_AUTH_BROKER_|PI_AUTH_BROKER_|PI_CONFIG_FILES$|BUN_OPTIONS$|NODE_OPTIONS$|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$)/i.test(
				key,
			),
		)
	) {
		t.block("真实模型环境含有认证代理、网络代理或启动配置覆盖");
	}
	const profileRoot = path.join(base, "profiles", t.profile);
	const agentDir = path.join(profileRoot, "agent");
	const config = await checkLocalProfile(t, profileRoot, agentDir, base, home);
	if (!(await exists(path.join(base, "agent", "agent.db")))) {
		t.block("未找到共享登录库；请通过正常 OMP 登录配置 OpenCode Go");
	}
	if (bundledSkills) {
		// Bundled OpenSpec skills are tagged project-level. Do not lift the project
		// trust guard if OMP could discover settings from this directory or an ancestor.
		const project = await fs.realpath(t.cwd);
		if (path.dirname(project) !== (await fs.realpath(t.dir)) || (await fs.readdir(project)).length !== 0) {
			t.block("内置 OpenSpec 技能只能在本例新建的空项目中启用");
		}
		// Like OMP project discovery, exclude the user's own .omp from project ancestors.
		const homeDir = await fs.realpath(home);
		for (let dir = project; path.relative(homeDir, dir) !== ""; dir = path.dirname(dir)) {
			if (await exists(path.join(dir, ".omp"))) t.block(`内置技能项目可能继承配置：${dir}`);
			if (path.dirname(dir) === dir) break;
		}
	}

	// Resolve constants from the checkout under test, not the runner's host workspace.
	const requireProduct = createRequire(path.join(t.root, "package.json"));
	const { providerEntries }: { providerEntries(): Record<string, unknown> } = requireProduct(
		path.join(t.root, "packages/catalog/src/compat/providers.ts"),
	);
	const { MODEL_ROLE_IDS }: { MODEL_ROLE_IDS: readonly string[] } = requireProduct(
		path.join(t.root, "packages/coding-agent/src/config/model-roles.ts"),
	);
	const disabledProviders = Object.keys(providerEntries()).filter(id => id !== provider);
	disabledProviders.push("company", "omp-plugins", "claude-plugins");
	if (bundledSkills) {
		disabledProviders.push(
			"native",
			"agents",
			"agent-plugins",
			"claude",
			"codex",
			"opencode",
			"omp-managed",
			"skillshare",
		);
	}
	const modelRoles = Object.fromEntries(
		[...MODEL_ROLE_IDS, ...Object.keys(record(config.modelRoles))].map((role: string) => [role, freeModel]),
	);
	const settingKeys = (group: string, name: string) =>
		new Set([
			...Object.keys(record(config[`${group}.${name}`])),
			...Object.keys(record(record(config[group])[name])),
		]);
	const mapAgents = (name: string, value: string) =>
		Object.fromEntries([...settingKeys("task", name)].map(agent => [agent, value]));
	const fallbackChains = Object.fromEntries(
		[...Object.keys(modelRoles), ...settingKeys("retry", "fallbackChains")].map(role => [role, []]),
	);
	const agentModelOverrides = mapAgents("agentModelOverrides", freeModel);
	const agentMcp = mapAgents("agentMcp", "none");
	for (const agent of ["task", "tester", "reviewer", "scout"]) {
		agentModelOverrides[agent] = freeModel;
		agentMcp[agent] = "none";
	}
	const preset = `e2e-${crypto.randomUUID()}`;
	const overlayPath = path.join(t.dir, "model-policy.yml");
	const sessions = modelSessionDirectory(t);
	await fs.mkdir(sessions, { recursive: true });
	// --session-dir leaves GC markers in the named profile, not in the session tree.
	// Remove only regular markers whose exact destination belongs to this case.
	t.defer(async () => {
		const registry = path.join(agentDir, "custom-session-files");
		const markers = await fs.readdir(registry, { withFileTypes: true }).catch(error => {
			if (absent(error)) return [];
			throw error;
		});
		for (const marker of markers) {
			if (!marker.isFile() || !/^[a-f0-9]{7}$/.test(marker.name)) continue;
			const file = path.join(registry, marker.name);
			const target = await Bun.file(file).text();
			if (path.resolve(target).startsWith(sessions + path.sep)) await fs.unlink(file);
		}
	});
	await Bun.write(
		overlayPath,
		JSON.stringify({
			enabledModels: [freeModel],
			disabledProviders,
			modelRoles,
			modelPresets: { [preset]: { modelRoles } },
			modelRoleStorage: "session",
			"retry.modelFallback": false,
			"retry.fallbackChains": fallbackChains,
			"retry.usageAwareFallback": false,
			"retry.waitForUsageReset": false,
			"contextPromotion.enabled": false,
			"usage.refreshInterval": "off",
			"task.perCallModel": "off",
			"task.isolation.enabled": false,
			"task.crossInstance": false,
			"task.agentModelOverrides": agentModelOverrides,
			"task.agentAdvisor": mapAgents("agentAdvisor", "off"),
			"task.agentPrewalk": mapAgents("agentPrewalk", "off"),
			"task.agentPrewalkAuto": mapAgents("agentPrewalkAuto", "off"),
			"task.prewalk": false,
			"task.disabledAgents": [],
			"task.agentMcp": agentMcp,
			"mcp.enableProjectConfig": false,
			"autolearn.enabled": false,
			"memory.backend": "off",
			"advisor.enabled": false,
			"async.printWake": true,
			"launch.enabled": false,
			...(bundledSkills && {
				skillful: true,
				"skills.manualSkills": [],
				"skills.enabled": true,
				"skills.enableSkillCommands": true,
				"skills.customDirectories": [],
				"skills.ignoredSkills": [],
				"skills.includeSkills": [],
			}),
			"marketplace.autoUpdate": false,
			"telemetry.otlpExportEnabled": false,
			"workspace.additionalDirectories": [],
		}),
	);
	return [
		"--config",
		overlayPath,
		"--cwd",
		t.cwd,
		"--session-dir",
		sessions,
		"--preset",
		preset,
		"--model",
		freeModel,
		"--models",
		freeModel,
		...(bundledSkills ? [] : ["--untrusted-project", "--no-skills"]),
		"--no-extensions",
		"--no-context-files",
		"--no-rules",
		"--no-judge",
		"--no-spotlight",
		"--no-prewalk",
		"--no-lsp",
		"--only-mcp",
		`e2e-none-${crypto.randomUUID()}`,
	];
}

function goUnavailable(message: string): boolean {
	return /\b(?:no models? available(?: for this selection)?|no default model selected)\b|\bmodel\s+["']?opencode-go\/free["']?\s+(?:not found|is unavailable)\b|\b(?:no|missing|invalid)\s+(?:usable\s+)?(?:api key|credentials?)\b.{0,64}\bopencode-go\b|\bopencode-go\b.{0,96}\b(?:no (?:usable )?(?:api key|credentials?|free (?:models?|candidates?))|invalid api key)\b|\bno (?:usable |available |eligible )?free (?:models?|candidates?)\b/i.test(
		message,
	);
}

export function modelBlocked(output: string): boolean {
	for (const line of Bun.stripANSI(output).split(/\r?\n/)) {
		if (line.trimStart().startsWith("{")) {
			let event: Record<string, unknown>;
			try {
				event = record(JSON.parse(line));
			} catch {
				continue;
			}
			const message = record(event.message);
			if (event.type !== "message_end" || message.role !== "assistant" || message.stopReason !== "error") continue;
			const error = message.errorMessage;
			if (
				typeof error === "string" &&
				(goUnavailable(error) ||
					(message.provider === provider &&
						/\b(?:401|403|429|unauthori[sz]ed|invalid api key|authentication failed|rate limit(?:ed)?|usage limit)\b/i.test(
							error,
						)))
			)
				return true;
		} else if (goUnavailable(line)) return true;
	}
	return false;
}
