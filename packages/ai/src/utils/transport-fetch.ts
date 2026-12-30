import { allowsLoginAt } from "@oh-my-pi/pi-catalog/compat/auth";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { stencilCloudTunnelUrl } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { isUnexpectedSocketCloseMessage, resolveExtraCa, withExtraCaInit } from "@oh-my-pi/pi-utils";
import { readBoundedBody } from "@oh-my-pi/pi-utils/bounded-json";
import { isCompanyOffline } from "@oh-my-pi/pi-utils/dirs";
import { ConfigurationError, ConnectionLostBeforeResponseError } from "../error";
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
import { getProxyForProvider, type SystemProxyRequestInit, withProxyInit } from "./proxy";
import {
	checkUploadHandoff,
	dispatchBudgetedPrompt,
	rejectOversize,
	REQUEST_BODY_LIMIT,
	type RequestBudget,
} from "./request-budget";
import { hasContentEncoding, wrapFetchForRequestCompression } from "./request-compression";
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

/** Bytes `fetch` sends for `body`, or `undefined` when only reading it would tell. */
function requestBodyBytes(body: RequestInit["body"]): number | undefined {
	if (typeof body === "string") return Buffer.byteLength(body);
	return body instanceof ArrayBuffer || ArrayBuffer.isView(body) ? body.byteLength : undefined;
}

/**
 * Calls `fetch` with the request untouched. A socket closed before the response
 * headers rejects with how long the request ran and how large its body was,
 * keeping Bun's error as `cause`. Once headers arrive `fetch` has resolved, so a
 * later drop fails the body read with its own error.
 */
async function fetchNamingLostConnection(
	fetch: FetchImpl,
	input: string | URL | Request,
	init: RequestInit | undefined,
): Promise<Response> {
	const startedAt = performance.now();
	try {
		return await fetch(input, init);
	} catch (error) {
		if (!(error instanceof Error) || !isUnexpectedSocketCloseMessage(error.message)) throw error;
		throw new ConnectionLostBeforeResponseError(error, {
			bodyBytes: requestBodyBytes(init?.body),
			bodySent: undefined,
			elapsedMs: performance.now() - startedAt,
		});
	}
}

/** Stamped on a fetch already built by {@link transportFetch}. */
const TRANSPORT_FETCH = Symbol("omp.transportFetch");

type TransportFetch = FetchImpl & {
	[TRANSPORT_FETCH]?: {
		source?: FetchImpl;
		beforeDispatch?: () => void;
		beforePromptDispatch?: () => void;
		budget?: RequestBudget;
		pinnedOrigin?: string;
		directGateway: boolean;
	};
};

/** Arm only the inference POST, not earlier probes or provider setup requests. */
export function armPromptDispatch(options?: { fetch?: FetchImpl; beforePromptDispatch?: () => void }): void {
	if (!options?.beforePromptDispatch) return;
	const transport = (options.fetch as TransportFetch | undefined)?.[TRANSPORT_FETCH];
	if (transport) (transport.budget ?? transport).beforePromptDispatch = options.beforePromptDispatch;
}

/** Check the bytes selected for HTTP, including an uncompressed resend. */
function limitHttpBody(send: FetchImpl, budget: RequestBudget): FetchImpl {
	const bounded: FetchImpl = async (input, init) => {
		const signal = init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined;
		signal?.throwIfAborted();
		const body = init?.body;
		let bytes: number;
		if (typeof body === "string") bytes = Buffer.byteLength(body);
		else if (ArrayBuffer.isView(body) || body instanceof ArrayBuffer) bytes = body.byteLength;
		else if (body instanceof Blob) bytes = body.size;
		else if (body != null || (input instanceof Request && input.body)) {
			// Preserve native serialization (for example, a multipart boundary) while
			// retaining at most the budget, even for a streaming body.
			const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
			const data = await readBoundedBody(request, REQUEST_BODY_LIMIT, { signal: request.signal });
			if (data?.truncated) rejectOversize(budget, REQUEST_BODY_LIMIT + 1, false);
			input = request;
			init = { ...init, headers: request.headers, body: data?.bytes as Uint8Array<ArrayBuffer> | undefined };
			bytes = data?.bytes.byteLength ?? 0;
		} else return send(input, init);
		if (bytes > REQUEST_BODY_LIMIT) rejectOversize(budget, bytes, false);
		checkUploadHandoff(budget, bytes);
		return send(input, init);
	};
	if (send.preconnect) bounded.preconnect = send.preconnect;
	return bounded;
}

/**
 * The one fetch every inference request goes through. Per call it applies, in
 * order: the inference User-Agent default, `NODE_EXTRA_CA_CERTS`, the
 * proxy, and `PI_REQ_DEBUG` request/response recording — then
 * calls `fetchImpl` (or the model's default fetch) exactly once. A connection
 * the default fetch loses before the response is reported with the request's
 * elapsed time and body size.
 *
 * A request whose signal already aborted is refused with the signal's reason,
 * as `fetch` refuses it, before `beforeDispatch` and without calling
 * `fetchImpl`. `beforeDispatch` runs for every other HTTP attempt, including
 * retries, before dispatch bookkeeping; a thrown refusal prevents that attempt.
 *
 * `deltaTunnel` (the request's `deltaTunnel` option, with its session id) sends
 * the provider's inference POSTs through its WebSocket delta tunnel when it has
 * one ({@link deltaTunnelUrl}); budgeted turns skip this optional tunnel.
 *
 * Idempotent: the built fetch is stamped and returned as-is on later passes
 * for the same budget and gateway routing constraints.
 * `streamSimple` re-enters `stream`, and `streamSimpleRequest` re-enters itself
 * on auth retries, so without the stamp each entry point would add another
 * layer (three PI_REQ_DEBUG dumps for one request).
 */
