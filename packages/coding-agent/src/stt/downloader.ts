import { findReadyCachePath } from "@oh-my-pi/pi-utils/cache-fallback";
import { resolveTinyModelDevicePreference, tinyModelDeviceLoadOrder } from "../tiny/device";
import { resolveTinyModelDtypeOverride } from "../tiny/dtype";
import { tinyWorkerEnv } from "../tiny/title-client";
import { sttClient } from "./asr-client";
import type { SttProgressStatus } from "./asr-protocol";
import { isSttModelComplete } from "./model-cache";
import { resolveSttModelSpec, sttModelCacheDir } from "./models";

export interface DownloadProgress {
	stage: string;
	percent?: number;
}

export interface EnsureOptions {
	modelId?: string;
	signal?: AbortSignal;
	onProgress?: (progress: DownloadProgress) => void;
}

// ── ONNX Whisper model ─────────────────────────────────────────────

/**
 * Real-progress event for a speech-model download, surfaced to UI callers.
 * `percent` is an integer 0–100 aggregated across all model files (encoder +
 * decoder shards), so it advances monotonically toward completion.
 */
export interface SttDownloadProgress {
	status: SttProgressStatus;
	/** Integer 0–100 aggregated across files. */
	percent: number;
	/** Bytes downloaded so far across all files. */
	loaded: number;
	/** Total bytes across all files seen so far. */
	total: number;
	/** The file currently downloading, when known. */
	file?: string;
	repo: string;
	label: string;
}

/**
 * Whether the selected model is fully present in the local cache. Whisper needs
 * `config.json` and both ONNX graphs at the worker's precision. Sherpa needs its
 * encoder, decoder, joiner, tokens, and any external-data weights. Interrupted
 * downloads (`.part` sidecars) do not count.
 */
export async function isSttModelCached(key: string): Promise<boolean> {
	const spec = resolveSttModelSpec(key);
	const dir = sttModelCacheDir(spec);
	if (spec.engine === "sherpa") {
		return (await findReadyCachePath(dir, target => isSttModelComplete(spec, target))) !== undefined;
	}
	const env = tinyWorkerEnv();
	const dtype = resolveTinyModelDtypeOverride(env.PI_TINY_DTYPE) ?? spec.dtype;
	// With auto precision, WASM uses q8 but can fall back to the CPU's fp32.
	const wasm =
		dtype === "auto" && tinyModelDeviceLoadOrder(resolveTinyModelDevicePreference(env.PI_TINY_DEVICE))[0] === "wasm";
	const ready = await findReadyCachePath(
		dir,
		async target =>
			(await isSttModelComplete(spec, target, dtype)) ||
			(wasm && (await isSttModelComplete(spec, target, dtype, "wasm"))),
	);
	return ready !== undefined;
}

/**
 * Download (or warm from cache) the selected local speech model via the speech
 * worker, resolving once the model is fully present and loaded. Streams real
 * Hub progress with an aggregated integer percent. Rejects if the worker cannot
 * obtain the model. Safe to call non-interactively.
 */
export async function downloadSttModel(
	key: string,
	onProgress?: (progress: SttDownloadProgress) => void,
	options?: { signal?: AbortSignal },
): Promise<void> {
	const spec = resolveSttModelSpec(key);
	const files = new Map<string, { loaded: number; total: number }>();
	const result = await sttClient.downloadModel(spec.key, {
		signal: options?.signal,
		onProgress: event => {
			if ((event.status === "progress" || event.status === "progress_total") && event.file) {
				if (typeof event.loaded === "number" && typeof event.total === "number" && event.total > 0) {
					files.set(event.file, { loaded: event.loaded, total: event.total });
				}
			}
			let loaded = 0;
			let total = 0;
			for (const file of files.values()) {
				loaded += file.loaded;
				total += file.total;
			}
			const settled = event.status === "ready" || event.status === "done";
			const percent = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : settled ? 100 : 0;
			onProgress?.({
				status: event.status,
				percent,
				loaded,
				total,
				file: event.file,
				repo: spec.repo,
				label: spec.label,
			});
		},
	});
	if (!result.ok) {
		const detail = result.error ? `: ${result.error}` : ". Check your network connection.";
		throw new Error(`Failed to download speech model (${spec.repo})${detail}`);
	}
	if (!(await isSttModelCached(spec.key))) {
		throw new Error(`Speech model download finished without required files (${spec.repo}).`);
	}
}

// ── Public API ─────────────────────────────────────────────────────

export async function ensureSTTDependencies(options?: EnsureOptions): Promise<void> {
	await downloadSttModel(
		resolveSttModelSpec(options?.modelId).key,
		progress => {
			const stage =
				progress.status === "ready" || progress.status === "done"
					? `Speech model ${progress.label} ready`
					: `Downloading speech model ${progress.label}`;
			options?.onProgress?.({ stage, percent: progress.percent });
		},
		{ signal: options?.signal },
	);
}
