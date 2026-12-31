import * as fs from "node:fs/promises";
import { createRequire } from "node:module";
import * as path from "node:path";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth/sqlite-credential-store";
import { getBaseConfigRoot } from "@oh-my-pi/pi-utils/dirs";
import { Database } from "bun:sqlite";
import type { Context } from "./suite";

const freeProvider = "opencode-go";
export const freeModel = `${freeProvider}/free`;
type ModelContext = Pick<Context, "root" | "dir" | "cwd" | "profile" | "env" | "signal" | "step" | "block">;
export const modelSessionDirectory = (t: Pick<Context, "dir">) => path.join(t.dir, "model-sessions");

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

/** Copy only the selected provider's active logins. Never open the daily DB for migration. */
async function copyModelLogin(t: ModelContext, agentDir: string, provider: string) {
	const source = path.join(getBaseConfigRoot(), "agent", "agent.db");
	// The registry can discover these providers without a login. Keep any configured login when present.
	const optional = ["ollama", "llama.cpp", "lm-studio", "local", "web"].includes(provider);
	if (optional && !(await exists(source))) return;
	type Login = { credential_type: string; data: string; salt: string | null; identity_key: string | null };
	let logins: Login[];
	try {
		using db = new Database(source, { readonly: true });
		logins = db
			.query<Login, [string]>(
				`SELECT credential_type, data, salt, identity_key FROM auth_credentials
				 WHERE provider = ? AND disabled_cause IS NULL ORDER BY id`,
			)
			.all(provider);
	} catch {
		t.block(`无法读取默认环境的 ${provider} 登录库，请检查登录和文件权限`);
	}
	if (!logins.length) {
		if (optional) return;
		t.block(`默认环境没有启用的 ${provider} 登录`);
	}
	await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
	t.signal.throwIfAborted();
	using db = new Database(path.join(agentDir, "agent.db"), { create: true });
	// Initialize the product schema on the disposable database only.
	new SqliteAuthCredentialStore(db, { borrowConnection: true }).close();
	const insert = db.prepare(
		"INSERT INTO auth_credentials (provider, credential_type, data, salt, identity_key) VALUES (?, ?, ?, ?, ?)",
	);
	for (const login of logins) insert.run(provider, login.credential_type, login.data, login.salt, login.identity_key);
}

export async function prepareModel(t: ModelContext, spec: string): Promise<string[]> {
	return prepareIsolatedModel(t, spec, freeModel);
}

/** Manual context comparisons only. Automatic tests always enter via prepareModel. */
export async function prepareContextRun(t: ModelContext, model = freeModel): Promise<string[]> {
	if (!/^[\w.-]+\/[^\s,*?]+$/.test(model)) t.block("请明确指定单个 provider/model");
	return prepareIsolatedModel(t, "context-run", model);
}

async function prepareIsolatedModel(t: ModelContext, spec: string, model: string): Promise<string[]> {
	const provider = model.slice(0, model.indexOf("/"));
	const bundledSkills = spec === "bundled-workflows" || spec === "context-run";
	t.step("检查真实模型与统计隔离");
	const base = t.env.OMP_CONFIG_ROOT;
	const home = t.env.USERPROFILE || t.env.HOME;
	if (
		process.platform !== "win32" ||
		!base ||
		!home ||
		base !== path.join(t.dir, "config") ||
		home !== path.join(t.dir, "home") ||
		!["debug1", "debug2"].includes(t.profile) ||
		t.env.OMP_PROFILE !== t.profile ||
		t.env.OMP_OFFLINE !== "0"
	) {
		t.block("真实模型启动需要 Windows、debug Profile、独立临时配置和 OMP_OFFLINE=0");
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
	for (const name of [".env", ".env.local", ".env.development", ".env.development.local", "bunfig.toml"]) {
		if (await exists(path.join(t.cwd, name))) t.block(`测试项目含有启动覆盖：${name}`);
	}
	if (bundledSkills) {
		// Only trust an empty direct child of the isolated HOME: no project ancestors to inherit.
		const project = await fs.realpath(t.cwd);
		if (path.dirname(project) !== (await fs.realpath(home)) || (await fs.readdir(project)).length !== 0) {
			t.block("内置 OpenSpec 技能只能在本例临时用户目录下新建的空项目中启用");
		}
	}
	t.signal.throwIfAborted();
	await copyModelLogin(t, path.join(base, "profiles", t.profile, "agent"), provider);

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
	const modelRoles = Object.fromEntries(MODEL_ROLE_IDS.map(role => [role, model]));
	const fallbackChains = Object.fromEntries(MODEL_ROLE_IDS.map(role => [role, []]));
	const agents = ["task", "tester", "reviewer", "scout"];
	if (spec === "context-run") agents.push("sonic", "scan", "security-reviewer");
	const preset = `e2e-${crypto.randomUUID()}`;
	const overlayPath = path.join(t.dir, "model-policy.yml");
	const sessions = modelSessionDirectory(t);
	await fs.mkdir(sessions, { recursive: true });
	t.signal.throwIfAborted();
	await Bun.write(
		overlayPath,
		JSON.stringify({
			enabledModels: [model],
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
			"task.agentModelOverrides": Object.fromEntries(agents.map(agent => [agent, model])),
			"task.prewalk": false,
			"task.disabledAgents": [],
			"task.agentMcp": Object.fromEntries(agents.map(agent => [agent, "none"])),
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
		model,
		"--models",
		model,
		...(bundledSkills ? [] : ["--untrusted-project", "--no-skills"]),
		// --no-extensions also suppresses bundled /review. Its project stays untrusted.
		...(spec === "personal-commands" ? [] : ["--no-extensions"]),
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
					(message.provider === freeProvider &&
						/\b(?:401|403|429|unauthori[sz]ed|invalid api key|authentication failed|rate limit(?:ed)?|usage limit)\b/i.test(
							error,
						)))
			)
				return true;
		} else if (goUnavailable(line)) return true;
	}
	return false;
}
