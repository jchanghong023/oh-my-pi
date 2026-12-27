import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getSecretPlaceholderKeyPath, isEnoent, logger } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { type NamedSecretEntry, type SecretEntry, SecretObfuscator } from "./obfuscator";
import { CONNECTION_URL_PASSWORD_RE, CREDENTIAL_PATTERNS, SECRET_ENV_PATTERNS } from "./patterns";
import { sanitizeSecretFriendlyName, secretEntriesNeedPlaceholderKey } from "./placeholder";
import { compileSecretRegex } from "./regex";
import { regexHasUnresolvableShortMatchFallback } from "./replacement";

const PLACEHOLDER_KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const cachedPlaceholderKeys = new Map<string, string>();

/**
 * Per-install secret key for the placeholder digest. Persisted under XDG state
 * and never sent to a provider, so model-visible placeholders cannot be reversed
 * by dictionary-hashing candidate secrets. Stable across sessions so persisted
 * transcripts deobfuscate consistently. Defaults to `getSecretPlaceholderKeyPath()`
 * — `$XDG_STATE_HOME/omp/secret-placeholder.key` (or `~/.omp/agent/secret-placeholder.key`
 * without XDG), per docs/secrets.md.
 */
export async function getSecretPlaceholderKey(keyDir?: string): Promise<string> {
	const keyPath = keyDir ? path.join(keyDir, "secret-placeholder.key") : getSecretPlaceholderKeyPath();
	const cached = cachedPlaceholderKeys.get(keyPath);
	if (cached !== undefined) return cached;

	const existing = await readPlaceholderKeyFile(keyPath, false);
	if (existing !== undefined) {
		cachedPlaceholderKeys.set(keyPath, existing);
		return existing;
	}

	const generated = crypto.randomBytes(32).toString("base64url");
	await fs.promises.mkdir(path.dirname(keyPath), { recursive: true });
	try {
		await fs.promises.writeFile(keyPath, generated, { flag: "wx", mode: 0o600 });
		cachedPlaceholderKeys.set(keyPath, generated);
		return generated;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		// Another process won the create race but may still be mid-write: `wx`
		// creates the file empty before the bytes land. Wait for non-empty content
		// instead of caching an empty key (which would be a known, dictionaryable
		// key and would not match tokens other processes persist with the real key).
		const winner = await readPlaceholderKeyFile(keyPath, true);
		if (winner === undefined) {
			throw new Error(`secret placeholder key at ${keyPath} exists but is empty or unreadable`);
		}
		cachedPlaceholderKeys.set(keyPath, winner);
		return winner;
	}
}

/** Return an existing placeholder key for redaction without creating a new key file. */
export function getExistingSecretPlaceholderKey(keyDir?: string): Promise<string | undefined> {
	return readExistingSecretPlaceholderKey(
		keyDir ? path.join(keyDir, "secret-placeholder.key") : getSecretPlaceholderKeyPath(),
	);
}

async function readExistingSecretPlaceholderKey(keyPath: string): Promise<string | undefined> {
	const cached = cachedPlaceholderKeys.get(keyPath);
	if (cached !== undefined) return cached;
	// Redaction-only: this key is loaded solely to redact an existing key file from
	// provider-visible tool output, never to mint placeholders. A truncated/corrupt
	// or unreadable key must NOT block startup for replace-only/no-secret sessions —
	// an invalid key is not a usable HMAC anyway, and a tool reading the same file
	// gets the same bytes, so there is nothing sensitive to redact.
	let existing: string | undefined;
	try {
		existing = await readPlaceholderKeyFile(keyPath, true);
	} catch {
		return undefined;
	}
	if (existing !== undefined) cachedPlaceholderKeys.set(keyPath, existing);
	return existing;
}

// Process-stable fallback for the sync lazy path when the key file cannot be
// persisted (e.g. unwritable config root on a headless run). Memoized so
// re-obfuscation within the process stays idempotent; placeholders simply lose
// cross-session stability, matching `defaultPlaceholderKey()` in obfuscator.ts.
let ephemeralSyncPlaceholderKey: string | undefined;

/**
 * Synchronous variant of `getSecretPlaceholderKey` for the lazy key provider
 * `SecretObfuscator` invokes inside its synchronous `obfuscate()` path when a
 * built-in credential-pattern entry first matches session content. Never
 * throws: an unreadable or unwritable key file degrades to a process-ephemeral
 * key (with a warning) instead of breaking the session.
 */
