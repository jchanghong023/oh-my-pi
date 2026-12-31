import { promisify } from "node:util";
import type * as Zlib from "node:zlib";
import {
	type RequestBodyEncoding,
	type RequestCompressionPolicy,
	resolveRequestCompression,
} from "@oh-my-pi/pi-catalog/compat/request-compression";
import { $flag, logger } from "@oh-my-pi/pi-utils";
import type { FetchImpl, Model } from "../types";
import {
	checkUploadHandoff,
	measureUpload,
	recordSizeRefusal,
	rejectOversize,
	REQUEST_BODY_LIMIT,
	type RequestBudget,
} from "./request-budget";

// Lazy loader: keeps node:zlib off CLI startup until a request body is actually gzip-compressed.
let gzipFn: ((buf: Zlib.InputType, options?: Zlib.ZlibOptions) => Promise<Buffer>) | undefined;
function gzip(buf: Zlib.InputType, options?: Zlib.ZlibOptions): Promise<Buffer> {
	if (!gzipFn) {
		const zlib = require("node:zlib") as typeof Zlib;
		gzipFn = promisify(zlib.gzip);
	}
	return gzipFn(buf, options);
}

/** Bodies below one TCP segment gain nothing from compression; skip them. */
export const MIN_COMPRESSED_BODY_BYTES = 1024;

const COMPRESSION_LEVEL = { gzip: 6, zstd: 3 } as const;
const BOUNDED_COMPRESSION_LEVEL = { gzip: 9, zstd: 22 } as const;

/** Only rejected budgeted uploads need their actual serialized size for recovery. */
export const rejectedUploadBytes = new WeakMap<Response, number>();

/**
 * `<origin> <encoding>` pairs a host has rejected. Latched per host and
 * encoding so one host's rejection never disables compression elsewhere, and
 * the next request falls back to that host's next accepted encoding.
 */
const rejectedEncodings = new Set<string>();
/** A bounded Codex retry must not change encoding selection for other models or ordinary sessions. */
const boundedCodexRejections = new Set<string>();
// Local handoff or fitting can replace the body without advancing the service attempt.
const rejectedCodexBodies = new WeakMap<Set<string>, bigint>();

/**
 * `<origin> <status>` pairs where a non-JSON refusal of a compressed body
 * recurred on the uncompressed resend: something in front of the host refuses
 * every request (a blocking proxy, an edge challenge), not the encoding. Later
 * refusals with that status skip the resend instead of doubling each attempt.
 */
const encodingUnrelatedRefusals = new Set<string>();

type RequestRefusal = "host" | "proxy" | "size";
let httpSizeRefusals: WeakSet<Response> | undefined;

type RequestHeaders = RequestInit["headers"];

const COMPRESSION_HANDLED = Symbol("omp.compressionHandled");
const boundedCompressionFetches = new WeakSet<FetchImpl>();
type CompressionInit = RequestInit & {
	[COMPRESSION_HANDLED]?: true;
};

function requestUrl(input: string | URL | Request): string | undefined {
	if (typeof input === "string") return input;
	if (input instanceof URL) return input.href;
	return undefined;
}

function hasContentEncoding(headers: RequestHeaders): boolean {
	if (!headers) return false;
	if (headers instanceof Headers) return headers.has("content-encoding");
	if (Array.isArray(headers)) return headers.some(([name]) => name.toLowerCase() === "content-encoding");
	for (const name in headers) {
		if (name.toLowerCase() === "content-encoding") return true;
	}
	return false;
}

/** Adds `Content-Encoding`, preserving the caller's header container and casing. */
function withContentEncoding(headers: RequestHeaders, encoding: RequestBodyEncoding, bounded: boolean): RequestHeaders {
	if (headers instanceof Headers) {
		const copy = new Headers(headers);
		copy.set("Content-Encoding", encoding);
		if (bounded) copy.delete("Content-Length");
		return copy;
	}
	if (Array.isArray(headers)) {
		const copy = bounded ? headers.filter(([name]) => name.toLowerCase() !== "content-length") : [...headers];
		copy.push(["Content-Encoding", encoding]);
		return copy;
	}
	const copy: Record<string, string> = { ...headers, "Content-Encoding": encoding };
	if (bounded) {
		for (const name in copy) {
			if (name.toLowerCase() === "content-length") delete copy[name];
		}
	}
	return copy;
}

