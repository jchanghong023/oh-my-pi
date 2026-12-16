import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getBundledModelSlice, type Model, modelKind, type ModelSpec, STANDARD_EFFORTS } from "@oh-my-pi/pi-catalog";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { getBaseConfigRoot, isCompanyOffline, isEnoent, isRecord, logger } from "@oh-my-pi/pi-utils";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { writeFileAtomically } from "../utils/atomic-file";
import { getGoProvider, JCH_FREE_MODEL } from "./jch-free";
import type { ModelRegistry } from "./model-registry";

export const GO_CATALOG_URL = "https://opencode.ai/zen/go/v1/models";
const goPaths =
	/^https:\/\/opencode\.ai\/(?:zen\/go(?:\/v1)?|inference\/go(?:\/(?:openai\/v1|anthropic(?:\/v1)?|google\/v1beta|systemone(?:\/v1)?|v1))?)\/?$/;
const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

interface GoChatEntry {
	id: string;
	name: string;
	inputPrice: number | undefined;
	outputPrice: number | undefined;
	row: Record<string, unknown>;
}

function price(direction: unknown): number | undefined {
	const value = isRecord(direction) ? direction.price : undefined;
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function readGoChatEntries(catalog: unknown): GoChatEntry[] {
	const entries: GoChatEntry[] = [];
	for (const row of catalogRows(catalog)) {
		if (!isRecord(row) || typeof row.type !== "string") throw new Error("Go 模型类型缺失");
		if (row.type !== "chat") continue;
		const { id, name, cost } = row;
		if (typeof id !== "string" || !/^[\w.-]+$/.test(id) || typeof name !== "string" || !name) {
			throw new Error("Go 模型标识无效");
		}
		const text = isRecord(cost) && isRecord(cost.text) ? cost.text : undefined;
		entries.push({ id, name, inputPrice: price(text?.input), outputPrice: price(text?.output), row });
	}
	return entries;
}

function catalogRows(catalog: unknown): unknown[] {
	if (!isRecord(catalog) || !Array.isArray(catalog.data)) throw new Error("无效的 Go 模型目录");
	return catalog.data;
}

export function hasZeroGoTextPrice(entry: GoChatEntry): boolean {
	return entry.inputPrice === 0 && entry.outputPrice === 0;
}

/** The rate card may disclose cache or non-text prices independently of the text rates. */
function allRatesZero(value: unknown): boolean {
	if (value === 0) return true;
	if (!isRecord(value)) return false;
	return Object.entries(value).every(([key, rate]) =>
		key === "overrides" || key === "multipliers" ? Array.isArray(rate) && rate.length === 0 : allRatesZero(rate),
	);
}

const routes = {
	"chat-completions": "openai-completions",
	responses: "openai-responses",
	messages: "anthropic-messages",
	"generate-content": "google-generative-ai",
	interactions: "google-interactions",
} as const;

type GoApi = (typeof routes)[keyof typeof routes];

function resolveRoute(row: GoChatEntry["row"]): { api: GoApi; baseUrl: string } | undefined {
	if (!isRecord(row.api)) return undefined;
	const supported = Object.keys(routes) as (keyof typeof routes)[];
	const recommended = supported.find(key => key === row.recommended_api);
	for (const key of recommended ? [recommended, ...supported.filter(key => key !== recommended)] : supported) {
		const route = row.api[key];
		if (!isRecord(route) || typeof route.base_url !== "string" || !goPaths.test(route.base_url)) continue;
		const api = routes[key];
		let baseUrl = route.base_url.replace(/\/$/, "");
		if (api === "anthropic-messages") baseUrl = baseUrl.replace(/\/v1$/, "");
		return { api, baseUrl };
	}
	return undefined;
}

function readLimit(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function toFreeModel(entry: GoChatEntry, provider: string): Model | undefined {
	const { id, name, row } = entry;
	// A Go monthly_usage object is a paid subscription allowance, even if both rates are zero.
	// Workspace privacy and geography checks belong to the authenticated Go gateway.
	if (
		!hasZeroGoTextPrice(entry) ||
		!allRatesZero(row.cost) ||
		!isRecord(row.go) ||
		row.go.monthly_usage !== null ||
		(row.status !== undefined && row.status !== "beta" && row.status !== "active")
	) {
		return undefined;
	}
	const route = resolveRoute(row);
	if (!route) return undefined;
	const capabilities = isRecord(row.capabilities) ? row.capabilities : undefined;
	const tools = capabilities?.tools;
	const reasoning = capabilities?.reasoning;
	const limit = isRecord(row.limit) ? row.limit : undefined;
	const input: Model["input"] = ["text"];
	const modalities = isRecord(row.modalities) ? row.modalities.input : undefined;
	if (Array.isArray(modalities)) {
		if (modalities.some(value => typeof value === "string" && value.startsWith("image/"))) input.push("image");
		if (modalities.some(value => typeof value === "string" && value.startsWith("audio/"))) input.push("audio");
	} else {
		// Unknown support must not exclude the model before the gateway can answer.
		input.push("image", "audio");
	}
	const efforts = isRecord(reasoning) && Array.isArray(reasoning.effort) ? reasoning.effort : [];
	const defaultEffort =
		isRecord(reasoning) && isRecord(reasoning.default) && reasoning.default.type === "effort"
			? reasoning.default.value
			: undefined;
	const ladder = STANDARD_EFFORTS.filter(effort => efforts.includes(effort));
	const thinking: ModelSpec["thinking"] =
		ladder.length && (route.api === "openai-completions" || route.api === "openai-responses")
			? { mode: "effort", efforts: ladder, defaultLevel: ladder.find(effort => effort === defaultEffort) }
			: undefined;
	const model = buildModel({
		id,
		name,
		provider,
		...route,
		input,
		thinking,
		cost: zeroCost,
		pricingStatus: "free",
		contextWindow: readLimit(limit?.context),
		contextWindowAuthoritative: true,
		maxTokens: readLimit(limit?.output),
		reasoning: isRecord(reasoning) && typeof reasoning.supported === "boolean" ? reasoning.supported : undefined,
		supportsTools: isRecord(tools) && typeof tools.supported === "boolean" ? tools.supported : undefined,
	});
	return hasExactFreeWireId(model) ? model : undefined;
}

function hasExactFreeWireId(model: Model): boolean {
	return (
		modelKind(model) === "chat" &&
		(model.requestModelId === undefined || model.requestModelId === model.id) &&
		(model.providerType === undefined || model.providerType === model.provider) &&
		model.transport === undefined &&
		model.priorityLane === undefined &&
		model.thinking?.effortRouting === undefined
	);
}

/** Every successful list is authoritative, including an empty list; duplicate IDs are ambiguous. */
export function selectFreeGoModels(catalog: unknown): Model[] {
	return collectEligibility(catalog).models;
}

function collectEligibility(catalog: unknown): { models: Model[]; rows: GoChatEntry["row"][] } {
	const entries = readGoChatEntries(catalog);
	const seen = new Set<string>();
	const duplicates = new Set<string>();
	for (const row of catalogRows(catalog)) {
		if (!isRecord(row) || typeof row.id !== "string") continue;
		if (seen.has(row.id)) duplicates.add(row.id);
		seen.add(row.id);
	}
	const provider = getGoProvider();
	const models: Model[] = [];
	const rows: GoChatEntry["row"][] = [];
	for (const entry of entries) {
		if (duplicates.has(entry.id)) continue;
		const model = toFreeModel(entry, provider);
		if (!model) continue;
		models.push(model);
		rows.push(entry.row);
	}
	return { models, rows };
}

/** A present but invalid snapshot must not resurrect IDs from the bundled catalog. */
export function readFreeGoSnapshot(snapshot: unknown, now: number): Model[] {
	if (
		!isRecord(snapshot) ||
		snapshot.version !== 1 ||
		typeof snapshot.fetchedAt !== "number" ||
		!Number.isSafeInteger(snapshot.fetchedAt) ||
		snapshot.fetchedAt < 0 ||
		snapshot.fetchedAt > now
	) {
		return [];
	}
	try {
		return selectFreeGoModels(snapshot);
	} catch {
		return [];
	}
}

type EligibilitySnapshot = { fetchedAt: number; data: GoChatEntry["row"][]; version: 1 };
const suppressed = new Map<string, Map<string, number>>();

/** Locally withhold a withdrawn SKU until the official list confirms it again. */
export function suppressFreeCandidate(id: string): void {
	const root = getBaseConfigRoot();
	let models = suppressed.get(root);
	if (!models) suppressed.set(root, (models = new Map()));
	models.set(id, Date.now());
}

async function loadSnapshot(file: string): Promise<unknown> {
	try {
		return await Bun.file(file).json();
	} catch (error) {
		// Missing means no authoritative observation. Unreadable or invalid does not.
		return isRecord(error) && error.code === "ENOENT" ? undefined : null;
	}
}

async function fetchEligibility(signal?: AbortSignal) {
	const timeout = AbortSignal.timeout(15_000);
	const requestSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
	const response = await fetch(GO_CATALOG_URL, {
		signal: requestSignal,
		redirect: "error",
		cache: "no-store",
		credentials: "omit",
	});
	if (!response.ok) throw new Error(`OpenCode Go catalog request failed (${response.status})`);
	const result = collectEligibility(await response.json());
	requestSignal.throwIfAborted();
	return result;
}

// Mark the old list unusable before observing revocations. A crash or failed publication
// must not revive it on restart. Only a failed fetch can roll back our own marker.
async function refreshEligibility(file: string, strict: boolean, signal?: AbortSignal): Promise<Model[] | undefined> {
	const root = path.dirname(file);
	await fs.mkdir(root, { recursive: true });
	return withFileLock(
		file,
		async () => {
			const pending = `${file}.pending`;
			let created = false;
			try {
				await fs.writeFile(pending, "", { flag: "wx", mode: 0o600 });
				created = true;
			} catch (error) {
				if (!isRecord(error) || error.code !== "EEXIST") throw error;
			}
			const result = await fetchEligibility(signal).catch(async error => {
				if (created) await fs.unlink(pending);
				signal?.throwIfAborted();
				if (strict) throw error;
				logger.warn("Could not refresh OpenCode Go free catalog", { error: String(error) });
				return undefined;
			});
			if (!result) return undefined;
			const { models, rows } = result;
			const snapshot: EligibilitySnapshot = { version: 1, fetchedAt: Date.now(), data: rows };
			suppressed.delete(root);
			try {
				await writeFileAtomically(file, JSON.stringify(snapshot));
				await fs.unlink(pending);
			} catch (error) {
				if (strict) throw new Error(`Could not save OpenCode Go free catalog: ${String(error)}`, { cause: error });
				logger.warn("Could not persist OpenCode Go free catalog; keeping the fetched list in memory", {
					error: String(error),
				});
			}
			return models;
		},
		{ signal },
	);
}

async function currentSnapshot(file: string): Promise<unknown> {
	const stored = await loadSnapshot(file);
	try {
		await fs.stat(`${file}.pending`);
		return null;
	} catch (error) {
		if (!isEnoent(error)) return null;
	}
	return stored;
}

export async function getFreeCandidates(
	registry: Pick<ModelRegistry, "hasConfiguredAuth" | "getProviderBaseUrl" | "getProviderModels">,
	mode: "initial" | "retry" | "update",
	signal?: AbortSignal,
): Promise<{ models: Model[]; refreshed: boolean; discoveryFailed: boolean }> {
	signal?.throwIfAborted();
	if (isCompanyOffline()) throw new Error("Company offline mode does not allow updating the OpenCode Go catalog");
	if (!registry.hasConfiguredAuth(JCH_FREE_MODEL)) return { models: [], refreshed: true, discoveryFailed: false };
	const provider = getGoProvider();
	const root = getBaseConfigRoot();
	const file = path.join(root, "go-free-catalog.json");
	const snapshot = mode === "initial" ? await currentSnapshot(file) : undefined;
	const refreshed = snapshot === undefined;
	let discoveryFailed = false;
	let candidates: Model[];
	if (!refreshed) {
		candidates = readFreeGoSnapshot(snapshot, Date.now());
	} else {
		const result = await refreshEligibility(file, mode === "update", signal);
		if (result) {
			candidates = result;
		} else if (mode === "retry") {
			return { models: [], refreshed, discoveryFailed: true };
		} else {
			discoveryFailed = true;
			// A concurrent refresh may have published a restriction during our request.
			const latest = await currentSnapshot(file);
			candidates =
				latest === undefined
					? getBundledModelSlice(provider).filter(
							model =>
								hasExactFreeWireId(model) &&
								goPaths.test(model.baseUrl) &&
								Object.values(model.cost).every(rate => rate === 0) &&
								resolveModelPolicy(model).catalog.pricingStatus === "free",
						)
					: readFreeGoSnapshot(latest, Date.now());
		}
	}
	signal?.throwIfAborted();
	const withheld = suppressed.get(root);
	if (withheld) {
		const fetchedAt = isRecord(snapshot) && typeof snapshot.fetchedAt === "number" ? snapshot.fetchedAt : 0;
		candidates = candidates.filter(candidate => (withheld.get(candidate.id) ?? -1) < fetchedAt);
	}
	return { models: allowedCandidates(registry, provider, candidates), refreshed, discoveryFailed };
}

function allowedCandidates(
	registry: Pick<ModelRegistry, "getProviderBaseUrl" | "getProviderModels">,
	provider: string,
	candidates: Model[],
): Model[] {
	if (!candidates.length) return [];
	const baseUrl = registry.getProviderBaseUrl(provider);
	if (baseUrl && !goPaths.test(baseUrl)) return [];
	const byId = new Map(registry.getProviderModels(provider).map(model => [model.id, model]));
	const allowed: Model[] = [];
	for (const candidate of candidates) {
		const local = byId.get(candidate.id);
		if (local && (!hasExactFreeWireId(local) || !goPaths.test(local.baseUrl))) continue;
		const access = local?.accountAccess;
		if (access && !Object.keys(access).length) continue;
		allowed.push(access ? { ...candidate, accountAccess: access } : candidate);
	}
	return allowed;
}
