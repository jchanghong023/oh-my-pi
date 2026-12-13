import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { getEnvironmentData, isMainThread, setEnvironmentData } from "node:worker_threads";
import { logger } from "@oh-my-pi/pi-utils";
import { resolveClaudePaths } from "./claude-paths";

export const COMPANY_PROVIDER_ID = "company";

/** Startup Claude credentials for the company intranet gateway. Never logged or serialized. */
export interface CompanyConfig {
	readonly baseUrl: string;
	readonly embeddings?: Readonly<CompanyEmbeddingConfig>;
	readonly token: string;
}

interface CompanyEmbeddingConfig {
	readonly baseUrl: string;
	readonly apiKey: string;
}

function parseServiceBaseUrl(value: string): string | undefined {
	try {
		const endpoint = new URL(value);
		if (
			(endpoint.protocol === "http:" || endpoint.protocol === "https:") &&
			!endpoint.username &&
			!endpoint.password &&
			!/[?#]/.test(endpoint.href)
		) {
			return endpoint.href.replace(/\/+$/, "");
		}
	} catch {
		// An invalid service URL is unavailable.
	}
	return undefined;
}

function readEmbeddingConfig(environment: Record<string, unknown>): Readonly<CompanyEmbeddingConfig> | undefined {
	const url = environment.OMP_COMPANY_EMBEDDING_API_URL;
	const apiKey = environment.OMP_COMPANY_EMBEDDING_API_KEY;
	if (typeof url !== "string" || typeof apiKey !== "string" || !apiKey.trim() || /[\r\n]/.test(apiKey)) {
		return undefined;
	}
	const baseUrl = parseServiceBaseUrl(url);
	if (!baseUrl) return undefined;
	const embeddings = { baseUrl, apiKey: apiKey.trim() };
	Object.defineProperty(embeddings, "apiKey", { enumerable: false });
	return Object.freeze(embeddings);
}

type CompanySnapshot = ({ config: Readonly<CompanyConfig>; error?: never } | { config?: never; error: string }) & {
	diagnosticOperationId?: string;
	failureCategory?: string;
};

async function readStartupConfig(): Promise<CompanySnapshot> {
	const startedAt = performance.now();
	const operationId = `company-snapshot-${randomUUID()}`;
	const fields = { component: "company-provider", operation_id: operationId, restart_required: true };
	logger.info("Company startup snapshot started", {
		...fields,
		event: "company_snapshot_started",
		stage: "read",
		result: "started",
	});
	const unavailable = (error: string, category: string, stage: string): CompanySnapshot => {
		logger.warn("Company startup snapshot unavailable", {
			...fields,
			event: "company_snapshot_failed",
			stage,
			result: "unavailable",
			failure_category: category,
			cached_terminal: true,
			elapsed_ms: performance.now() - startedAt,
		});
		return {
			error: `${error} Restart OMP after fixing Claude settings.`,
			failureCategory: category,
			diagnosticOperationId: operationId,
		};
	};
	// Claude Code's active config directory (honors `CLAUDE_CONFIG_DIR`), the same
	// source OMP's `.claude` settings, skills, and session stores read.
	const settingsPath = join(resolveClaudePaths().configDir, "settings.json");
	let text: string;
	try {
		text = await Bun.file(settingsPath).text();
	} catch {
		return unavailable(`Company provider unavailable: cannot read ${settingsPath}.`, "unreadable", "read");
	}
	logger.info("Company startup snapshot read completed", {
		...fields,
		event: "company_snapshot_read_completed",
		stage: "read",
		result: "completed",
		elapsed_ms: performance.now() - startedAt,
	});
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return unavailable(`Company provider unavailable: ${settingsPath} is not valid JSON.`, "json", "parse");
	}
	logger.info("Company startup snapshot validation started", {
		...fields,
		event: "company_snapshot_validation_started",
		stage: "validate",
		result: "started",
	});
	const root = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
	const env = root?.env;
	if (!env || typeof env !== "object") {
		return unavailable(
			"Company provider unavailable: Claude settings must contain env.ANTHROPIC_BASE_URL and env.ANTHROPIC_AUTH_TOKEN.",
			"env",
			"validate",
		);
	}
	const environment = env as Record<string, unknown>;
	const url = environment.ANTHROPIC_BASE_URL;
	const token = environment.ANTHROPIC_AUTH_TOKEN;
	if (typeof url !== "string" || !url.trim()) {
		return unavailable(
			"Company provider unavailable: env.ANTHROPIC_BASE_URL is missing or empty in Claude settings.",
			"url_field",
			"validate",
		);
	}
	if (typeof token !== "string" || !token.trim() || /[\r\n]/.test(token)) {
		return unavailable(
			"Company provider unavailable: env.ANTHROPIC_AUTH_TOKEN is missing or invalid in Claude settings.",
			"token_field",
			"validate",
		);
	}
	// The Anthropic transport handles the final chat `/v1` itself.
	const baseUrl = parseServiceBaseUrl(url);
	if (!baseUrl) {
		return unavailable(
			"Company provider unavailable: env.ANTHROPIC_BASE_URL must be an HTTP(S) base URL without credentials, query or fragment.",
			"url",
			"validate",
		);
	}
	const config: CompanyConfig = { baseUrl, token: token.trim(), embeddings: readEmbeddingConfig(environment) };
	// Non-enumerable credentials keep accidental config/debug serialization safe.
	Object.defineProperty(config, "token", { enumerable: false });
	logger.info("Company startup snapshot completed", {
		...fields,
		event: "company_snapshot_completed",
		stage: "validate",
		result: "available",
		cached_terminal: true,
		elapsed_ms: performance.now() - startedAt,
	});
	return { config: Object.freeze(config), diagnosticOperationId: operationId };
}