/** Off the event loop: a synchronous codec stalls the TUI ~120ms on a 9MB body. */
function compress(body: string | ArrayBufferView, encoding: RequestBodyEncoding, level: number): Promise<Uint8Array> {
	const bytes = typeof body === "string" ? body : new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
	return encoding === "zstd" ? Bun.zstdCompress(bytes, { level }) : gzip(bytes, { level });
}

function sendPlain(
	base: FetchImpl,
	input: string | URL | Request,
	init: RequestInit | undefined,
	budget?: RequestBudget,
): Promise<Response> {
	const sent = base(input, init);
	return budget ? sent.then(response => inspectPlainResponse(response, input, init, budget)) : sent;
}

function latchRejectedEncoding(origin: string, encoding: RequestBodyEncoding, status: number): void {
	rejectedEncodings.add(`${origin} ${encoding}`);
	logger.warn("Endpoint rejected compressed request body; disabling this encoding for the host", {
		origin,
		encoding,
		status,
	});
}

/** Reads a clone of {@link response}'s body; `undefined` when it cannot be read. */
async function bodyText(response: Response): Promise<string | undefined> {
	try {
		return await response.clone().text();
	} catch {
		return undefined;
	}
}

function isJson(text: string): boolean {
	try {
		JSON.parse(text);
		return true;
	} catch {
		return false;
	}
}

/** Distinguish an edge refusal from a provider permission or codec error. */
export function gatewayRefusal(
	response: { headers: Pick<Headers, "has">; statusText: string },
	body: string,
	uploadBytes: number,
	limit = REQUEST_BODY_LIMIT,
): "size" | "encoding" | undefined {
	const accessOrRateRefusal =
		/\b(?:access[-_\s]*(?:(?:is\s+)?denied|forbidden)|(?:un|not )authori[sz]ed|authenticat(?:e|ion)|authori[sz]ation|credentials?|api[-_ ]?key|permissions?|(?:insufficient|missing)[-_ ]?scopes?|rate[-_ ]?limit(?:ed|ing)?|too many requests|throttl(?:ed|ing))\b/i;
	if (
		response.headers.has("www-authenticate") ||
		response.headers.has("proxy-authenticate") ||
		response.headers.has("retry-after") ||
		accessOrRateRefusal.test(body) ||
		accessOrRateRefusal.test(response.statusText)
	) {
		return undefined;
	}
	const sizeRefusal = /\b(?:payload|request(?:[-_\s]+(?:body|entity))?)[-_\s]+(?:is[-_\s]+)?too[-_\s]+large\b/i;
	if (sizeRefusal.test(body) || sizeRefusal.test(response.statusText)) return "size";
	if (
		/\b(?:content[-_ ]encoding|unsupported (?:compression|encoding)|compressed uploads?|gzip|zstd|deflate|brotli)\b/i.test(
			body,
		)
	) {
		return "encoding";
	}
	if (
		uploadBytes >= limit * 0.9 &&
		/\b(?:blocked|rejected|forbidden)\b/i.test(body || response.statusText) &&
		(response.headers.has("via") || /\b(?:proxy|gateway)\b/i.test(body)) &&
		// A proxy can forward a provider's JSON error without changing its meaning.
		!isJson(body)
	) {
		return "size";
	}
	return undefined;
}

/** Provider retry policies must leave budgeted upload refusals to the caller. */
export function isHttpSizeRefusal(response: Response): boolean {
	return httpSizeRefusals?.has(response) === true;
}

function recordHttpSizeRefusal(
	response: Response,
	input: string | URL | Request,
	init: RequestInit | undefined,
	budget: RequestBudget,
	bytes: number,
): void {
	const signal = init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined;
	if (signal?.aborted) return;
	(httpSizeRefusals ??= new WeakSet()).add(response);
	recordSizeRefusal(budget, bytes, false);
}

async function inspectPlainResponse(
	response: Response,
	input: string | URL | Request,
	init: RequestInit | undefined,
	budget: RequestBudget,
): Promise<Response> {
	if (response.status !== 413 && response.status !== 403) return response;
	const bytes = rejectedUploadBytes.get(response) ?? 0;
	if (response.status === 403) {
		const body = await bodyText(response);
		if (body === undefined || gatewayRefusal(response, body, bytes, budget.maxUploadBytes) !== "size")
			return response;
	}
	recordHttpSizeRefusal(response, input, init, budget, bytes);
	return response;
}

