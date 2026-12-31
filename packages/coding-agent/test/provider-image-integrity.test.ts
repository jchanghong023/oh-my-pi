import { describe, expect, test } from "bun:test";
import type {
	Context,
	FetchImpl,
	ImageContent,
	Model,
	ProviderPayload,
	TextContent,
	ToolResultMessage,
	UserMessage,
} from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { streamBoundedRequest } from "@oh-my-pi/pi-coding-agent/session/bounded-request";
import { ContextLimit } from "@oh-my-pi/pi-coding-agent/session/context-limit";
import { ocrContext } from "@oh-my-pi/pi-coding-agent/session/image-ocr";
import {
	boundedImageBytes,
	dropUnreadableContextImages,
	fitBoundedContextImages,
} from "@oh-my-pi/pi-coding-agent/session/provider-image-budget";
import { createSettingsAwareStreamFn } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import {
	captureFetch,
	CHATGPT_BACKEND,
	createCodexTestModel,
	installCodexTestHooks,
	installScriptedWebSocket,
	nextTurn,
	wsSession,
} from "../../ai/test/helpers/tai5";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { fakeProcess, spySpawn } from "./helpers/ucodingagen14";

// This PNG decodes despite unusual IEND framing; the corrupt variant retains the signature and trailer.
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const bytes = Buffer.from(png, "base64");
const brokenPng = Buffer.concat([bytes.subarray(0, 20), bytes.subarray(40)]).toString("base64");
const inline = { type: "image", data: png, mimeType: "image/png" } satisfies ImageContent;
const broken = { ...inline, data: brokenPng };
const blob = `blob:sha256:${"a".repeat(64)}`;
const url = "https://cdn.example/shot.png";
const model = buildModel({
	id: "gpt-4.1",
	name: "GPT 4.1",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
});
const bedrock: Model = { ...model, api: "bedrock-converse-stream", provider: "amazon-bedrock" };

function user(content: (TextContent | ImageContent)[], providerPayload?: ProviderPayload): UserMessage {
	return { role: "user", content, timestamp: 0, providerPayload };
}

function tool(content: (TextContent | ImageContent)[]): ToolResultMessage {
	return { role: "toolResult", toolCallId: "call_1", toolName: "read", content, isError: false, timestamp: 0 };
}

function guard(context: Context, provider: Model = model): Promise<Context> {
	return dropUnreadableContextImages(context, provider);
}

const plain = { type: "text", text: "what is in this screenshot?" } as const;
const nativeText = { type: "input_text", text: plain.text };

function native(imageUrl: string): ProviderPayload {
	return {
		type: "openaiResponsesHistory",
		dt: true,
		items: [
			{
				type: "message",
				role: "user",
				content: [nativeText, { type: "input_image", detail: "auto", image_url: imageUrl }],
			},
		],
	};
}

function denseImage(width: number, height: number): ImageContent {
	const pixels = new Uint8Array(width * height * 3);
	let seed = 7;
	for (let i = 0; i < pixels.length; i++) {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		pixels[i] = seed >>> 24;
	}
	return { ...inline, data: encodeRawPng(pixels, width, height, 3, 0).toBase64() };
}

