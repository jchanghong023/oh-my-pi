import type { Model } from "@oh-my-pi/pi-ai";
import type { BenchSummary } from "../cli/bench-cli";
import { formatModelString } from "../config/model-resolver";
import { AgentStorage, type AgentStorageApi, type FreeBenchRun, type FreeModelPerf } from "./agent-storage";

type RankableModel = Pick<Model, "provider" | "id" | "tps">;

function positive(value: number | null | undefined): value is number {
	return typeof value === "number" && value > 0 && Number.isFinite(value);
}

/** Rank only the supplied eligible models; performance records cannot add a candidate. */
export function orderFreeModels<T extends RankableModel>(
	models: readonly T[],
	perf: ReadonlyMap<string, FreeModelPerf> | undefined,
) {
	return models
		.map(model => {
			const key = formatModelString(model);
			const measured = perf?.get(key);
			const tps = positive(measured?.tps) ? measured.tps : positive(model.tps) ? model.tps : null;
			const ttftMs = positive(measured?.ttftMs) ? measured.ttftMs : null;
			const seconds = tps === null ? Infinity : (ttftMs ?? 0) / 1000 + 500 / tps;
			return { model, key, tps, ttftMs, seconds, degraded: measured?.degraded ?? false };
		})
		.sort(
			(a, b) =>
				Number(a.degraded) - Number(b.degraded) ||
				a.seconds - b.seconds ||
				(a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
		);
}

export function getFreeModelRanking(
	models: readonly Model[],
	storage: AgentStorageApi | null | undefined = AgentStorage.getOpen(),
) {
	return orderFreeModels(models, models.length ? storage?.getFreeModelPerf(models.map(formatModelString)) : undefined);
}

export function rankFreeModels(models: readonly Model[], storage?: AgentStorageApi | null): Model[] {
	return getFreeModelRanking(models, storage).map(entry => entry.model);
}

export function saveFreeBench(summary: BenchSummary, storage = AgentStorage.getOpen()): void {
	if (!storage) throw new Error("Could not open storage for the free model ranking");
	storage.saveFreeBench(
		summary.models.map(report => ({
			modelKey: report.model,
			runs: report.results.map((result): FreeBenchRun =>
				result.ok
					? { ok: true, outputTokens: result.outputTokens, durationMs: result.durationMs, ttftMs: result.ttftMs }
					: { ok: false },
			),
		})),
	);
}

export function recordFreeSuccess(
	model: Model,
	ttftMs: number | undefined,
	decodeMs: number | undefined,
	tokens: number,
	storage: AgentStorageApi | null | undefined = AgentStorage.getOpen(),
): void {
	storage?.recordFreeModelSuccess(formatModelString(model), {
		ttftMs,
		durationMs: decodeMs !== undefined && decodeMs >= 0 ? (positive(ttftMs) ? ttftMs : 0) + decodeMs : 0,
		outputTokens: tokens,
	});
}

export function getFreeCooldowns(
	storage: AgentStorageApi | null | undefined = AgentStorage.getOpen(),
): Map<string, number> {
	return storage?.getFreeCooldowns() ?? new Map();
}

export function setFreeCooldown(
	id: string,
	until: number,
	storage: AgentStorageApi | null | undefined = AgentStorage.getOpen(),
): void {
	storage?.setFreeCooldown(id, until);
}