/**
 * `host`: a JSON 400/415 matching the host's rejection pattern (or any JSON
 * 400/415 when none is assigned). `proxy`: a 400/403/415 whose body is not JSON,
 * empty included — provider APIs answer errors in JSON, so the body is presumed
 * to come from a proxy or TLS-inspecting gateway that may refuse a compressed
 * upload the host itself decodes. Budgeted 403s require evidence of a size
 * or codec refusal, independent of the response format.
 */
async function inspectCompressedResponse(
	response: Response,
	policy: RequestCompressionPolicy,
	uploadBytes: number | undefined,
	limit: number,
): Promise<RequestRefusal | undefined> {
	if (response.status === 413 && uploadBytes !== undefined) return "size";
	if (response.status !== 400 && response.status !== 403 && response.status !== 415) return undefined;
	const body = await bodyText(response);
	if (body === undefined) return undefined;
	if (response.status === 403 && uploadBytes !== undefined) {
		const refusal = gatewayRefusal(response, body, uploadBytes, limit);
		return refusal === "encoding" ? "proxy" : refusal;
	}
	if (isJson(body)) {
		if (response.status === 403) return undefined;
		return (policy.rejection?.test(body) ?? true) ? "host" : undefined;
	}
	return "proxy";
}

/**
 * Compresses request bodies from {@link model} to its provider's own endpoint
 * when its catalog rules declare encodings the endpoint decodes
 * (`request-encodings` / `endpoint-hosts` KDL axes). Long sessions resend
 * multi-MB transcripts every turn, so upload time dominates time-to-first-token
 * on ordinary uplinks.
 *
 * Install it beneath any body rewriter or signer (e.g. the cch attestation
 * patch): those must see the uncompressed bytes. Other hosts, small bodies,
 * bodies that already carry `Content-Encoding`, and `PI_REQUEST_COMPRESSION=0`
 * pass through untouched. A possible rejection — the host's decode error, or a
 * non-JSON 400/403/415 from a proxy in front of it — is resent uncompressed
 * once; only when that resend succeeds is the encoding latched off for the
 * host, so a genuine 400 never disables compression. When a non-JSON refusal
 * recurs uncompressed with the same status and a non-JSON body, that status
 * stops being re-checked for the host.
 * Bounded conversations instead return the refusal intact: the session owns
 * every retry and skips the rejected encoding for this logical request.
 */
