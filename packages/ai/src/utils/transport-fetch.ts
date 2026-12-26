import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { stencilCloudTunnelUrl } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { NonRetryableFetchError, resolveExtraCa, withExtraCaInit } from "@oh-my-pi/pi-utils";
import { readBoundedBody } from "@oh-my-pi/pi-utils/bounded-json";
import { ConfigurationError } from "../error";
import type * as CoworkFetchModule from "../providers/cowork-fetch";
import { withInferenceUserAgent } from "../providers/inference-headers";
import { piNativeTunnelUrl } from "../providers/pi-native-client";

// Lazy loader: keeps cowork-fetch (node:https, internal:http, node:tls, node:zlib)
// off CLI startup until an Anthropic Messages request actually runs.
let coworkFetchPromise: Promise<typeof CoworkFetchModule.coworkFetch> | undefined;
const lazyCoworkFetch: FetchImpl = async (input, init) => {
	coworkFetchPromise ??= import("../providers/cowork-fetch").then(m => m.coworkFetch);
	const fn = await coworkFetchPromise;
	return fn(input, init);
};
import type { Api, FetchImpl, Model } from "../types";
import { requestBodySizes } from "./provider-response";
import { getProxyForProvider, withProxyInit } from "./proxy";
import { hasContentEncoding } from "./request-compression";
import { createFetchRequestDebugSession, isRequestDebugEnabled } from "./request-debug";
import type * as TunnelFetchModule from "./tunnel-fetch";

// Lazy loader: the delta tunnel brings node:zlib and the WebSocket channel, which only an
// opted-in request needs.
let tunnelFetchPromise: Promise<typeof TunnelFetchModule.tunnelFetch> | undefined;
function lazyTunnelFetch(direct: FetchImpl, target: TunnelFetchModule.TunnelFetchTarget): FetchImpl {
	let tunneled: FetchImpl | undefined;
	const fetch: FetchImpl = async (input, init) => {
		if (!tunneled) {
			tunnelFetchPromise ??= import("./tunnel-fetch").then(m => m.tunnelFetch);
			tunneled = (await tunnelFetchPromise)(direct, target);
		}
		return tunneled(input, init);
	};
	if (direct.preconnect) fetch.preconnect = direct.preconnect;
	return fetch;
}

/**
 * The delta tunnel `model`'s inference POSTs may ride: the `omp auth-gateway` a pi-native provider
 * streams through, or Stencil Cloud for a provider whose catalog rule marks one; else none.
 */
function deltaTunnelUrl(model: Model<Api>): string | undefined {
	if (model.transport === "pi-native") return piNativeTunnelUrl(model);
	return resolveCatalogPolicy(model).supportsDeltaTunnel === true ? stencilCloudTunnelUrl(model.baseUrl) : undefined;
}

/** Stamped on a fetch already built by {@link transportFetch}. */
const TRANSPORT_FETCH = Symbol("omp.transportFetch");

type TransportFetch = FetchImpl & { [TRANSPORT_FETCH]?: true | number };

export const REQUEST_SIZE_EXCEEDED = "--max-context: HTTP request body exceeds";

/** Below provider compression, including any retry without compression. */
function limitHttpBody(send: FetchImpl, limit: number): TransportFetch {
	const bounded: TransportFetch = async (input, init) => {
		const signal = init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined;
		signal?.throwIfAborted();
		const body = init?.body;
		let bytes: number;
		if (typeof body === "string") bytes = Buffer.byteLength(body);
		else if (ArrayBuffer.isView(body) || body instanceof ArrayBuffer) bytes = body.byteLength;
		else if (body instanceof Blob) bytes = body.size;
		else if (body != null || (input instanceof Request && input.body)) {
			// Preserve the exact encoding, including multipart boundaries, without consuming a stream twice.
			const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
			const data = await readBoundedBody(request, limit, { signal: request.signal });
			if (!data?.truncated) return send(request, { ...init, headers: request.headers, body: data?.bytes });
			throw new NonRetryableFetchError(`${REQUEST_SIZE_EXCEEDED} ${limit} bytes`);
		} else return send(input, init);
		if (bytes > limit) throw new NonRetryableFetchError(`${REQUEST_SIZE_EXCEEDED} ${limit} bytes (${bytes} bytes)`);
		return send(input, init);
	};
	if (send.preconnect) bounded.preconnect = send.preconnect;
	return bounded;
}

/**
 * The one fetch every inference request goes through. Per call it applies, in
 * order: the inference User-Agent default, `NODE_EXTRA_CA_CERTS`, the
 * proxy, and `PI_REQ_DEBUG` request/response recording — then
 * calls `fetchImpl` (or the model's default fetch) exactly once.
 *
 * A request whose signal already aborted is refused with the signal's reason,
 * as `fetch` refuses it, before `beforeDispatch` and without calling
 * `fetchImpl`. `beforeDispatch` runs for every other HTTP attempt, including
 * retries, before dispatch bookkeeping; a thrown refusal prevents that attempt.
 *
 * `deltaTunnel` (the request's `deltaTunnel` option, with its session id) sends
 * the provider's inference POSTs through its WebSocket delta tunnel when it has
 * one ({@link deltaTunnelUrl}); without it no socket is ever opened.
 *
 * Idempotent: the built fetch is stamped and returned as-is on later passes.
 * `streamSimple` re-enters `stream`, and `streamSimpleRequest` re-enters itself
 * on auth retries, so without the stamp each entry point would add another
 * layer (three PI_REQ_DEBUG dumps for one request).
 */
