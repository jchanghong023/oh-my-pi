import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as dirs from "@oh-my-pi/pi-utils/dirs";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { MemoizedRuntime } from "../src/subprocess/worker-runtime";
import type { SttTransport, SttWorkerInbound, SttWorkerOutbound } from "../src/stt/asr-protocol";
import { startSttWorker } from "../src/stt/asr-worker";
import type { DetectedSpeech, SpeechDetector } from "../src/stt/endpointer";
import * as registry from "../src/stt/models";
import * as device from "../src/tiny/device";
import * as runtime from "../src/stt/sherpa-runtime";
import * as workerRuntime from "../src/subprocess/worker-runtime";
import { restoreEnvValue } from "./helpers/settings-test-state";

// A stateful native-API double: each positive sample introduces a token, -1
// ends an utterance, and token 3 needs inputFinished before it becomes ready.
// No recognition result is supplied directly to the worker under test.
class OnlineStream implements runtime.SherpaOnlineStream {
	pending: number[] = [];
	words: string[] = [];
	endpoint = false;
	finished = false;
	finishCalls = 0;

	acceptWaveform({ samples }: { samples: Float32Array; sampleRate: number }): void {
		if (this.finished) throw new Error("audio after inputFinished");
		for (const sample of samples) if (sample !== 0) this.pending.push(sample);
	}

	inputFinished(): void {
		this.finished = true;
		this.finishCalls++;
	}
}

const vocabulary = ["", "hello", "world", "tail"];
class OnlineRecognizer implements runtime.SherpaOnlineRecognizer {
	static instances: OnlineRecognizer[] = [];
	streams: OnlineStream[] = [];
	resetCalls = 0;

	constructor() {
		OnlineRecognizer.instances.push(this);
	}

	createStream(): OnlineStream {
		const stream = new OnlineStream();
		this.streams.push(stream);
		return stream;
	}

	isReady(stream: OnlineStream): boolean {
		return stream.pending.length > 0 && (stream.pending[0] !== 3 || stream.finished);
	}

	decode(stream: OnlineStream): void {
		if (!this.isReady(stream)) throw new Error("decode before ready");
		const token = stream.pending.shift()!;
		if (token === -1) stream.endpoint = true;
		else if (token > 0) stream.words.push(vocabulary[token]!);
	}

	getResult(stream: OnlineStream): { text: string } {
		return { text: stream.words.join(" ") };
	}

	isEndpoint(stream: OnlineStream): boolean {
		return stream.endpoint;
	}

	reset(stream: OnlineStream): void {
		this.resetCalls++;
		stream.words.length = 0;
		stream.endpoint = false;
	}
}

class OfflineStream {
	samples: Float32Array = new Float32Array();
	acceptWaveform({ samples }: { samples: Float32Array; sampleRate: number }): void {
		this.samples = samples;
	}
}

const offlineRecognizer = {
	createStream: () => new OfflineStream(),
	decodeAsync: async (stream: OfflineStream) => ({
		text: Array.from(stream.samples, sample => vocabulary[sample] ?? "").join(" "),
	}),
};
// Speech is any chunk with a nonzero sample; an all-zero chunk ends the utterance.
class Vad implements SpeechDetector {
	#position = 0;
	#start = -1;
	#ready: DetectedSpeech[] = [];

