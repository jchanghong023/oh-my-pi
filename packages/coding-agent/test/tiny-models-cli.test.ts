import { afterEach, expect, it, spyOn, vi } from "bun:test";
import { resolveModels, runTinyModelsCommand } from "@oh-my-pi/pi-coding-agent/cli/tiny-models-cli";
import { installPinnedHubFiles, pinnedHubFilesReady } from "@oh-my-pi/pi-coding-agent/downloads/pinned-hub-files";
import * as dirs from "@oh-my-pi/pi-utils/dirs";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { TINY_LOCAL_MODELS } from "@oh-my-pi/pi-coding-agent/tiny/models";
import { tinyTitleClient } from "@oh-my-pi/pi-coding-agent/tiny/title-client";

afterEach(() => {
	vi.restoreAllMocks();
});

it("filters ONNX-blocked models from bulk downloads, not MLX or explicit requests", () => {
	const blocked = TINY_LOCAL_MODELS.filter(spec => "onnxUnsupportedReason" in spec && spec.onnxUnsupportedReason);
	const [first] = blocked;
	if (!first) throw new Error("expected a model blocked by ONNX");
	const all = TINY_LOCAL_MODELS.map(spec => spec.key);
	const blockedKeys = new Set(blocked.map(spec => spec.key));
	expect(resolveModels("all", false)).toEqual(all.filter(key => !blockedKeys.has(key)));
	expect(resolveModels("all", true)).toEqual(all);
	expect(resolveModels(first.key, false)).toEqual([first.key]);
});

const failure = "Error: runtime install failed\n    at worker";
const cudaDiagnostic = [
	"Error: Failed to load ONNX Runtime CUDA execution provider",
	"ONNX Runtime CUDA diagnostics:",
	"  PI_TINY_DEVICE=cuda requested CUDAExecutionProvider",
	"  side runtime: /home/user/.omp/cache/tiny-title-runtime/transformers-test/node_modules",
	"  cause: libcudnn.so.9: cannot open shared object file",
].join("\n");

it.each([
	["JSON", true, failure],
	["text", false, failure],
	["CUDA diagnostics", false, cudaDiagnostic],
] as const)("surfaces worker errors in %s", async (_format, json, error) => {
	const model = "lfm2.5-350m";
	const isTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
	Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
	let output = "";
	const decoder = new TextDecoder();
	spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
		output += typeof chunk === "string" ? chunk : decoder.decode(chunk);
		return true;
	});
	spyOn(tinyTitleClient, "downloadModel").mockResolvedValue({ ok: false, error });
	try {
		await expect(runTinyModelsCommand({ action: "download", model, flags: { json } })).rejects.toThrow(
			"One or more tiny title models failed to download",
		);
	} finally {
		if (isTTY) Object.defineProperty(process.stdout, "isTTY", isTTY);
		else Reflect.deleteProperty(process.stdout, "isTTY");
	}

	if (json) expect(JSON.parse(output)).toEqual({ results: [{ model, ok: false, error }] });
	else if (error === failure) expect(output).toContain("Failed to download LFM2.5 350M: runtime install failed.");
	else {
		for (const text of [
			"Failed to download LFM2.5 350M:",
			"PI_TINY_DEVICE=cuda",
			"libcudnn.so.9",
			"tiny-title-runtime",
		]) {
			expect(output).toContain(text);
		}
	}
});

it("lists and reports the persistent SmolLM install after shared storage recovers", async () => {
	await using root = await TempDir.create();
	const primary = root.join("shared", "predict", "HuggingFaceTB--SmolLM2-135M");
	const fallback = root.join("persistent", "predict", "HuggingFaceTB--SmolLM2-135M");
	spyOn(dirs, "getTinyModelsCacheDir").mockReturnValue(root.join("shared"));
	spyOn(dirs, "intranetFallbackPath").mockImplementation(file => (file === primary ? fallback : undefined));
	const stamp = [
		"config.json 1d556eab73b69c7f11f64c557a2f9c6f440bd4c6b89bb2584a6b498c92603843",
		"tokenizer.json 9ca9acddb6525a194ec8ac7a87f24fbba7232a9a15ffa1af0c1224fcd888e47c",
		"SmolLM2-135M.Q8_0.gguf b761d9ccdfce67726e41ca2ef30e9dfbcf6a32ca2aaef47df5c049ec362d04cd",
	].join("\n");
	await Bun.write(`${primary}/.omp-ready`, "incomplete");
	await Bun.write(`${fallback}/.omp-ready`, stamp);
	const fetch = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected download"));
	let output = "";
	spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
		output += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
		return true;
	});
	const list = async () => {
		output = "";
		await runTinyModelsCommand({ action: "list", flags: { json: true } });
		return JSON.parse(output).wordCompletion;
	};
	expect(await list()).toMatchObject({ ready: true, dir: fallback });
	output = "";
	const isTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
	Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
	try {
		await runTinyModelsCommand({ action: "download", model: "smollm", flags: {} });
	} finally {
		if (isTTY) Object.defineProperty(process.stdout, "isTTY", isTTY);
		else Reflect.deleteProperty(process.stdout, "isTTY");
	}
	expect(output).toContain(`Downloaded SmolLM2-135M to ${fallback}.`);
	expect(fetch).not.toHaveBeenCalled();
	await Bun.write(`${primary}/.omp-ready`, stamp);
	expect(await list()).toMatchObject({ ready: true, dir: primary });
});

it("installs a complete checkpoint at the fallback when the shared model directory is blocked", async () => {
	await using root = await TempDir.create();
	const primary = root.join("blocked", "model");
	const fallback = root.join("persistent", "model");
	spyOn(dirs, "intranetFallbackPath").mockImplementation(file => (file === primary ? fallback : undefined));
	await Bun.write(root.join("blocked"), "not a directory");
	await Bun.write(root.join("persistent", "model", "model.bin"), "ok");
	const files = [
		{
			repo: "test",
			revision: "test",
			source: "model.bin",
			target: "model.bin",
			size: 2,
			sha256: Bun.SHA256.hash("ok", "hex"),
		},
	];
	const fetch = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected download"));
	expect(await installPinnedHubFiles(primary, files)).toBe(fallback);
	expect(await pinnedHubFilesReady(fallback, files)).toBe(true);
	expect(fetch).not.toHaveBeenCalled();
});