export function getSecretPlaceholderKeySync(keyDir?: string): string {
	const keyPath = keyDir ? path.join(keyDir, "secret-placeholder.key") : getSecretPlaceholderKeyPath();
	const cached = cachedPlaceholderKeys.get(keyPath);
	if (cached !== undefined) return cached;
	try {
		const existing = fs.readFileSync(keyPath, "utf8").trim();
		if (PLACEHOLDER_KEY_RE.test(existing)) {
			cachedPlaceholderKeys.set(keyPath, existing);
			return existing;
		}
	} catch {
		// Missing or unreadable — attempt creation below.
	}
	const generated = crypto.randomBytes(32).toString("base64url");
	try {
		fs.mkdirSync(path.dirname(keyPath), { recursive: true });
		fs.writeFileSync(keyPath, generated, { flag: "wx", mode: 0o600 });
		cachedPlaceholderKeys.set(keyPath, generated);
		return generated;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "EEXIST") {
			// Another process won the create race; accept its key if valid.
			try {
				const winner = fs.readFileSync(keyPath, "utf8").trim();
				if (PLACEHOLDER_KEY_RE.test(winner)) {
					cachedPlaceholderKeys.set(keyPath, winner);
					return winner;
				}
			} catch {
				// Fall through to the ephemeral key.
			}
		}
		logger.warn("Could not persist secret placeholder key, using a process-ephemeral key", {
			path: keyPath,
			error: String(err),
		});
		ephemeralSyncPlaceholderKey ??= crypto.randomBytes(32).toString("base64url");
		return ephemeralSyncPlaceholderKey;
	}
}

/** Read and validate the key file, optionally retrying briefly until a valid key lands. */
async function readPlaceholderKeyFile(keyPath: string, retry: boolean): Promise<string | undefined> {
	const attempts = retry ? 50 : 1;
	let invalidValue: string | undefined;
	for (let attempt = 0; attempt < attempts; attempt++) {
		if (attempt > 0) await Bun.sleep(10);
		try {
			const value = (await Bun.file(keyPath).text()).trim();
			if (PLACEHOLDER_KEY_RE.test(value)) return value;
			if (value.length > 0) invalidValue = value;
		} catch (err) {
			if (isEnoent(err)) return undefined;
			throw err;
		}
	}
	if (invalidValue !== undefined) {
		throw new Error(`secret placeholder key at ${keyPath} is invalid`);
	}
	return undefined;
}

type RawSecretEntry = Omit<SecretEntry, "friendlyName"> & { friendlyName?: unknown };

export * from "./detect";
export * from "./id";
export {
	deobfuscateToolArguments,
	obfuscateMessages,
	obfuscateProviderContext,
	obfuscateToolResult,
	obfuscateToolArguments,
	redactToolResult,
	type ToolDetailsRedaction,
} from "./message-transform";
export { type NamedSecretEntry, type SecretEntry, SecretObfuscator, type SecretPlaceholderInfo } from "./obfuscator";
export * from "./patterns";
export { secretEntriesNeedPlaceholderKey, secretEntryNeedsPlaceholderKey } from "./placeholder";
export * from "./store";

/**
 * Load secrets from project-local and global secrets.yml files.
 * Project-local entries override global entries with matching content.
 */
export async function loadSecrets(cwd: string, agentDir: string, strict = false): Promise<SecretEntry[]> {
	const projectPath = path.join(cwd, ".omp", "secrets.yml");
	const globalPath = path.join(agentDir, "secrets.yml");

	const globalEntries = await loadSecretsFile(globalPath, strict);
	const projectEntries = await loadSecretsFile(projectPath, strict);

	if (globalEntries.length === 0) return projectEntries;
	if (projectEntries.length === 0) return globalEntries;

	// Merge: project overrides global by content match
	const projectContents = new Set(projectEntries.map(e => e.content));
	const merged = [...globalEntries.filter(e => !projectContents.has(e.content)), ...projectEntries];
	return merged;
}

/** Minimum env var value length to consider as a secret. */
const MIN_ENV_VALUE_LENGTH = 8;