export function transportFetch(
	model: Model<Api>,
	fetchImpl: FetchImpl | undefined,
	beforeDispatch?: () => void,
	deltaTunnel?: { sessionId?: string },
	maxRequestBytes?: number,
): FetchImpl {
	const given = fetchImpl as TransportFetch | undefined;
	const existing = given?.[TRANSPORT_FETCH];
	if (given && existing) {
		if (maxRequestBytes === undefined || (existing !== true && existing <= maxRequestBytes)) return given;
		const bounded = limitHttpBody(given, maxRequestBytes);
		bounded[TRANSPORT_FETCH] = maxRequestBytes;
		return bounded;
	}
	const direct =
		given ??
		(model.provider === "anthropic" && model.api === "anthropic-messages" ? lazyCoworkFetch : globalThis.fetch);
	const proxyUrl = getProxyForProvider(model.provider);
	const pinnedOrigin = model.provider === "company" ? new URL(model.baseUrl).origin : undefined;
	// Cowork uses node:https, which does not read the standard proxy variables.
	const proxyFallback = direct === lazyCoworkFetch ? "standard" : undefined;
	// The tunnel sits below the debug recorder: PI_REQ_DEBUG still sees whole requests and responses.
	const tunnelUrl = deltaTunnel ? deltaTunnelUrl(model) : undefined;
	const base =
		deltaTunnel && tunnelUrl
			? lazyTunnelFetch(maxRequestBytes === undefined ? direct : limitHttpBody(direct, maxRequestBytes), {
					url: tunnelUrl,
					sessionId: deltaTunnel.sessionId,
					lane: model.transport === "pi-native" ? model.provider : undefined,
				})
			: direct;

	const fetch: TransportFetch = async (input, init) => {
		// A wrapper above the transport (body compression) can still be preparing
		// when the caller aborts; a fetch that ignores the signal would send anyway.
		const signal = init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined;
		signal?.throwIfAborted();
		if (pinnedOrigin !== undefined) {
			const url = input instanceof URL ? input : new URL(input instanceof Request ? input.url : input);
			if (url.origin !== pinnedOrigin || url.username || url.password) {
				throw new ConfigurationError(`${model.provider} requests must stay on the configured origin`);
			}
			init = { ...init, redirect: "error" };
		}
		beforeDispatch?.();
		if ((init?.method ?? (input instanceof Request ? input.method : "GET")) === "POST") {
			recordDispatchOrigin(model, input);
		}
		init = withInferenceUserAgent(input, init);
		const extraCa = resolveExtraCa();
		if (extraCa) init = withExtraCaInit(init, extraCa);
		if (proxyUrl || proxyFallback) init = withProxyInit(input, init, proxyUrl, proxyFallback);
		const session = isRequestDebugEnabled() ? await createFetchRequestDebugSession(input, init) : undefined;
		const response = await base(input, init);
		const result = session ? await session.wrapResponse(response) : response;
		const body = init?.body;
		if (!tunnelUrl && (typeof body === "string" || ArrayBuffer.isView(body) || body instanceof ArrayBuffer)) {
			const uploadBytes = typeof body === "string" ? Buffer.byteLength(body) : body.byteLength;
			const encoded = hasContentEncoding(init?.headers ?? (input instanceof Request ? input.headers : undefined));
			requestBodySizes.set(result, { uploadBytes, originalBytes: encoded ? undefined : uploadBytes });
		}
		return result;
	};
	if (base.preconnect) fetch.preconnect = base.preconnect;
	const result = !tunnelUrl && maxRequestBytes !== undefined ? limitHttpBody(fetch, maxRequestBytes) : fetch;
	result[TRANSPORT_FETCH] = maxRequestBytes ?? true;
	return result;
}

const dispatchOrigins = new Map<string, string>();
const DISPATCH_ORIGIN_CACHE_MAX = 1024;

function dispatchKey(model: Model<Api>): string {
	return `${model.provider}\u0000${model.baseUrl}`;
}

function recordDispatchOrigin(model: Model<Api>, input: string | URL | Request): void {
	let origin: string;
	try {
		origin = new URL(input instanceof Request ? input.url : input).origin;
	} catch {
		return;
	}
	const key = dispatchKey(model);
	if (dispatchOrigins.get(key) === origin) return;
	if (dispatchOrigins.size >= DISPATCH_ORIGIN_CACHE_MAX) dispatchOrigins.clear();
	dispatchOrigins.set(key, origin);
}

/**
 * Origin of the last inference request {@link model} actually sent, after
 * every dispatch-time rewrite (credential endpoints, env overrides, regional
 * hosts); `undefined` before its first request.
 */
export function lastDispatchOrigin(model: Model<Api>): string | undefined {
	return dispatchOrigins.get(dispatchKey(model));
}

/** Test hook: forgets every recorded dispatch origin. */
export function resetDispatchOriginsForTesting(): void {
	dispatchOrigins.clear();
}

/** Options-bag form of {@link transportFetch}; returns `options` untouched when its fetch is already built. */
export function withTransportFetch<T extends { fetch?: FetchImpl; deltaTunnel?: boolean; sessionId?: string }>(
	model: Model<Api>,
	options: T,
	maxRequestBytes?: number,
): T {
	const fetch = transportFetch(
		model,
		options.fetch,
		undefined,
		options.deltaTunnel === true ? { sessionId: options.sessionId } : undefined,
		maxRequestBytes,
	);
	return fetch === options.fetch ? options : { ...options, fetch };
}
