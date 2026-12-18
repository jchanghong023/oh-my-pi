import { sanitizeText } from "../sanitize-text";

const SENSITIVE_NAME = /key|secret|token|pass(word|phrase)?|auth|credential|cookie|dsn|proxy/i;
const REQUEST_CONTENT =
	/(?:\b(?:request[ _-]*(?:body|payload|content)|body|payload|prompt|messages)\b["']?\s*[:=]\s*|\bHTTP\/[\d.]+\s+\d+\b[^{]*\{)[\s\S]*/gi;
const SECRET_HEADER = /(\b(?:proxy-authorization|authorization|set-cookie|cookie)\s*:\s*)[^\r\n]+/gi;
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const SECRET_FIELD =
	/(\b[\w.-]*(?:api[ _-]?key|secret|token|pass(?:word|phrase)?|authorization|auth|credential|cookie|private[ _-]?key)[\w.-]*["']?\s*[:=]\s*)(?:\[REDACTED\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:bearer|basic)\s+\S+|[^,\s;}\]]+)/gi;
const SECRET_ARG = /(--(?:api-key|access-token|token|password|secret)\s+)(?:"[^"]*"|'[^']*'|\S+)/gi;
const SECRET_PREFIX = /\b(?:sk-[\w-]{8,}|(?:ghp_|gho_|github_pat_|xox[baprs]-)[\w-]{8,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g;
const WEB_URL = /\bhttps?:\/\/[^\s<>"'`]+/gi;

/** Scrub potentially sensitive diagnostic text without emitting the environment itself. */
export function createDiagnosticRedactor(): (text: string) => string {
	const values = new Set<string>();
	for (const [name, value] of Object.entries(process.env)) {
		if (value && SENSITIVE_NAME.test(name)) values.add(value);
	}
	const secrets = [...values]
		.sort((a, b) => b.length - a.length)
		.map(value =>
			// A short credential can occur incidentally inside another word.
			value.length < 4 ? new RegExp(`(?<!\\w)${RegExp.escape(value)}(?!\\w)`, "g") : value,
		);
	return text => {
		let result = sanitizeText(text);
		for (const secret of secrets) result = result.replaceAll(secret, "[REDACTED]");
		return result
			.replace(WEB_URL, url => url.replace(/\/\/[^/@\s]+@/, "//[REDACTED]@").replace(/[?#].*/, "?[REDACTED]"))
			.replace(REQUEST_CONTENT, "[request content omitted]")
			.replace(PRIVATE_KEY, "[REDACTED]")
			.replace(SECRET_HEADER, "$1[REDACTED]")
			.replace(SECRET_FIELD, "$1[REDACTED]")
			.replace(SECRET_ARG, "$1[REDACTED]")
			.replace(SECRET_PREFIX, "[REDACTED]");
	};
}