/** Collect environment variable values that look like secrets. */
export function collectEnvSecrets(): SecretEntry[] {
	const entries: SecretEntry[] = [];
	const seen = new Set<string>();
	for (const [name, value] of Object.entries(process.env)) {
		if (!value || value.length < MIN_ENV_VALUE_LENGTH) continue;
		if (!SECRET_ENV_PATTERNS.test(name)) continue;
		if (seen.has(value)) continue;
		seen.add(value);
		entries.push({ type: "plain", content: value, mode: "obfuscate" });
	}
	// Second pass: extract passwords embedded in connection-URL values
	// (e.g. scheme://user:password@host) regardless of the variable name.
	for (const [, value] of Object.entries(process.env)) {
		const match = CONNECTION_URL_PASSWORD_RE.exec(value ?? "");
		if (!match) continue;
		const password = match[1];
		if (password.length >= MIN_ENV_VALUE_LENGTH && !seen.has(password)) {
			seen.add(password);
			entries.push({ type: "plain", content: password, mode: "obfuscate" });
		}
		try {
			const decoded = decodeURIComponent(password);
			if (decoded !== password && decoded.length >= MIN_ENV_VALUE_LENGTH && !seen.has(decoded)) {
				seen.add(decoded);
				entries.push({ type: "plain", content: decoded, mode: "obfuscate" });
			}
		} catch {
			// Malformed percent-encoding — the raw password is already registered.
		}
	}
	return entries;
}

/**
 * Built-in entries covering the credential-shaped tokens declared in
 * `patterns.ts` (GitHub/GitLab/OpenAI-style API keys and other vendor-prefixed
 * credentials) that are NOT configured via secrets.yml or the environment. Without
 * these, such a token in a tool result falls through to pi-ai's irreversible
 * provider-boundary redaction (`[openai_token_redacted]`); the model then echoes
 * that placeholder into edit-tool `old_string`, which can never match the real
 * bytes on disk (issue #6968). Routing the same shapes through the obfuscator
 * mints reversible keyed placeholders that `deobfuscateToolArguments` restores
 * before tool execution, keeping exact-match edits working while the credential
 * bytes still never reach the provider. Unlike the pi-ai redaction there is no
 * entropy gate here — a false positive only over-obfuscates, which stays
 * transparent because the round trip is lossless.
 */
export function builtinCredentialSecretEntries(): SecretEntry[] {
	return CREDENTIAL_PATTERNS.map(pattern => ({
		type: "regex",
		content: pattern.source,
		flags: pattern.flags,
		mode: "obfuscate",
		friendlyName: pattern.name,
		literalPrefixes: pattern.literalPrefixes,
	}));
}

export interface BuildSecretObfuscatorOptions {
	cwd: string;
	agentDir: string;
	/** Explicit agent directory for the placeholder key; otherwise use the default state directory. */
	keyDir?: string;
	includeScanner: boolean;
	/** Only secrets the user has introduced in this session. */
	namedSecrets?: readonly NamedSecretEntry[];
	/** Validate current rules strictly and retain the live session's protection for an outgoing snapshot. */
	forShare?: { obfuscator?: SecretObfuscator };
}

/**
 * Build a session's obfuscator without loading any other named secrets. Explicit
 * entries that need stable tokens force key creation; built-in patterns resolve
 * the key lazily.
 */
export async function buildSecretObfuscator({
	cwd,
	agentDir,
	keyDir,
	includeScanner,
	forShare,
	namedSecrets = forShare?.obfuscator?.getNamedSecrets(),
}: BuildSecretObfuscatorOptions): Promise<SecretObfuscator | undefined> {
	const entries = includeScanner ? collectEnvSecrets() : [];
	if (includeScanner) entries.push(...(await logger.time("loadSecrets", loadSecrets, cwd, agentDir, !!forShare)));
	const builtinEntries = includeScanner ? builtinCredentialSecretEntries() : [];
	let combinedRules = false;
	if (forShare?.obfuscator) {
		// The same selector still protects the value. Keep the current replacement and label.
		const ruleId = ({ type, content, flags, mode }: SecretEntry) =>
			JSON.stringify([type, content, flags ?? "", mode ?? "obfuscate"]);
		const currentRules = new Set(entries.map(ruleId));
		for (const entry of builtinEntries) currentRules.add(ruleId(entry));
		for (const entry of forShare.obfuscator.getRedactionEntries()) {
			const id = ruleId(entry);
			if (currentRules.has(id)) continue;
			entries.push(entry);
			currentRules.add(id);
			combinedRules = true;
		}
	}
	if (forShare) {
		// Saved sessions may contain a key from the original XDG location. Read it without adopting or minting it.
		const stateKeyPath = getSecretPlaceholderKeyPath(false);
		if (stateKeyPath !== path.join(keyDir ?? agentDir, "secret-placeholder.key")) {
			const stateKey = await readExistingSecretPlaceholderKey(stateKeyPath);
			if (stateKey !== undefined) entries.push({ type: "plain", mode: "replace", content: stateKey });
		}
	}
	const placeholderKey =
		namedSecrets?.length || secretEntriesNeedPlaceholderKey(entries)
			? await getSecretPlaceholderKey(keyDir)
			: await getExistingSecretPlaceholderKey(keyDir);
	if (includeScanner) entries.push(...builtinEntries);
	else if (entries.length === 0 && !namedSecrets?.length && placeholderKey !== undefined) {
		entries.push({ type: "plain", mode: "replace", content: placeholderKey });
	}

	if (entries.length === 0 && !namedSecrets?.length) return undefined;
	const obfuscator = new SecretObfuscator(
		entries,
		placeholderKey ?? (() => getSecretPlaceholderKeySync(keyDir)),
		combinedRules,
	);
	for (const entry of namedSecrets ?? []) obfuscator.registerNamedSecret(entry.id, entry.value, entry);
	return obfuscator;
}

