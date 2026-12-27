import * as fs from "node:fs/promises";
import * as path from "node:path";
import { findReadyCachePath, withCacheFallback } from "@oh-my-pi/pi-utils/cache-fallback";
import { intranetFallbackPath } from "@oh-my-pi/pi-utils/dirs";
import { isEnoent } from "@oh-my-pi/pi-utils/fs-error";
import type { TinyOnnxDevice } from "../tiny/device";
import type { TinyModelDtype } from "../tiny/dtype";
import type { SttModelSpec } from "./models";

export async function isCachedHubFile(file: string): Promise<boolean> {
	try {
		const stats = await fs.stat(file);
		return stats.isFile() && stats.size > 0;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

export async function isSttModelComplete(
	spec: SttModelSpec,
	dir: string,
	dtypeOverride?: TinyModelDtype,
	device?: TinyOnnxDevice,
): Promise<boolean> {
	try {
		if (spec.engine === "sherpa") {
			for (const role in spec.files) {
				if (!(await isCachedHubFile(path.join(dir, spec.files[role as keyof typeof spec.files])))) return false;
			}
			for (const file of spec.externalData) {
				if (!(await isCachedHubFile(path.join(dir, file)))) return false;
			}
			return true;
		}
		const root = await fs.readdir(dir);
		if (!root.includes("config.json")) return false;
		const dtype = dtypeOverride ?? spec.dtype;
		// Match Transformers.js' graph names and its auto defaults for these repos.
		const precision = dtype === "auto" ? (device === "wasm" ? "q8" : "fp32") : dtype;
		const suffix = precision === "fp32" ? "" : precision === "q8" ? "_quantized" : `_${precision}`;
		const onnx = await fs.readdir(path.join(dir, "onnx"));
		return onnx.includes(`encoder_model${suffix}.onnx`) && onnx.includes(`decoder_model_merged${suffix}.onnx`);
	} catch {
		return false;
	}
}

export async function withSttModelCache<T>(
	dir: string,
	isReady: (dir: string) => Promise<boolean>,
	load: (dir: string, ready: boolean) => Promise<T>,
): Promise<T> {
	// No separate readiness scan on the normal, single-cache path.
	const ready = intranetFallbackPath(dir) && (await findReadyCachePath(dir, isReady));
	return withCacheFallback(ready ?? dir, target => load(target, target === ready));
}
