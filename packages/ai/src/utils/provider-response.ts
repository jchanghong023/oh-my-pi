import type { Api, FetchImpl, Model, ProviderResponseMetadata, StreamOptions } from "../types";

/** Associate sizes with the exact attempt, including concurrent requests and plain retries. */
export const requestBodySizes = new WeakMap<Response, NonNullable<ProviderResponseMetadata["requestBody"]>>();

export function normalizeProviderResponse(
	response: Response,
	requestId?: string | null,
	metadata?: Record<string, unknown>,
): ProviderResponseMetadata {
	const headers: Record<string, string> = {};
	response.headers.forEach((value, key) => {
		headers[key.toLowerCase()] = value;
	});
	const providerResponse: ProviderResponseMetadata = {
		status: response.status,
		headers,
	};
	const requestBody = requestBodySizes.get(response);
	if (requestBody) providerResponse.requestBody = requestBody;
	if (requestId !== undefined) providerResponse.requestId = requestId;
	if (metadata !== undefined) providerResponse.metadata = metadata;
	return providerResponse;
}

export async function notifyProviderResponse(
	options: Pick<StreamOptions, "onResponse"> | undefined,
	response: Response,
	model?: Model<Api>,
	requestId?: string | null,
	metadata?: Record<string, unknown>,
): Promise<void> {
	if (!options?.onResponse) return;
	await options.onResponse(normalizeProviderResponse(response, requestId, metadata), model);
}

/** Retain a failed response's upload metadata until the adapter has handled its error. */
export function captureFailedUpload(fetch: FetchImpl, capture?: (response?: Response) => void): FetchImpl {
	if (!capture) return fetch;
	const observed: FetchImpl = async (input, init) => {
		capture();
		const response = await fetch(input, init);
		if (!response.ok && requestBodySizes.has(response)) capture(response);
		return response;
	};
	if (fetch.preconnect) observed.preconnect = fetch.preconnect;
	return observed;
}

/**
 * Stamp the stored credential row that signs a request onto every response its
 * provider reports, so usage headers are credited to that row rather than to
 * whichever credential the session is pinned to when the response lands.
 */
export function withResponseCredential(
	onResponse: StreamOptions["onResponse"],
	credentialId: number | undefined,
): StreamOptions["onResponse"] {
	if (!onResponse || credentialId === undefined) return onResponse;
	return (response, model, signal) => onResponse({ ...response, credentialId }, model, signal);
}
