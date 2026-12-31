import type { AgentMessage, MessageCountOptions, Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, ImageContent, UserContentBlock } from "@oh-my-pi/pi-ai";
import { isUnresolvedBlobRef } from "@oh-my-pi/pi-ai/utils/blob-ref";
import type { Settings } from "../config/settings";
import { convertToLlm } from "./messages";
import { inlineImageFromDataUri, prepareContextImages } from "./provider-image-budget";

// Store digests rather than retaining image data after its history leaves the window.
interface Recognition {
	text?: string;
	pending?: Promise<string>;
	signal?: AbortSignal;
}

const results = new WeakMap<Settings, Map<string, Recognition>>();
const failure = "[图片 OCR：图片文字识别失败]";

function localData(image: ImageContent): string | undefined {
	return image.data && !isUnresolvedBlobRef(image.data) ? image.data : inlineImageFromDataUri(image.url)?.data;
}

type ContentBlock = UserContentBlock | AssistantMessage["content"][number];

export function ocrSource(part: ContentBlock): ImageContent | undefined {
	return part.type === "image" ? part : part.type === "video" ? part.preview : undefined;
}

export function hasOcrImages(message: AgentMessage): boolean {
	if (message.role === "fileMention")
		return message.files.some(file => (file.video ? file.video.preview : file.image));
	return "content" in message && Array.isArray(message.content) && message.content.some(ocrSource);
}

/** Use the same recognized text for synchronous estimates and summaries, never changing the transcript. */
export function withCachedOcr<M extends AgentMessage>(message: M, settings: Settings): M {
	if (!("content" in message) || !Array.isArray(message.content) || !hasOcrImages(message)) return message;
	const content: ContentBlock[] = [];
	for (const part of message.content) {
		const image = ocrSource(part);
		if (!image) {
			content.push(part);
			continue;
		}
		const data = localData(image);
		const text = data ? results.get(settings)?.get(Bun.SHA256.hash(data, "hex"))?.text : failure;
		if (text === undefined) {
			content.push(part);
			continue;
		}
		if (part.type === "video") content.push({ ...part, preview: undefined });
		content.push({ type: "text", text });
	}
	return { ...message, content };
}

export function countContextMessages(
	tokenizer: Tokenizer,
	messages: readonly AgentMessage[],
	settings: Settings | undefined,
	options?: MessageCountOptions,
): number {
	if (!settings?.maxContext) return tokenizer.countMessages(messages, options);
	let total = 0;
	for (const message of messages) {
		// File mentions become separate text and image messages on the wire. Count
		// those same blocks, not the image stored alongside the local file record.
		if (message.role === "fileMention" && hasOcrImages(message)) {
			for (const part of convertToLlm([message]))
				total += tokenizer.countMessage(withCachedOcr(part, settings), options);
		} else {
			total += tokenizer.countMessage(withCachedOcr(message, settings), options);
		}
	}
	return total;
}

async function recognize(data: string, signal?: AbortSignal): Promise<string> {
	const proc = Bun.spawn(["jchocr", "--stdin"], {
		stdin: Buffer.from(data, "base64"),
		stdout: "pipe",
		stderr: "pipe",
		signal,
	});
	const [code, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	if (code !== 0) throw new Error(stderr.trim() || `jchocr exited with code ${code}`);
	return stdout.trim() ? `[图片 OCR]\n${stdout}` : "[图片 OCR：未识别到文字]";
}

export async function ocrImage(
	image: ImageContent,
	settings: Settings,
	signal?: AbortSignal,
	notify?: (reason: string) => void,
): Promise<string> {
	signal?.throwIfAborted();
	const data = localData(image);
	if (!data) {
		notify?.("图片文字识别失败 (jchocr)：没有可供本地识别的图片数据");
		return failure;
	}
	let cache = results.get(settings);
	if (!cache) {
		cache = new Map();
		results.set(settings, cache);
	}
	const key = Bun.SHA256.hash(data, "hex");
	const previous = cache.get(key);
	if (previous?.text && previous.text !== failure) return previous.text;
	// A different cancellation scope must not kill another caller's recognition.
	if (previous?.pending && previous.signal === signal) return previous.pending;
	const entry: Recognition = { signal };
	cache.set(key, entry);
	entry.pending = recognize(data, signal)
		.then(text => {
			signal?.throwIfAborted();
			cache.set(key, { text });
			return text;
		})
		.catch(error => {
			if (cache.get(key) === entry) {
				if (signal?.aborted) cache.delete(key);
				else cache.set(key, { text: failure });
			}
			signal?.throwIfAborted();
			const reason = error instanceof Error ? error.message : String(error);
			notify?.(`图片文字识别失败 (jchocr)：${reason}`);
			return failure;
		});
	return entry.pending;
}

export async function ocrContext(
	context: Context,
	settings: Settings,
	signal?: AbortSignal,
	notify?: (reason: string) => void,
): Promise<Context> {
	if (!settings.maxContext) return context;
	signal?.throwIfAborted();
	return prepareContextImages(context, image => ocrImage(image, settings, signal, notify));
}