// Worker threads inherit the parent's snapshot in memory; they never read
// Claude settings. The main thread reads its snapshot lazily so a normal
// (non-offline) startup never touches `~/.claude/settings.json` and never
// holds the token in memory or hands it to workers.
const snapshotKey = "omp.company-provider.startup";
let mainSnapshot: CompanySnapshot | undefined;
let mainSnapshotPromise: Promise<CompanySnapshot> | undefined;
let workerSnapshot: CompanySnapshot | undefined;
let mainReuseLogged = false;

function ensureStartupSnapshot(): CompanySnapshot {
	if (!isMainThread) {
		if (!workerSnapshot) {
			const snapshot = getEnvironmentData(snapshotKey) as CompanySnapshot | undefined;
			if (!snapshot) throw new Error("Company worker startup snapshot is not ready or was not inherited");
			if (snapshot.config) {
				Object.defineProperty(snapshot.config, "token", { enumerable: false });
				if (snapshot.config.embeddings) {
					Object.defineProperty(snapshot.config.embeddings, "apiKey", { enumerable: false });
					Object.freeze(snapshot.config.embeddings);
				}
				Object.freeze(snapshot.config);
			}
			workerSnapshot = snapshot;
			logger.info("Company worker startup snapshot reused", {
				component: "company-provider",
				event: "company_snapshot_reused",
				stage: "worker",
				result: snapshot.config ? "available" : "unavailable",
				source: "worker_snapshot",
				operation_id: snapshot.diagnosticOperationId ?? `company-snapshot-${randomUUID()}`,
				failure_category: snapshot.failureCategory ?? (snapshot.config ? undefined : "worker_snapshot_missing"),
				restart_required: true,
				config_read: false,
			});
		}
		return workerSnapshot;
	}
	if (!mainSnapshot) {
		throw new Error("Company startup snapshot is not ready; await company lane initialization before consuming it");
	}
	if (!mainReuseLogged) {
		mainReuseLogged = true;
		logger.info("Company cached startup snapshot reused", {
			component: "company-provider",
			event: "company_snapshot_reused",
			stage: "cache",
			result: mainSnapshot.config ? "available" : "unavailable",
			source: "main_snapshot",
			operation_id: mainSnapshot.diagnosticOperationId,
			failure_category: mainSnapshot.failureCategory,
			restart_required: true,
			config_read: false,
		});
	}
	return mainSnapshot;
}

// The company lane only exists in OMP_OFFLINE processes: normal startups get no
// company provider, models, embedding fallback, or startup warnings. Workers
// read the flag lazily; it is always set before any worker can spawn.
const offlineKey = "omp.company-provider.offline";
let offlineEnabled = false;

function companyLaneActive(): boolean {
	return isMainThread ? offlineEnabled : getEnvironmentData(offlineKey) === true;
}

function snapshotForTransport(snapshot: CompanySnapshot): CompanySnapshot {
	const { config } = snapshot;
	if (!config) return snapshot;
	const embeddings = config.embeddings;
	return {
		...snapshot,
		config: {
			...config,
			token: config.token,
			embeddings: embeddings && { ...embeddings, apiKey: embeddings.apiKey },
		},
	};
}

/** Enables or disables the company lane; await before starting dependent consumers or workers. */
export async function setCompanyOfflineEnabled(enabled: boolean): Promise<void> {
	if (!isMainThread) return;
	const operationId = `company-lane-${randomUUID()}`;
	const wasEnabled = offlineEnabled;
	offlineEnabled = enabled;
	setEnvironmentData(offlineKey, enabled);
	logger.info("Company process lane configured", {
		component: "company-provider",
		event: "company_lane_configured",
		stage: "policy",
		result: "completed",
		company_enabled: enabled,
		snapshot_read_allowed: enabled,
		operation_id: operationId,
	});
	if (!enabled) {
		setEnvironmentData(snapshotKey, undefined);
		return;
	}
	if (mainSnapshot) {
		if (!wasEnabled) setEnvironmentData(snapshotKey, snapshotForTransport(mainSnapshot));
		return;
	}
	mainSnapshotPromise ??= readStartupConfig();
	const snapshot = await mainSnapshotPromise;
	try {
		if (offlineEnabled) setEnvironmentData(snapshotKey, snapshotForTransport(snapshot));
	} catch (error) {
		logger.error("Company startup snapshot publication failed", {
			component: "company-provider",
			event: "company_snapshot_publication_failed",
			stage: "worker_publish",
			result: "failed",
			operation_id: operationId,
			error_name: error instanceof Error ? error.name : typeof error,
		});
		throw error;
	}
	mainSnapshot = snapshot;
}

/** Whether the company lane is active in this process (regardless of configuration validity). */
export function isCompanyLaneActive(): boolean {
	return companyLaneActive();
}

/** Whether a model provider is the process's fixed intranet lane. */
export function usesCompanyModelLane(provider: string | undefined): boolean {
	return provider === COMPANY_PROVIDER_ID && companyLaneActive();
}

export function getCompanyConfig(): Readonly<CompanyConfig> | undefined {
	return companyLaneActive() ? ensureStartupSnapshot().config : undefined;
}

export function getCompanyConfigError(): string | undefined {
	return companyLaneActive() ? ensureStartupSnapshot().error : undefined;
}

export function companyModelCredentialError(
	provider: string,
	disabledProviders?: readonly string[],
): string | undefined {
	if (!usesCompanyModelLane(provider)) return undefined;
	if (disabledProviders?.includes(provider)) {
		return "The company model provider is disabled. Re-enable it in settings or use /model to select a different model.";
	}
	return (
		getCompanyConfigError() ?? "Company model authentication is unavailable. Check Claude settings and restart OMP."
	);
}