export function wrapFetchForRequestCompression(base: FetchImpl, model: Model, budget?: RequestBudget): FetchImpl {
	if (boundedCompressionFetches.has(base)) return base;
	const uploadBudget = budget?.independentGateway ? undefined : budget;
	const limit = uploadBudget?.maxUploadBytes ?? REQUEST_BODY_LIMIT;
	const wrapped: FetchImpl = async (input, init?: CompressionInit) => {
		if (init?.[COMPRESSION_HANDLED]) return base(input, init);
		// In particular, a nested unbounded compressor must not recompress the
		// plain fallback after the bounded transport has measured it.
		if (budget) {
			init?.signal?.throwIfAborted();
			init = { ...init, [COMPRESSION_HANDLED]: true };
		}
		const raw = init?.body;
		const body = budget && raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw;
		const url = requestUrl(input);
		if (
			url === undefined ||
			!(typeof body === "string" || ArrayBuffer.isView(body)) ||
			// UTF-16 length undercounts UTF-8 bytes — fine for a size floor.
			(typeof body === "string" ? body.length : body.byteLength) < MIN_COMPRESSED_BODY_BYTES ||
			hasContentEncoding(init?.headers) ||
			!$flag("PI_REQUEST_COMPRESSION", true)
		) {
			return sendPlain(base, input, init, budget);
		}
		const policy = resolveRequestCompression(model, url);
		if (!policy) return sendPlain(base, input, init, budget);
		const origin = new URL(url).origin;
		const boundedCodex = budget && model.api === "openai-codex-responses";
		let plainRetryKey: string | undefined;
		let originalBytes: number | undefined;
		let smallestOversizedBody = Infinity;
		let smallestEncoding: RequestBodyEncoding | undefined;
		let rejected: { encoding: RequestBodyEncoding; status: number } | undefined;
		for (const encoding of policy.encodings) {
			const key = `${origin} ${encoding}`;
			if (rejectedEncodings.has(key) || (boundedCodex && boundedCodexRejections.has(key))) continue;
			if (budget?.rejectedEncodings?.has(key)) {
				if (
					boundedCodex &&
					budget.attempt === 1 &&
					rejectedCodexBodies.get(budget.rejectedEncodings) === Bun.hash(body)
				)
					plainRetryKey = key;
				continue;
			}
			const level = (budget ? BOUNDED_COMPRESSION_LEVEL : COMPRESSION_LEVEL)[encoding];
			let compressed: Uint8Array;
			try {
				compressed = await compress(body, encoding, level);
			} catch (error) {
				logger.debug("Request body compression failed", {
					origin,
					encoding,
					error: error instanceof Error ? error.message : String(error),
				});
				if (budget) continue;
				return sendPlain(base, input, init);
			}
			if (uploadBudget && compressed.byteLength > limit) {
				if (compressed.byteLength < smallestOversizedBody) {
					smallestOversizedBody = compressed.byteLength;
					smallestEncoding = encoding;
				}
				continue;
			}

			originalBytes ??= typeof body === "string" ? Buffer.byteLength(body) : body.byteLength;
			if (uploadBudget && boundedCodex && budget.attempt !== undefined)
				measureUpload(uploadBudget, compressed.byteLength, encoding);
			if (uploadBudget?.handoffAt !== undefined) {
				init?.signal?.throwIfAborted();
				checkUploadHandoff(uploadBudget, compressed.byteLength, originalBytes);
			}
			const headers = withContentEncoding(init?.headers, encoding, budget !== undefined);
			const response = await base(input, { ...init, body: compressed, headers });
			const suspect = await inspectCompressedResponse(
				response,
				policy,
				budget ? compressed.byteLength : undefined,
				limit,
			);
			if (suspect === "size" && budget) {
				recordHttpSizeRefusal(response, input, init, budget, originalBytes);
				return response;
			}
			if (!suspect) {
				if (response.ok && rejected) latchRejectedEncoding(origin, rejected.encoding, rejected.status);
				return response;
			}
			const refusal = `${origin} ${response.status}`;
			if (suspect === "proxy" && encodingUnrelatedRefusals.has(refusal)) return response;

			// Even a locally fitting plain fallback can hit a tighter remote limit.
			if (budget) {
				(budget.rejectedEncodings ??= new Set()).add(key);
				if (boundedCodex && budget.attempt === 0) rejectedCodexBodies.set(budget.rejectedEncodings, Bun.hash(body));
				if (budget.attempt !== undefined) return response;
			}
			await response.body?.cancel().catch(() => {});
			// A fitting alternate encoding can rescue a body that cannot be resent plain.
			if (uploadBudget && originalBytes > limit) {
				rejected ??= { encoding, status: response.status };
				continue;
			}
			const plain = await sendPlain(base, input, init, budget);
			if (plain.ok) {
				latchRejectedEncoding(origin, encoding, response.status);
			} else if (suspect === "proxy" && plain.status === response.status) {
				// A JSON body means the resend reached the provider; its own error says
				// nothing about whether the proxy refuses every request.
				const plainBody = await bodyText(plain);
				if (plainBody !== undefined && !isJson(plainBody)) encodingUnrelatedRefusals.add(refusal);
			}
			return plain;
		}
		if (uploadBudget && (originalBytes !== undefined || smallestOversizedBody < Infinity)) {
			originalBytes ??= typeof body === "string" ? Buffer.byteLength(body) : body.byteLength;
			if (originalBytes > limit) {
				init?.signal?.throwIfAborted();
				const bytes = Math.min(originalBytes, smallestOversizedBody);
				if (boundedCodex && budget.attempt !== undefined)
					measureUpload(uploadBudget, bytes, bytes < originalBytes ? smallestEncoding : undefined);
				rejectOversize(uploadBudget, bytes, false, originalBytes);
			}
		}
		const plain = await sendPlain(base, input, init, budget);
		if (plainRetryKey && plain.ok) boundedCodexRejections.add(plainRetryKey);
		return plain;
	};
	if (base.preconnect) wrapped.preconnect = base.preconnect;
	if (budget) boundedCompressionFetches.add(wrapped);
	return wrapped;
}

/** Test hook: clears every per-host latch. */
export function resetRequestCompressionForTesting(): void {
	rejectedEncodings.clear();
	boundedCodexRejections.clear();
	encodingUnrelatedRefusals.clear();
}