async function loadSecretsFile(filePath: string, strict: boolean): Promise<SecretEntry[]> {
	const reject = (reason: string, details?: Record<string, unknown>): false => {
		if (strict) throw new Error(`${reason}: ${filePath}`);
		logger.warn(reason, { path: filePath, ...details });
		return false;
	};

	let raw: unknown;
	try {
		raw = YAML.parse(await Bun.file(filePath).text());
	} catch (err) {
		if (!isEnoent(err)) reject("Could not read or parse secrets.yml", { error: String(err) });
		return [];
	}
	if (!Array.isArray(raw)) {
		reject("secrets.yml must be a YAML array");
		return [];
	}
	const entries: SecretEntry[] = [];
	for (let i = 0; i < raw.length; i++) {
		const entry: unknown = raw[i];
		if (!validateEntry(entry, i, reject)) continue;
		const friendlyName = loadFriendlyName(entry, filePath, i);
		entries.push({
			type: entry.type,
			content: entry.content,
			mode: entry.mode ?? "obfuscate",
			replacement: entry.replacement,
			flags: entry.flags,
			friendlyName,
		});
	}
	return entries;
}

// Validates the friendlyName but returns it UNSANITIZED: `SecretObfuscator`'s
// own `#createPlaceholder` sanitizes it again and, critically, needs the raw
// string for `#friendlyNameCollidesWithSecret`'s regex-collision check — a
// case-sensitive/punctuated regex pattern (e.g. `tok_[a-z0-9]+`) only matches
// the label as it was actually written, not an already-uppercased,
// separator-stripped rendering of it. Pre-sanitizing here would silently
// defeat that check for every `secrets.yml`-loaded entry.
function loadFriendlyName(entry: RawSecretEntry, filePath: string, index: number): string | undefined {
	if (entry.friendlyName === undefined) return undefined;
	if (typeof entry.friendlyName !== "string") {
		logger.warn(`secrets.yml[${index}]: friendlyName must be a string`, { path: filePath });
		return undefined;
	}
	if (sanitizeSecretFriendlyName(entry.friendlyName) === undefined) {
		logger.warn(`secrets.yml[${index}]: friendlyName must contain at least one letter or digit`, { path: filePath });
		return undefined;
	}
	return entry.friendlyName;
}

function validateEntry(
	entry: unknown,
	index: number,
	reject: (reason: string, details?: Record<string, unknown>) => false,
): entry is RawSecretEntry {
	const label = `secrets.yml[${index}]`;
	if (entry === null || typeof entry !== "object") return reject(`${label}: entry must be an object`);
	const e = entry as Record<string, unknown>;
	if (e.type !== "plain" && e.type !== "regex") return reject(`${label}: type must be "plain" or "regex"`);
	if (typeof e.content !== "string" || e.content.length === 0) {
		return reject(`${label}: content must be a non-empty string`);
	}
	if (e.mode !== undefined && e.mode !== "obfuscate" && e.mode !== "replace") {
		return reject(`${label}: mode must be "obfuscate" or "replace"`);
	}
	if (e.replacement !== undefined && typeof e.replacement !== "string") {
		return reject(`${label}: replacement must be a string`);
	}
	if (e.flags !== undefined && typeof e.flags !== "string") return reject(`${label}: flags must be a string`);
	if (e.type === "regex") {
		let regex: RegExp;
		try {
			regex = compileSecretRegex(e.content, e.flags);
		} catch (error) {
			return reject(`${label}: invalid regex pattern`, { pattern: e.content, error: String(error) });
		}
		if (e.mode === "replace" && e.replacement === undefined && regexHasUnresolvableShortMatchFallback(regex)) {
			return reject(
				`${label}: regex matches every 1-2 character candidate with no custom replacement, so a match can never be redacted distinctly from itself`,
				{ pattern: e.content },
			);
		}
	}
	return true;
}