describe("--max-context image requests", () => {
	installCodexTestHooks();

	test("keeps ordinary WebSocket images local to that turn and replays only text over bounded HTTP", async () => {
		const large = { ...inline, data: encodeRawPng(new Uint8Array(130 * 110 * 3), 130, 110, 3, 0).toBase64() };
		const context = { messages: [user([plain, large, inline])] };
		const codex = createCodexTestModel(CHATGPT_BACKEND, { input: ["text", "image"] });
		const fetch = captureFetch();
		const ws = installScriptedWebSocket(socket => {
			socket.emit("error", new ErrorEvent("error", { message: "Invalid WebSocket frame: FIN must be set" }));
		});
		const settings = Settings.isolated({ "images.noAutoResize": true });
		const send = createSettingsAwareStreamFn(settings);
		using ordinary = wsSession("ordinary");
		const before = await send(codex, context, {
			apiKey: ordinary.apiKey,
			sessionId: ordinary.sessionId,
			providerSessionState: ordinary.providerSessionState,
			fetch,
		});
		expect((await before.result()).errorMessage).toContain("FIN must be set");
		expect(fetch.requests).toHaveLength(0);
		expect(JSON.stringify(ws.requests[0])).toContain(large.data);

		settings.maxContext = 30_000;
		using bounded = wsSession("bounded");
		const options = {
			apiKey: bounded.apiKey,
			sessionId: bounded.sessionId,
			providerSessionState: bounded.providerSessionState,
			fetch,
		};
		let turn: Context = context;
		for (let i = 0; i < 2; i++) {
			const reply = await (await send(codex, turn, options)).result();
			expect(reply.stopReason).toBe("stop");
			expect(fetch.requests).toHaveLength(i + 1);
			turn = nextTurn(turn, reply, `Continue ${i + 1}`);
		}
		const recovered = await (await send(codex, turn, options)).result();
		expect(recovered.content).toContainEqual(expect.objectContaining({ type: "text", text: "Hello" }));
		expect(ws.sockets).toHaveLength(1);
		expect(ws.requests).toHaveLength(1);
		expect(fetch.requests).toHaveLength(3);
		for (const { body } of fetch.requests) {
			expect(body).not.toHaveProperty("previous_response_id");
			const input = JSON.stringify(body.input);
			expect(input).toContain(plain.text);
			expect(input).not.toContain("input_image");
			expect(input).not.toContain("data:image/");
			expect(input).not.toContain(large.data);
			expect(input).not.toContain(png);
			expect(input.match(/未识别到文字|图片文字识别失败/g)).toHaveLength(2);
		}
		const history = JSON.stringify(fetch.requests[2]!.body.input);
		expect(history).toContain("Continue 1");
		expect(history).toContain("Continue 2");
		expect(context.messages[0]?.content).toEqual([plain, large, inline]);
	});

	test("replays video previews as OCR text only when bounded, preserving the video and surrounding text", async () => {
		const video = {
			type: "video" as const,
			videoId: "vid_1",
			sourcePath: "local://demo.mp4",
			mimeType: "video/mp4",
			preview: { ...inline },
		};
		const context: Context = {
			messages: [
				{ role: "user", content: [plain, video, { type: "text", text: "Check the title." }], timestamp: 0 },
			],
		};
		const original = structuredClone(context);
		const codex = createCodexTestModel(CHATGPT_BACKEND, { input: ["text", "image"], preferWebsockets: false });
		const fetch = captureFetch();
		const settings = Settings.isolated();
		const notices: string[] = [];
		const send = createSettingsAwareStreamFn(settings, undefined, { notifyOcr: reason => notices.push(reason) });
		const ocr = spySpawn(() => fakeProcess("Demo title"));
		using ordinary = wsSession("ordinary-preview");
		const before = await send(codex, context, { apiKey: ordinary.apiKey, fetch });
		expect((await before.result()).stopReason).toBe("stop");
		expect(JSON.stringify(fetch.requests[0]!.body.input)).toContain(png);
		expect(ocr.calls).toHaveLength(0);

		settings.maxContext = 30_000;
		using bounded = wsSession("bounded-preview");
		let turn = context;
		for (let i = 1; i <= 2; i++) {
			const reply = await (await send(codex, turn, { apiKey: bounded.apiKey, fetch })).result();
			expect(reply.stopReason).toBe("stop");
			const input = JSON.stringify(fetch.requests[i]!.body.input);
			expect(input).toMatch(/what is in this screenshot\?.*\[图片 OCR\]\\nDemo title.*Check the title\./);
			expect(input).not.toContain("input_image");
			expect(input).not.toContain(png);
			if (i === 1) {
				turn = nextTurn(turn, reply, "Continue");
				turn.messages.push({
					role: "user",
					content: [{ ...video, videoId: "vid_2", preview: { ...inline, data: blob } }],
					timestamp: 2,
				});
			} else {
				expect(input).toContain("图片文字识别失败");
				expect(input).not.toContain(blob);
			}
		}
		expect(notices).toEqual(["图片文字识别失败 (jchocr)：没有可供本地识别的图片数据"]);
		expect(ocr.cmds()).toEqual([["jchocr", "--stdin"]]);
		expect(context).toEqual(original);
	});

	test("keeps Anthropic gzip transport and full instructions after replacing a large image with OCR text", async () => {
		await using kit = new LeanSessionKit();
		const settings = Settings.isolated();
		settings.maxContext = 200_000;
		const session = await kit.start({ settings });
		const limit = new ContextLimit(settings.maxContext);
		const claude = getBundledModel("anthropic", "claude-sonnet-4-6");
		const image = { ...inline, data: encodeRawPng(new Uint8Array(190 * 177 * 3), 190, 177, 3, 0).toBase64() };
		const question = user([plain, image]);
		const context = { systemPrompt: ["Stable instructions. ".repeat(7_000)], messages: [question] };
		const uploads: Uint8Array<ArrayBuffer>[] = [];
		const fetch: FetchImpl = async (_input, init) => {
			expect(new Headers(init?.headers).get("content-encoding")).toBe("gzip");
			uploads.push(init?.body as Uint8Array<ArrayBuffer>);
			return new Response();
		};
		const reply = await streamBoundedRequest(
			session,
			limit,
			claude,
			context.messages,
			await ocrContext(context, settings),
			{},
			async (model, outgoing, options) => {
				const send = transportFetch(model, fetch, undefined, undefined, options?.requestBudget);
				await send("https://api.anthropic.com/v1/messages", { method: "POST", body: JSON.stringify(outgoing) });
				const stream = new AssistantMessageEventStream();
				stream.push({ type: "done", reason: "stop", message: createAssistantMessage("A screenshot") });
				return stream;
			},
		).result();
		expect(reply.content).toContainEqual({ type: "text", text: "A screenshot" });
		expect(uploads).toHaveLength(1);
		expect(uploads[0]!.byteLength).toBeLessThanOrEqual(100_000);
		const sent = new TextDecoder().decode(Bun.gunzipSync(uploads[0]!));
		expect(sent).toContain(context.systemPrompt[0]!);
		expect(sent).toContain(plain.text);
		expect(sent).toMatch(/未识别到文字|图片文字识别失败/);
		expect(sent).not.toContain('"type":"image"');
		expect(sent).not.toContain(image.data);
		expect(question.content).toEqual([plain, image]);
	});

	test("shares one budget across messages, native replay and screenshots without changing originals", async () => {
		const large = denseImage(201, 160);
		const small = denseImage(110, 80);
		const reference = `data:image/png;base64,${large.data}`;
		const smallerReference = `data:image/png;base64,${small.data}`;
		const screenshot: ToolResultMessage = {
			...tool([plain, large]),
			toolName: "computer",
			providerMetadata: {
				type: "computer",
				screenshot: { type: "computer_screenshot", image_url: reference },
				acknowledgedSafetyChecks: [],
			},
		};
		const first = user([plain, { ...large, data: "", url: reference }]);
		const second = tool([small]);
		const third = user([plain], native(reference));
		const remote = user([{ ...large, url }]);
		const video = {
			...tool([plain]),
			providerMetadata: {
				type: "video_read",
				execution: "client",
				output: { frames: [{ timestamp_seconds: 3, image_url: reference }] },
			},
		} satisfies ToolResultMessage;
		const context = { messages: [first, second, third, screenshot, remote, video] };
		const used = 4 * reference.length + smallerReference.length;
		expect(boundedImageBytes(context)).toBe(used);
		expect(await fitBoundedContextImages(context, model, used)).toBe(context);

		const budget = 12_000;
		const fitted = await fitBoundedContextImages(context, model, budget);
		expect(boundedImageBytes(fitted)).toBeLessThanOrEqual(budget);
		expect(fitted.messages[4]).toBe(remote);
		const urls = JSON.stringify(fitted).match(/data:image\/[^"]+/g);
		expect(urls).toHaveLength(4);
		const result = fitted.messages[1];
		if (result?.role !== "toolResult" || result.content[0]?.type !== "image") {
			throw new Error("expected an inline tool result image");
		}
		const resized = result.content[0];
		expect(`data:${resized.mimeType};base64,${resized.data}`.length).toBeLessThanOrEqual(
			Math.floor((smallerReference.length * budget) / used),
		);
		expect((await new Bun.Image(Buffer.from(resized.data, "base64")).metadata()).width).toBeLessThanOrEqual(110);
		for (const fittedUrl of urls!) {
			expect(fittedUrl.length).toBeLessThanOrEqual(Math.floor((reference.length * budget) / used));
			const image = new Bun.Image(Buffer.from(fittedUrl.split(",")[1]!, "base64"));
			expect((await image.metadata()).width).toBeLessThanOrEqual(201);
		}
		expect(first.content).toEqual([plain, { ...large, data: "", url: reference }]);
		expect(second.content).toEqual([small]);
		expect(third.providerPayload).toEqual(native(reference));
		expect(screenshot.providerMetadata).toMatchObject({ screenshot: { image_url: reference } });
		expect(video.providerMetadata.output.frames[0]?.image_url).toBe(reference);
	});

	test("downscales dense images below the normal resize floor and omits only when no image fits", async () => {
		const stb = { ...model, imageInputDecoder: "stb" } as const;
		const large = denseImage(180, 110);
		const context = { messages: [user([plain, large])] };
		const fitted = await fitBoundedContextImages(context, stb, 160);
		const message = fitted.messages[0];
		const image = Array.isArray(message?.content) ? message.content[1] : undefined;
		if (image?.type !== "image") throw new Error("expected a valid downscaled image");
		const decoded = await new Bun.Image(Buffer.from(image.data, "base64")).metadata();
		expect(decoded.width).toBeLessThan(100);
		expect(decoded.height).toBeLessThan(100);
		expect(boundedImageBytes(fitted, stb)).toBeLessThanOrEqual(160);

		const omitted = await fitBoundedContextImages(context, stb, 16);
		expect(omitted.messages[0]).toMatchObject({
			content: [plain, { type: "text", text: expect.stringContaining("omitted") }],
		});
		expect(context.messages[0]?.content).toEqual([plain, large]);
	});
});

describe("dropUnreadableContextImages", () => {
	test("degrades only the undecodable block and keeps sibling bytes", async () => {
		const valid = user([inline]);
		const { messages } = await guard({ messages: [valid, tool([plain, broken, inline])] });
		expect(messages[0]).toBe(valid);
		expect(messages[1]).toMatchObject({
			role: "toolResult",
			content: [plain, { type: "text", text: expect.stringContaining("image omitted") }, inline],
		});
	});

	test("degrades invalid inline data and references unsupported by the active API", async () => {
		// Bun.Image tolerates this cut JPEG, but strict provider decoders reject it.
		const jpeg = Buffer.from(await new Bun.Image(bytes).jpeg().bytes());
		const samples: [ImageContent, string][] = [
			[{ ...inline, mimeType: "image/jpeg", data: jpeg.subarray(0, -8).toString("base64") }, "truncated JPEG data"],
			[{ ...inline, data: "" }, "empty image data"],
			[{ ...broken, providerFile: { provider: "anthropic", id: "file-anthropic" } }, "image omitted"],
			[{ ...inline, data: `${png.slice(0, 20)}!${png.slice(20)}` }, "invalid base64"],
			[{ ...inline, mimeType: "image/jpeg" }, "contains image/png"],
		];
		const { messages } = await guard({ messages: [user(samples.map(([image]) => image))] });
		expect(messages[0]).toMatchObject({
			content: samples.map(([, reason]) => ({ type: "text", text: expect.stringContaining(reason) })),
		});
		const rejected = await guard({ messages: [user([{ ...broken, url }])] }, bedrock);
		expect(rejected.messages[0]).toMatchObject({
			content: [{ type: "text", text: expect.stringContaining("image omitted") }],
		});
	});

	test("keeps decodable and reference-backed blocks without decoding absent reference bytes", async () => {
		const images: ImageContent[] = [
			inline,
			{ ...inline, data: "", url },
			{
				...inline,
				data: "",
				mimeType: "application/octet-stream",
				providerFile: { provider: "openai", id: "file-abc" },
			},
		];
		const context = { messages: [user(images), tool(images)] };
		expect(await guard(context)).toBe(context);
	});

	test.each([
		[`data:image/png;base64,${brokenPng}`, "image omitted"],
		["data:image/png,", "image omitted"],
		["data:image/png,%ZZ", "image omitted"],
		[blob, "unresolved blob reference"],
	])("replaces invalid native replay images with wire-safe text (%s)", async (reference, reason) => {
		const original = user([plain], native(reference));
		const { messages } = await guard({ messages: [original] });
		const message = messages[0];
		if (message?.role !== "user") throw new Error("expected user message");
		expect(message.content).toBe(original.content);
		expect(message.providerPayload).toMatchObject({
			type: "openaiResponsesHistory",
			items: [{ content: [nativeText, { type: "input_text", text: expect.stringContaining(reason) }] }],
		});
		if (reference === blob) expect(JSON.stringify(message.providerPayload)).not.toContain(blob);
	});

	test.each([`data:image/png;base64,${png}`, url])("keeps usable native replay images (%s)", async reference => {
		const context = { messages: [user([plain], native(reference))] };
		expect(await guard(context)).toBe(context);
	});

	test.each([
		[`data:image/png;base64,${brokenPng}`, false],
		[blob, false],
		[`data:image/png;base64,${png}`, true],
	] as const)("retains only usable computer screenshots (%s)", async (reference, valid) => {
		const result: ToolResultMessage = {
			...tool([plain]),
			toolName: "computer",
			providerMetadata: {
				type: "computer",
				screenshot: { type: "computer_screenshot", image_url: reference },
				acknowledgedSafetyChecks: [],
			},
		};
		const context = { messages: [result] };
		const guarded = await guard(context);
		if (valid) expect(guarded).toBe(context);
		else {
			const message = guarded.messages[0];
			if (message?.role !== "toolResult") throw new Error("expected tool result");
			expect(message.providerMetadata).toBeUndefined();
			expect(message.content).toBe(result.content);
		}
	});
});