	acceptWaveform(samples: Float32Array): void {
		if (samples.some(sample => sample !== 0)) {
			if (this.#start < 0) this.#start = this.#position;
		} else {
			this.#finish(this.#position);
		}
		this.#position += samples.length;
	}

	isEmpty(): boolean {
		return this.#ready.length === 0;
	}

	isDetected(): boolean {
		return this.#start >= 0;
	}

	front(): DetectedSpeech {
		return this.#ready[0]!;
	}

	pop(): void {
		this.#ready.shift();
	}

	flush(): void {
		this.#finish(this.#position);
	}

	#finish(end: number): void {
		if (this.#start < 0) return;
		this.#ready.push({ start: this.#start, samples: new Float32Array(end - this.#start) });
		this.#start = -1;
	}
}

const nativeRuntime: runtime.SherpaRuntime = {
	OnlineRecognizer,
	OfflineRecognizer: { createAsync: async () => offlineRecognizer },
	Vad,
};
const onlineSpec = registry.STT_MODELS.find(model => model.key === "nemotron-streaming-en-0.6b")!;
const offlineSpec = registry.STT_MODELS.find(model => model.key === "fluid-speech-pro")!;
const limitedSpec = registry.getSttModelSpec("gigaam-multilingual-v2")!;
let nextKey = 0;
let key: registry.SttModelKey;
let offlineKey: registry.SttModelKey;
let limitedKey: registry.SttModelKey;
const presentFile = await fs.stat(import.meta.path);

function harness() {
	const events: SttWorkerOutbound[] = [];
	const listeners = new Set<() => void>();
	let receive!: (message: SttWorkerInbound) => void;
	const transport: SttTransport = {
		send: event => {
			events.push(event);
			for (const listener of listeners) listener();
		},
		onMessage: handler => {
			receive = handler;
			return () => {};
		},
	};
	startSttWorker(transport);
	const send = (message: SttWorkerInbound) => receive(message);
	const waitFor = (type: SttWorkerOutbound["type"], id: string) => {
		const { promise, resolve } = Promise.withResolvers<SttWorkerOutbound>();
		const check = () => {
			const event = events.find(item => item.type === type && "id" in item && item.id === id);
			if (event) {
				listeners.delete(check);
				resolve(event);
			}
		};
		listeners.add(check);
		check();
		return promise;
	};
	return {
		events,
		send,
		waitFor,
		start: (id: string, modelKey = key) => send({ type: "stream_start", id, modelKey }),
		audio: (id: string, ...samples: number[]) =>
			send({ type: "stream_audio", id, audio: Float32Array.of(...samples) }),
		stop: (id: string) => send({ type: "stream_stop", id }),
		cancel: (id: string) => send({ type: "stream_cancel", id }),
		/** Resolves with the final text of stream `id`. */
		done: async (id: string) => {
			const event = await waitFor("stream_done", id);
			return event.type === "stream_done" ? event.text : undefined;
		},
		/** Number of events emitted after `act` and one more turn. */
		eventsAfter: async (act: () => void) => {
			act();
			const count = events.length;
			await nextTurn();
			return events.length - count;
		},
	};
}

/** Holds the next model-file load until the returned `release`/`fail` settles it. */
function holdModelLoad() {
	const entered = Promise.withResolvers<void>();
	const loaded = Promise.withResolvers<undefined>();
	spyOn(fs, "mkdir").mockImplementationOnce(() => {
		entered.resolve();
		return loaded.promise;
	});
	return {
		entered: entered.promise,
		release: () => loaded.resolve(undefined),
		fail: (error: Error) => loaded.reject(error),
	};
}

function transcriptEvents(events: SttWorkerOutbound[]) {
	return events.filter(event => ["partial", "segment", "stream_done", "error"].includes(event.type));
}

// Flush promise continuations, including the worker's shared inference chain.
const nextTurn = () => {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
};

beforeEach(() => {
	// Isolate the worker's intentionally warm model cache without adding a
	// production-only cache reset or dependency-injection API.
	key = `online-worker-test-${++nextKey}` as registry.SttModelKey;
	offlineKey = `offline-worker-test-${nextKey}` as registry.SttModelKey;
	limitedKey = `limited-worker-test-${nextKey}` as registry.SttModelKey;
	// Do not leave a fake native runtime cached for other test files.
	spyOn(MemoizedRuntime.prototype, "load").mockImplementation(build => build());
	const specs = new Map([
		[key, onlineSpec],
		[offlineKey, offlineSpec],
		[limitedKey, limitedSpec],
	]);
	spyOn(registry, "getSttModelSpec").mockImplementation(requested => specs.get(requested as registry.SttModelKey));
	spyOn(runtime, "loadSherpaRuntime").mockResolvedValue(nativeRuntime);
	spyOn(fs, "mkdir").mockResolvedValue(undefined);
	spyOn(fs, "stat").mockResolvedValue(presentFile);
	OnlineRecognizer.instances.length = 0;
});

afterEach(() => mock.restore());

describe("native online STT worker", () => {
	it("emits changing words before Stop and feeds each chunk only once", async () => {
		spyOn(dirs, "intranetFallbackPath").mockReturnValue(undefined);
		const stat = spyOn(fs, "stat");
		const h = harness();
		h.start("live");
		h.audio("live", 1);
		await h.waitFor("partial", "live");
		expect(transcriptEvents(h.events)).toEqual([{ type: "partial", id: "live", text: "hello" }]);
		h.audio("live", 0, 2);
		await nextTurn();
		expect(transcriptEvents(h.events)).toEqual([
			{ type: "partial", id: "live", text: "hello" },
			{ type: "partial", id: "live", text: "hello world" },
		]);
		const recognizer = OnlineRecognizer.instances[0]!;
		h.stop("live");
		expect(await h.done("live")).toBe("hello world");
		expect(recognizer.streams[0]!.finishCalls).toBe(1);
		expect(stat).toHaveBeenCalledTimes(Object.keys(onlineSpec.files).length);
	});

	it("commits endpoints once and drains buffered tail tokens on Stop", async () => {
		const h = harness();
		h.start("endpoint");
		h.audio("endpoint", 1, -1, 2, 3);
		await h.waitFor("segment", "endpoint");
		h.stop("endpoint");
		h.stop("endpoint");
		h.audio("endpoint", 1);
		expect(await h.done("endpoint")).toBe("hello world tail");
		expect(h.events.filter(event => event.type === "segment")).toEqual([
			{ type: "segment", id: "endpoint", index: 0, text: "hello" },
			{ type: "segment", id: "endpoint", index: 1, text: "world tail" },
		]);
		const recognizer = OnlineRecognizer.instances[0]!;
		expect(recognizer.resetCalls).toBe(1);
		const stream = recognizer.streams[0]!;
		expect(stream.finishCalls).toBe(1);
		expect(stream.pending).toEqual([]);
	});

	it("buffers startup audio and Stop while model files are loading", async () => {
		const load = holdModelLoad();
		const h = harness();
		h.start("loading");
		await load.entered;
		h.audio("loading", 1);
		h.audio("loading", 2, 3);
		h.stop("loading");
		expect(transcriptEvents(h.events)).toEqual([]);
		load.release();
		expect(await h.done("loading")).toBe("hello world tail");
	});

	it("suppresses all callbacks after startup cancellation and keeps the loaded model warm", async () => {
		const load = holdModelLoad();
		const h = harness();
		h.start("cancelled");
		await load.entered;
		h.audio("cancelled", 1);
		h.cancel("cancelled");
		expect(await h.eventsAfter(load.release)).toBe(0);
		expect(OnlineRecognizer.instances[0]!.streams).toHaveLength(0);
		h.start("warm");
		h.audio("warm", 2);
		h.stop("warm");
		expect(await h.done("warm")).toBe("world");
		expect(OnlineRecognizer.instances).toHaveLength(1);
	});

	it("cancels a loaded session without a final decode or callbacks", async () => {
		const h = harness();
		h.start("cancel-live");
		h.audio("cancel-live", 1);
		await h.waitFor("partial", "cancel-live");
		h.audio("cancel-live", 3);
		h.stop("cancel-live");
		expect(await h.eventsAfter(() => h.cancel("cancel-live"))).toBe(0);
		expect(OnlineRecognizer.instances[0]!.streams[0]!.finishCalls).toBe(0);
	});

	it("warms the model and voice detector offline from persistent files with one scan and no writes", async () => {
		const primaryRoot = path.resolve("unused-sherpa-primary");
		const fallbackRoot = path.resolve("unused-sherpa-fallback");
		const primary = path.join(primaryRoot, offlineSpec.repo);
		const fallback = path.join(fallbackRoot, offlineSpec.repo);
		const vad = path.join(fallbackRoot, "istupakov/silero-vad-onnx", "silero_vad.onnx");
		const cached = [
			...Object.values(offlineSpec.files).map(file => path.join(fallback, file)),
			...offlineSpec.externalData.map(file => path.join(fallback, file)),
			vad,
		];
		spyOn(registry, "sttModelCacheDir").mockReturnValue(primary);
		spyOn(dirs, "getTinyModelsCacheDir").mockReturnValue(primaryRoot);
		spyOn(dirs, "intranetFallbackPath").mockImplementation(target =>
			target.startsWith(`${primaryRoot}${path.sep}`)
				? path.join(fallbackRoot, path.relative(primaryRoot, target))
				: undefined,
		);
		const files: { stat(path: string): Promise<typeof presentFile> } = fs;
		const stat = spyOn(files, "stat").mockImplementation(async target => {
			if (cached.includes(target)) return presentFile;
			throw Object.assign(new Error("missing"), { code: "ENOENT" });
		});
		const mkdir = spyOn(fs, "mkdir").mockRejectedValue(new Error("persistent cache is read-only"));
		const fetch = spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
		const h = harness();
		h.send({ type: "transcribe", id: "warm-fallback", modelKey: offlineKey, audio: Float32Array.of(1, 2) });
		expect(await h.waitFor("transcription", "warm-fallback")).toMatchObject({ text: "hello world" });
		expect(
			stat.mock.calls
				.map(([target]) => target)
				.filter(target => cached.includes(target))
				.sort(),
		).toEqual(cached.sort());
		expect(mkdir).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
	});

	it("downloads missing files into the persistent model cache when the shared directory is full", async () => {
		spyOn(fs, "mkdir").mockRestore();
		spyOn(fs, "stat").mockRestore();
		await using root = await TempDir.create();
		const primary = root.join("shared");
		const fallback = root.join("persistent");
		spyOn(registry, "sttModelCacheDir").mockReturnValue(primary);
		spyOn(dirs, "intranetFallbackPath").mockImplementation(target => (target === primary ? fallback : undefined));
		for (const file of [onlineSpec.files.encoder, onlineSpec.files.decoder, onlineSpec.files.joiner]) {
			await Bun.write(path.join(fallback, file), "cached");
		}
		const full = Object.assign(new Error("full"), { code: "ENOSPC" });
		spyOn(fs, "mkdir").mockRejectedValueOnce(full);
		const fetch = spyOn(globalThis, "fetch").mockResolvedValue(new Response("downloaded tokens"));
		const h = harness();
		h.send({ type: "download", id: "storage-fallback", modelKey: key });
		expect(await h.waitFor("downloaded", "storage-fallback")).toEqual({ type: "downloaded", id: "storage-fallback" });
		expect(await Bun.file(path.join(fallback, onlineSpec.files.tokens)).text()).toBe("downloaded tokens");
		expect(await Bun.file(path.join(primary, onlineSpec.files.tokens)).exists()).toBe(false);
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it("reports startup failure without waiting for audio and suppresses cancelled failure", async () => {
		spyOn(fs, "mkdir").mockRejectedValueOnce(new Error("model cache unavailable"));
		const h = harness();
		h.start("failed");
		expect(await h.waitFor("error", "failed")).toMatchObject({
			error: expect.stringContaining("model cache unavailable"),
		});
		const load = holdModelLoad();
		h.start("failed-cancel");
		await nextTurn();
		h.cancel("failed-cancel");
		expect(await h.eventsAfter(() => load.fail(new Error("cancelled cache failure")))).toBe(0);
	});

	it("propagates native decode errors through the existing error protocol", async () => {
		spyOn(OnlineRecognizer.prototype, "decode").mockImplementationOnce(() => {
			throw new Error("native decode failed");
		});
		const h = harness();
		h.start("decode-error");
		h.audio("decode-error", 1);
		expect(await h.waitFor("error", "decode-error")).toMatchObject({
			error: expect.stringContaining("native decode failed"),
		});
		h.stop("decode-error");
		await nextTurn();
		expect(h.events.some(event => event.type === "stream_done")).toBe(false);
	});

	it("supports online batch transcription and leaves offline decodeAsync intact", async () => {
		const offlineDecode = spyOn(offlineRecognizer, "decodeAsync");
		const h = harness();
		h.send({ type: "transcribe", id: "batch-online", modelKey: key, audio: Float32Array.of(1, 2, 3) });
		expect(await h.waitFor("transcription", "batch-online")).toEqual({
			type: "transcription",
			id: "batch-online",
			text: "hello world tail",
		});
		expect(OnlineRecognizer.instances[0]!.streams[0]!.finishCalls).toBe(1);
		expect(offlineDecode).not.toHaveBeenCalled();
		h.send({ type: "transcribe", id: "batch-offline", modelKey: offlineKey, audio: Float32Array.of(1, 2) });
		expect(await h.waitFor("transcription", "batch-offline")).toEqual({
			type: "transcription",
			id: "batch-offline",
			text: "hello world",
		});
		expect(offlineDecode).toHaveBeenCalledTimes(1);
	});

	it("stops scheduling previews after consecutive decodes slower than the preview cadence", async () => {
		let now = 0;
		spyOn(performance, "now").mockImplementation(() => now);
		// Every decode takes 500 ms, past the 450 ms preview cadence.
		spyOn(offlineRecognizer, "decodeAsync").mockImplementation(async stream => {
			now += 500;
			return { text: stream.samples.length > 0 ? "hello" : "" };
		});
		const h = harness();
		h.start("slow", offlineKey);
		const speech = new Float32Array(16_000 * 0.6).fill(0.1);
		for (let i = 0; i < 3; i++) {
			h.send({ type: "stream_audio", id: "slow", audio: speech });
			await nextTurn();
		}
		expect(h.events.filter(event => event.type === "partial")).toHaveLength(2);
		h.stop("slow");
		expect(await h.done("slow")).toBe("hello");
	});
});

describe("online stream terminal boundaries", () => {
	it("finishes an empty stream without inventing a segment", async () => {
		const h = harness();
		h.start("empty");
		h.stop("empty");
		expect(await h.done("empty")).toBe("");
		expect(transcriptEvents(h.events)).toEqual([{ type: "stream_done", id: "empty", text: "" }]);
	});

	it("does not recommit an endpoint when Stop has no remaining speech", async () => {
		const h = harness();
		h.start("last-endpoint");
		h.audio("last-endpoint", 1, -1);
		await h.waitFor("segment", "last-endpoint");
		h.stop("last-endpoint");
		expect(await h.done("last-endpoint")).toBe("hello");
		expect(h.events.filter(event => event.type === "segment")).toHaveLength(1);
	});

	it("cancels before the asynchronous model load begins", async () => {
		const h = harness();
		h.start("cancel-now");
		h.cancel("cancel-now");
		await nextTurn();
		expect(h.events).toEqual([]);
		expect(OnlineRecognizer.instances[0]!.streams).toHaveLength(0);
	});
});

describe("offline input length limit", () => {
	it("cuts audio past the model's input limit at a pause and keeps the tail", async () => {
		const decode = spyOn(offlineRecognizer, "decodeAsync");
		const second = 16_000;
		// Continuous low-level speech (decodes to no word) with one short pause at 27–27.3 s,
		// marker words at both ends, and 31 s in total: past the 30 s limit.
		const audio = new Float32Array(31 * second).fill(0.1);
		audio.fill(0, 27 * second, 27.3 * second);
		audio[0] = 1;
		audio[audio.length - 1] = 3;
		const h = harness();
		h.send({ type: "transcribe", id: "long", modelKey: limitedKey, audio });
		expect(await h.waitFor("transcription", "long")).toEqual({
			type: "transcription",
			id: "long",
			text: "hello tail",
		});
		const lengths = decode.mock.calls.map(([stream]) => stream.samples.length);
		expect(lengths).toHaveLength(2);
		expect(lengths[0]).toBeGreaterThan(27 * second);
		expect(lengths[0]).toBeLessThan(27.3 * second);
		expect(lengths[0]! + lengths[1]!).toBe(audio.length);
	});
});

describe("accelerated device fallback", () => {
	it("tells the client which device the model fell back to and why", async () => {
		// The worker keeps loaded models warm; only this test loads whisper-base.
		const whisperKey: registry.SttModelKey = "whisper-base";
		mock.restore();
		spyOn(fs, "mkdir").mockResolvedValue(undefined);
		spyOn(fs, "stat").mockResolvedValue(presentFile);
		spyOn(runtime, "loadSherpaRuntime").mockResolvedValue(nativeRuntime);
		spyOn(device, "tinyModelDeviceLoadOrder").mockReturnValue(["cuda", "cpu"]);
		const transformers = {
			pipeline: async (_task: string, _repo: string, options: { device: string }) => {
				if (options.device === "cuda") throw new Error("CUDA out of memory\nstack");
				return async () => ({ text: "" });
			},
		};
		spyOn(MemoizedRuntime.prototype, "load").mockResolvedValue(transformers);
		const h = harness();
		h.start("gpu", whisperKey);
		expect(await h.waitFor("device_fallback", "gpu")).toEqual({
			type: "device_fallback",
			id: "gpu",
			modelKey: whisperKey,
			device: "cuda",
			fallbackDevice: "cpu",
			error: "CUDA out of memory\nstack",
		});
		h.cancel("gpu");
	});
});

describe("Whisper language detection in live sessions", () => {
	// Sample values stand for what was said: English speech, German speech, or noise.
	const ENGLISH = 0.5;
	const GERMAN = 0.25;
	const NOISE = 0.125;
	const SOT = 9;
	const TRANSCRIBE = 7;
	const NO_TIMESTAMPS = 8;
	const LANG_TO_ID = { "<|en|>": 0, "<|de|>": 1 };
	const VOCAB = 10;
	const chunk = (value: number, seconds = 0.3) => new Float32Array(16_000 * seconds).fill(value);

	type Processor = (inputIds: bigint[][], logits: { dims: number[]; data: Float32Array }) => unknown;

	/**
	 * A multilingual Whisper double. Its pipeline emulates transformers.js generation of
	 * the decoder prompt: with `language` it takes that language; with `logits_processor`
	 * it greedily generates the prompt from `decoder_input_ids`, scoring German first iff
	 * the audio holds German speech. Any separate model forward is counted. The model
	 * finishes loading once `loaded` settles.
	 */
	function fakeWhisper(
		loaded: Promise<void> = Promise.resolve(),
		checkCache?: (repo: string, cacheDir: string) => void,
	) {
		const record = { forwards: 0, decodeLanguages: [] as unknown[], cacheDirs: [] as string[] };
		const model = Object.assign(
			async () => {
				record.forwards++;
				throw new Error("a separate forward pass is not expected");
			},
			{
				generation_config: {
					decoder_start_token_id: SOT,
					lang_to_id: LANG_TO_ID,
					task_to_id: { transcribe: TRANSCRIBE },
					no_timestamps_token_id: NO_TIMESTAMPS,
					eos_token_id: 3,
					begin_suppress_tokens: [],
				},
				_retrieve_init_tokens: ({ language }: { language: string }) => [
					SOT,
					LANG_TO_ID[`<|${language}|>` as keyof typeof LANG_TO_ID],
				],
			},
		);
		const pipeline = Object.assign(
			async (audio: Float32Array, options: Record<string, unknown>) => {
				let language = options.language;
				const processors = options.logits_processor as Processor[] | undefined;
				if (processors) {
					const ids = [(options.decoder_input_ids as number[]).map(BigInt)];
					while (ids[0]!.length < 4) {
						const data = new Float32Array(VOCAB);
						data[audio.includes(GERMAN) ? 1 : 0] = 2;
						data[5] = 3; // a text token that would win without the processor
						for (const processor of processors) processor(ids, { dims: [1, VOCAB], data });
						ids[0]!.push(BigInt(data.indexOf(Math.max(...data))));
					}
					language = ids[0]![1] === 1n ? "de" : "en";
				}
				record.decodeLanguages.push(language);
				return { text: audio.includes(GERMAN) ? "hallo" : audio.includes(ENGLISH) ? "hello" : "" };
			},
			{ model },
		);
		spyOn(device, "tinyModelDeviceLoadOrder").mockReturnValue(["cpu"]);
		const transformers = {
			env: {},
			LogLevel: { ERROR: 0 },
			pipeline: async (_task: string, repo: string, { cache_dir }: { cache_dir: string }) => {
				record.cacheDirs.push(cache_dir);
				checkCache?.(repo, cache_dir);
				await loaded;
				return pipeline;
			},
		};
		spyOn(workerRuntime, "loadTransformersRuntime").mockResolvedValue(transformers);
		return record;
	}

	const whisperSpec = registry.getSttModelSpec("whisper-base")!;
	let whisperKey: registry.SttModelKey;
	beforeEach(() => {
		// A fresh key per test: the worker keeps loaded models warm.
		whisperKey = `whisper-worker-test-${nextKey}` as registry.SttModelKey;
		spyOn(registry, "getSttModelSpec").mockImplementation(requested =>
			requested === whisperKey ? whisperSpec : undefined,
		);
	});

	it("pins the session language on the first utterance with words, not on noise", async () => {
		const whisper = fakeWhisper();
		const h = harness();
		h.start("lang", whisperKey);
		for (const audio of [chunk(NOISE), chunk(0), chunk(GERMAN), chunk(0), chunk(ENGLISH)]) {
			h.send({ type: "stream_audio", id: "lang", audio });
		}
		h.stop("lang");
		expect(await h.done("lang")).toBe("hallo hello");
		// Noise detects as English but transcribes empty; German speech then decides the session.
		expect(whisper.decodeLanguages).toEqual(["en", "de", "de"]);
	});

	it("detects within each preview and segment decode, without a separate model pass", async () => {
		const whisper = fakeWhisper();
		const h = harness();
		h.start("previews", whisperKey);
		for (let i = 0; i < 2; i++) {
			h.send({ type: "stream_audio", id: "previews", audio: chunk(GERMAN, 0.6) });
			await nextTurn();
		}
		h.stop("previews");
		expect(await h.done("previews")).toBe("hallo");
		expect(h.events.filter(event => event.type === "partial")).toHaveLength(2);
		// Two previews and the final segment, each one decode that found German itself.
		expect(whisper.decodeLanguages).toEqual(["de", "de", "de"]);
		expect(whisper.forwards).toBe(0);
	});

	it.each([
		{ name: "matches the model default", suffix: "_quantized", override: undefined, reuse: true },
		{ name: "matches the override", suffix: "_fp16", override: "FP16", reuse: true },
		{ name: "has only the old precision", suffix: "_quantized", override: "FP16", reuse: false },
	])("chooses the right Whisper cache when the persistent cache $name", async ({ suffix, override, reuse }) => {
		await using root = await TempDir.create();
		const primary = root.join("shared");
		const fallback = root.join("persistent");
		spyOn(dirs, "getTinyModelsCacheDir").mockReturnValue(primary);
		spyOn(dirs, "intranetFallbackPath").mockImplementation(target =>
			target.startsWith(primary + path.sep) ? path.join(fallback, path.relative(primary, target)) : undefined,
		);
		for (const file of [
			"config.json",
			`onnx/encoder_model${suffix}.onnx`,
			`onnx/decoder_model_merged${suffix}.onnx`,
		]) {
			await Bun.write(root.join("persistent", whisperSpec.repo, file), "cached");
		}
		const savedDtype = Bun.env.PI_TINY_DTYPE;
		restoreEnvValue("PI_TINY_DTYPE", override);
		try {
			const whisper = fakeWhisper();
			const h = harness();
			h.send({ type: "transcribe", id: "whisper-cache", modelKey: whisperKey, audio: chunk(ENGLISH) });
			expect(await h.waitFor("transcription", "whisper-cache")).toMatchObject({ text: "hello" });
			expect(whisper.cacheDirs).toEqual([reuse ? fallback : primary]);
		} finally {
			restoreEnvValue("PI_TINY_DTYPE", savedDtype);
		}
	});

	it("keeps using the shared weights of a different Whisper model after a storage fallback", async () => {
		await using root = await TempDir.create();
		const shared = root.join("shared");
		const persistent = root.join("persistent");
		const secondKey = `whisper-worker-test-${nextKey}-second` as registry.SttModelKey;
		const secondSpec = registry.STT_MODELS.find(spec => spec.key === "whisper-small")!;
		spyOn(registry, "getSttModelSpec").mockImplementation(requested =>
			requested === whisperKey ? whisperSpec : requested === secondKey ? secondSpec : undefined,
		);
		spyOn(dirs, "getTinyModelsCacheDir").mockReturnValue(shared);
		spyOn(dirs, "intranetFallbackPath").mockImplementation(target =>
			target === shared || target.startsWith(shared + path.sep)
				? path.join(persistent, path.relative(shared, target))
				: undefined,
		);
		for (const file of [
			"config.json",
			"onnx/encoder_model_quantized.onnx",
			"onnx/decoder_model_merged_quantized.onnx",
		]) {
			await Bun.write(path.join(shared, secondSpec.repo, file), "cached");
		}
		const savedDtype = Bun.env.PI_TINY_DTYPE;
		restoreEnvValue("PI_TINY_DTYPE", undefined);
		try {
			const whisper = fakeWhisper(undefined, (repo, cacheDir) => {
				if (repo === whisperSpec.repo && cacheDir === shared) {
					throw Object.assign(new Error("cache is full"), { code: "ENOSPC" });
				}
			});
			const h = harness();
			h.send({ type: "transcribe", id: "first-model", modelKey: whisperKey, audio: chunk(ENGLISH) });
			expect(await h.waitFor("transcription", "first-model")).toMatchObject({ text: "hello" });
			h.send({ type: "transcribe", id: "second-model", modelKey: secondKey, audio: chunk(ENGLISH) });
			expect(await h.waitFor("transcription", "second-model")).toMatchObject({ text: "hello" });
			expect(whisper.cacheDirs).toEqual([shared, persistent, shared]);
		} finally {
			restoreEnvValue("PI_TINY_DTYPE", savedDtype);
		}
	});

	it("loads the Whisper model before the Sherpa VAD shares its process", async () => {
		// Windows binds Sherpa's and onnxruntime-node's same-named `onnxruntime.dll` to
		// whichever loads first; only Whisper's newer copy can serve both.
		const whisperLoaded = Promise.withResolvers<void>();
		fakeWhisper(whisperLoaded.promise);
		const sherpaLoad = spyOn(runtime, "loadSherpaRuntime").mockResolvedValue(nativeRuntime);
		const h = harness();
		h.start("order", whisperKey);
		h.send({ type: "stream_audio", id: "order", audio: chunk(ENGLISH) });
		h.stop("order");
		for (let i = 0; i < 5; i++) await nextTurn();
		expect(sherpaLoad).not.toHaveBeenCalled();
		whisperLoaded.resolve();
		expect(await h.done("order")).toBe("hello");
		expect(sherpaLoad).toHaveBeenCalledTimes(1);
	});
});