export function transportFetch(
	model: Model<Api>,
	fetchImpl: FetchImpl | undefined,
	beforeDispatch?: () => void,
	deltaTunnel?: { sessionId?: string },
	budget?: RequestBudget,
): FetchImpl {
	const directGateway = model.provider === "codeagent" && allowsLoginAt(model.provider, model.baseUrl);
	if (directGateway && (model.api !== "openai-completions" || model.transport !== undefined)) {
		throw new ConfigurationError("CodeAgent must use its gateway's Chat Completions transport");
	}
	const pinnedOrigin =
		directGateway || (model.provider === "company" && isCompanyOffline()) ? new URL(model.baseUrl).origin : undefined;
	const given = fetchImpl as TransportFetch | undefined;
	const previous = given?.[TRANSPORT_FETCH];
	if (given && previous) {
		budget ??= previous.budget;
		if (
			previous.budget === budget &&
			previous.pinnedOrigin === pinnedOrigin &&
			previous.directGateway === directGateway
		) {
			return given;
		}
		// Rebuild from the source rather than retaining stale request constraints.
		fetchImpl = previous.source;
		beforeDispatch ??= previous.beforeDispatch;
	}
	const direct =
		fetchImpl ??
		(model.provider === "anthropic" && model.api === "anthropic-messages" ? lazyCoworkFetch : globalThis.fetch);
	const http: FetchImpl = fetchImpl ?? ((input, init) => fetchNamingLostConnection(direct, input, init));
	const proxyUrl = directGateway ? undefined : getProxyForProvider(model.provider);
	// Cowork uses node:https, which does not read the standard proxy variables.
	const proxyFallback = direct === lazyCoworkFetch ? "standard" : undefined;
	// The tunnel sits below the debug recorder: PI_REQ_DEBUG still sees whole requests and responses.
	const tunnelUrl = !directGateway && !budget && deltaTunnel ? deltaTunnelUrl(model) : undefined;
	const base =
		deltaTunnel && tunnelUrl
			? lazyTunnelFetch(http, {
					url: tunnelUrl,
					sessionId: deltaTunnel.sessionId,
					lane: model.transport === "pi-native" ? model.provider : undefined,
				})
			: http;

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
			// The CodeAgent gateway uses plaintext HTTP; never let an egress proxy see the employee ID.
			const routeInit: SystemProxyRequestInit = directGateway
				? { ...init, redirect: "error", proxy: false }
				: { ...init, redirect: "error" };
			init = routeInit;
		}
		beforeDispatch?.();
		const post = (init?.method ?? (input instanceof Request ? input.method : "GET")) === "POST";
		if (post) {
			recordDispatchOrigin(model, input);
		}
		init = withInferenceUserAgent(input, init);
		const extraCa = resolveExtraCa();
		if (extraCa) init = withExtraCaInit(init, extraCa);
		if (proxyUrl || proxyFallback) init = withProxyInit(input, init, proxyUrl, proxyFallback);
		const session = isRequestDebugEnabled() ? await createFetchRequestDebugSession(input, init) : undefined;
		if (post) {
			signal?.throwIfAborted();
			if (budget) dispatchBudgetedPrompt(budget);
			else if (stamp.beforePromptDispatch) {
				stamp.beforePromptDispatch();
				stamp.beforePromptDispatch = undefined;
			}
		}
		const response = await base(input, init);
		const result = session ? await session.wrapResponse(response) : response;
		const body = init?.body;
		if (!tunnelUrl) {
			const uploadBytes =
				typeof body === "string"
					? Buffer.byteLength(body)
					: ArrayBuffer.isView(body) || body instanceof ArrayBuffer
						? body.byteLength
						: budget && body instanceof Blob
							? body.size
							: undefined;
			if (uploadBytes !== undefined) {
				const encoded = hasContentEncoding(init?.headers ?? (input instanceof Request ? input.headers : undefined));
				requestBodySizes.set(result, { uploadBytes, originalBytes: encoded ? undefined : uploadBytes });
			}
		}
		return result;
	};
	if (direct.preconnect) fetch.preconnect = direct.preconnect;
	const send = budget && !budget.independentGateway ? limitHttpBody(fetch, budget) : fetch;
	const result: TransportFetch = budget ? wrapFetchForRequestCompression(send, model, undefined, budget) : fetch;
	const stamp: NonNullable<TransportFetch[typeof TRANSPORT_FETCH]> = {
		source: fetchImpl,
		beforeDispatch,
		budget,
		pinnedOrigin,
		directGateway,
	};
	result[TRANSPORT_FETCH] = stamp;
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
export function withTransportFetch<
	T extends { fetch?: FetchImpl; deltaTunnel?: boolean; sessionId?: string; requestBudget?: RequestBudget },
>(model: Model<Api>, options: T, budget?: RequestBudget): T {
	budget ??= options.requestBudget ?? (options.fetch as TransportFetch | undefined)?.[TRANSPORT_FETCH]?.budget;
	const fetch = transportFetch(
		model,
		options.fetch,
		undefined,
		options.deltaTunnel === true ? { sessionId: options.sessionId } : undefined,
		budget,
	);
	if (fetch === options.fetch && budget === options.requestBudget) return options;
	return budget ? { ...options, fetch, requestBudget: budget } : { ...options, fetch };
}
