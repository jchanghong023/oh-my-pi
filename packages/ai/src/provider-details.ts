import { formatBytes } from "@oh-my-pi/pi-utils";
import {
	getOpenAICodexTransportDetails,
	getOpenAICodexWebSocketDebugStats,
	type OpenAICodexTransportDetails,
} from "./providers/openai-codex-state";
import type {
	Api,
	Model,
	Provider,
	ProviderResponseMetadata,
	ProviderSessionState,
	WebSocketRequestInfo,
} from "./types";

export interface ProviderDetailField {
	label: string;
	value: string;
}

export interface ProviderDetails {
	provider: Provider;
	api: Api;
	fields: ProviderDetailField[];
}

export interface ProviderDetailsContext {
	model: Model<Api>;
	sessionId?: string;
	authMode?: string;
	/**
	 * Human-readable description of the active credential, e.g.
	 * `"broker http://omp.internal:8765 · oauth #5 (foo@bar.com)"`.
	 * Rendered as a `Source` field; omitted when undefined.
	 */
	credentialSource?: string;
	preferWebsockets?: boolean;
	maxContext?: number;
	/** When the trace belongs to another model, don't supplement it with the selected model's state. */
	otherRequestModel?: string;
	lastTransport?: "http" | "sse" | "websocket";
	webSocketRequest?: WebSocketRequestInfo;
	requestBody?: ProviderResponseMetadata["requestBody"];
	providerSessionState?: Map<string, ProviderSessionState>;
}

export function getProviderDetails(context: ProviderDetailsContext): ProviderDetails {
	const endpoint = formatEndpoint(context.model.baseUrl);
	const fields: ProviderDetailField[] = [
		{ label: "Model", value: context.model.id },
		{ label: "API", value: context.model.api },
		{ label: "Auth", value: context.authMode ?? "auto" },
		{ label: "Endpoint", value: endpoint },
	];
	if (context.credentialSource) {
		fields.push({ label: "Source", value: context.credentialSource });
	}

	if (context.maxContext && (context.model.api === "openai-codex-responses" || context.model.api === "cursor-agent")) {
		fields.push({ label: "Token window", value: "Input fitted locally; this API does not accept an output cap" });
	}
	let transport: string = context.lastTransport ?? "none";
	let compression = transport === "websocket" ? "unknown" : (context.requestBody?.encoding ?? "none");
	let webSocketRequest = context.webSocketRequest;
	let codexIncremental: boolean | undefined;
	let bodySize = "none";
	if (context.model.api === "openai-codex-responses") {
		const model = context.model as Model<"openai-codex-responses">;
		const codexDetails = getOpenAICodexTransportDetails(model, context);
		fields.push({ label: "WebSocket", value: formatCodexWebSocket(codexDetails) });
		fields.push({ label: "Reuse", value: formatCodexReuse(codexDetails, context.sessionId) });
		if (!context.otherRequestModel) {
			if (codexDetails.lastTransport) transport = formatCodexTransport(codexDetails);
			if (transport === "websocket" || (transport === "none" && codexDetails.websocketConnected)) {
				compression = codexDetails.websocketCompression ?? "unknown";
			}
			const request = getOpenAICodexWebSocketDebugStats(model, context)?.lastTurn?.request;
			if (request?.transport === "websocket") {
				webSocketRequest ??= request.webSocketRequest;
				codexIncremental = request.previousResponseIdPresent;
			} else if (request?.compression !== undefined) {
				const c = request.compression;
				compression = c ? `${c.encoding}-${c.level}` : "uncompressed";
				if (c) bodySize = `${(c.originalBytes / 1024).toFixed(1)} → ${(c.compressedBytes / 1024).toFixed(1)} KiB`;
			}
		}
	}
	if (context.otherRequestModel) fields.push({ label: "Last request model", value: context.otherRequestModel });
	if (webSocketRequest) {
		transport = "websocket";
		compression = webSocketRequest.compression;
	}
	fields.push({ label: "Transport", value: transport }, { label: "Compression", value: compression });
	const body = context.requestBody;
	if (transport === "websocket") {
		const incremental = webSocketRequest?.incremental ?? codexIncremental;
		if (incremental !== undefined) {
			fields.push({ label: "Last request", value: incremental ? "incremental" : "full" });
		}
		fields.push(
			{ label: "Original body", value: webSocketRequest ? formatBytes(webSocketRequest.bytes) : "unknown" },
			{ label: "Uploaded body", value: "not observable" },
		);
	} else if (body) {
		fields.push(
			{
				label: "Original body",
				value: body.originalBytes === undefined ? "unknown" : formatBytes(body.originalBytes),
			},
			{ label: "Uploaded body", value: formatBytes(body.uploadBytes) },
		);
	} else {
		fields.push({ label: "Body size", value: bodySize });
	}

	return {
		provider: context.model.provider,
		api: context.model.api,
		fields,
	};
}

function formatEndpoint(baseUrl: string): string {
	try {
		const parsed = new URL(baseUrl);
		const path = parsed.pathname.replace(/\/$/, "");
		return `${parsed.origin}${path || "/"}`;
	} catch {
		return baseUrl;
	}
}

function formatCodexTransport(details: OpenAICodexTransportDetails): string {
	if (details.lastTransport === "websocket") return "websocket";
	if (details.lastTransport === "sse" && (details.websocketDisabled || details.fallbackCount > 0)) {
		return "sse (fallback)";
	}
	return "sse";
}

function formatCodexWebSocket(details: OpenAICodexTransportDetails): string {
	if (!details.websocketPreferred) return "off";
	if (details.websocketDisabled) return "disabled after fallback";
	if (details.websocketConnected) return "connected";
	if (details.prewarmed) return "prewarmed";
	return details.hasSessionState ? "enabled" : "waiting for first request";
}

function formatCodexReuse(details: OpenAICodexTransportDetails, sessionId: string | undefined): string {
	if (!sessionId) return "no session key";
	return details.canAppend ? "append enabled" : "full request";
}
