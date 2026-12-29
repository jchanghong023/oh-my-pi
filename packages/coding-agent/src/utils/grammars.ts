import * as fs from "node:fs/promises";
import * as path from "node:path";
import { __ompSetGrammarDir, type WasmGrammarInfo, type WasmGrammarQuery, wasmGrammarFor } from "@oh-my-pi/pi-natives";
import { resolveCacheRoot, resolveRuntimeCachePath } from "@oh-my-pi/pi-natives/offline-root";
import { getNativeGrammarsDir, logger, withFileLock } from "@oh-my-pi/pi-utils";
import { pinGrammarCache, selectedCachePath, withCacheFallback } from "@oh-my-pi/pi-utils/cache-fallback";
import {
	getActiveProfile,
	getConfigRootDir,
	getXdgGrammarSource,
	intranetFallbackPath,
	isCompanyOffline,
	isInitialIntranetFallbackPath,
	isIntranetStorageError,
} from "@oh-my-pi/pi-utils/dirs";
import { withDownload } from "../downloads/activity";
import { downloadFile } from "../downloads/file";

/**
 * On-demand tree-sitter grammars. Less common languages ship as WebAssembly
 * grammars attached to a GitHub release instead of being linked into the
 * native addon; the addon loads `<natives dir>/grammars/<file>` lazily on next
 * use (the natives loader configures that directory), so installing is just
 * placing the verified `.wasm` there.
 *
 * Asset URL: `${PI_GRAMMARS_URL ?? GitHub releases}/<release>/<file>.zst`, a
 * zstd frame whose decompressed bytes must match the pinned size and SHA-256
 * reported by `wasmGrammarFor`.
 */

const DEFAULT_GRAMMARS_URL = "https://github.com/stencil-hq/wasm-grammars/releases/download";
/** Whole-transfer bound for one compressed grammar. */
const DOWNLOAD_TIMEOUT_MS = 60_000;
/** Lock wait long enough to cover a peer process's whole download. */
const LOCK_OPTIONS = { retries: DOWNLOAD_TIMEOUT_MS / 100 + 50, retryDelayMs: 100 };
/** After a failed install, skip that grammar for this long so offline sessions do not refetch on every call. */
const RETRY_AFTER_FAILURE_MS = 5 * 60_000;

/** In-flight installs keyed by destination path. */
const inflight = new Map<string, Promise<boolean>>();
/** Last failed install time keyed by destination path. */
const failedAt = new Map<string, number>();

function verifyGrammar(info: WasmGrammarInfo, wasm: Uint8Array): void {
	if (wasm.byteLength !== info.size) {
		throw new Error(`${info.file}: expected ${info.size} bytes, received ${wasm.byteLength}`);
	}
	const digest = new Bun.CryptoHasher("sha256").update(wasm).digest("hex");
	if (digest !== info.sha256.toLowerCase()) throw new Error(`${info.file}: SHA-256 mismatch (${digest})`);
}

async function fetchGrammar(
	info: WasmGrammarInfo,
	dest: string,
	onProgress: (loaded: number, total: number | undefined) => void,
): Promise<void> {
	const base = process.env.PI_GRAMMARS_URL?.trim().replace(/\/+$/, "") || DEFAULT_GRAMMARS_URL;
	const url = `${base}/${info.release}/${info.file}.zst`;
	const compressed = `${dest}.zst.part`;
	const part = `${dest}.part`;
	logger.debug("grammar: downloading", { language: info.language, url });
	try {
		await downloadFile(url, compressed, { timeoutMs: DOWNLOAD_TIMEOUT_MS, onProgress });
		const wasm = Bun.zstdDecompressSync(await Bun.file(compressed).bytes());
		verifyGrammar(info, wasm);
		await Bun.write(part, wasm);
		// Rename, never rewrite in place: the addon reads `<dir>/<file>` lazily and must never see a partial file.
		await fs.rename(part, dest);
	} finally {
		await fs.rm(compressed, { force: true });
		await fs.rm(part, { force: true });
	}
}

/**
 * Reuse a grammar from the other cache when the native directory does not
 * hold it. Only a file matching the grammar's pinned size and digest is reused.
 */
async function reuseInstalledGrammar(info: WasmGrammarInfo, from: string, dest: string): Promise<boolean> {
	let wasm: Uint8Array;
	try {
		const file = await fs.open(
			path.join(from, info.file),
			fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
		);
		try {
			const stat = await file.stat();
			if (!stat.isFile() || stat.size !== info.size) return false;
			wasm = await file.readFile();
		} finally {
			await file.close();
		}
		verifyGrammar(info, wasm);
	} catch {
		return false;
	}
	const temp = `${dest}.${crypto.randomUUID()}.part`;
	try {
		await Bun.write(temp, wasm);
		await fs.rename(temp, dest);
		return true;
	} catch (error) {
		await fs.rm(temp, { force: true }).catch(() => {});
		throw error;
	}
}

function readableStartupGrammarDir(persistent: string): string | undefined {
	const relative = path.join("natives", "grammars");
	if (persistent !== path.join(getConfigRootDir(), relative) || !isInitialIntranetFallbackPath(persistent)) {
		return undefined;
	}
	const root = resolveCacheRoot(getActiveProfile());
	return root ? resolveRuntimeCachePath(root, relative, "", "read-only") || undefined : undefined;
}

async function installLocked(info: WasmGrammarInfo, dir: string, dest: string): Promise<boolean> {
	let attempted = dest;
	try {
		return await withCacheFallback(dir, async target => {
			const file = path.join(target, info.file);
			attempted = file;
			await fs.mkdir(target, { recursive: true });
			await withFileLock(
				`${file}.install`,
				async () => {
					// Another process may have finished the install while we waited.
					if (await Bun.file(file).exists()) return;
					const source = target === dir ? (intranetFallbackPath(dir) ?? readableStartupGrammarDir(target)) : dir;
					if (source && (await reuseInstalledGrammar(info, source, file))) return;
					const xdg = getXdgGrammarSource(dir);
					if (xdg && xdg !== target && xdg !== source && (await reuseInstalledGrammar(info, xdg, file))) return;
					await withDownload(
						`${info.language} grammar`,
						tracker => fetchGrammar(info, file, (loaded, total) => tracker.update({ loaded, total })),
						{ detail: info.file },
					);
					logger.debug("grammar: installed", { language: info.language, file: info.file });
				},
				LOCK_OPTIONS,
			);
			// Grammar lookup uses one native directory, shared by all languages.
			if (target !== dir) {
				__ompSetGrammarDir(target);
				pinGrammarCache(dir, target);
			}
			return true;
		});
	} catch (error) {
		const failed = Date.now();
		failedAt.set(dest, failed);
		if (attempted !== dest) failedAt.set(attempted, failed);
		const storageFailure = isCompanyOffline() && isIntranetStorageError(error);
		// Both locations failed: the shared fallback helper already warned without paths.
		if (storageFailure && (intranetFallbackPath(dir) || isInitialIntranetFallbackPath(dir))) return false;
		logger.warn("grammar: install failed; files in this language are skipped", {
			language: info.language,
			file: info.file,
			error: storageFailure ? "Grammar cache unavailable" : String(error),
		});
		return false;
	}
}

/**
 * Download, verify, and install `info`'s wasm grammar into `dir` (default:
 * the directory the addon reads). Returns whether `<dir>/<file>` exists
 * afterwards. Concurrent calls for the same file share one install, and an OS
 * file lock serializes installs across processes. Never throws: network and
 * integrity failures are logged, return `false`, and back off for a few
 * minutes. {@link ensureGrammar} is the usual entry point; this takes the
 * resolved info directly (test seam).
 */
export function installGrammar(info: WasmGrammarInfo, dir: string = getNativeGrammarsDir()): Promise<boolean> {
	// A different language may redirect the directory while this one is still installing.
	const key = path.join(dir, info.file);
	const pending = inflight.get(key);
	if (pending) return pending;
	const selected = selectedCachePath(dir);
	const dest = selected === dir ? key : path.join(selected, info.file);
	const failed = failedAt.get(dest);
	if (failed !== undefined && Date.now() - failed < RETRY_AFTER_FAILURE_MS) return Promise.resolve(false);
	const install = installLocked(info, dir, dest).finally(() => inflight.delete(key));
	inflight.set(key, install);
	return install;
}

/**
 * Make sure the wasm grammar for `query` (a `lang` alias or a file `path`) is
 * installed, downloading it on first use. Returns `true` without network
 * access for built-in, unknown, or already installed languages; otherwise
 * whether the install succeeded. Offline or integrity failures log and return
 * `false`; native AST APIs then treat the language as unsupported.
 */
export async function ensureGrammar(query: WasmGrammarQuery): Promise<boolean> {
	const info = wasmGrammarFor(query);
	if (!info || info.installed) return true;
	return installGrammar(info);
}

/**
 * Install the wasm grammars of `languages` (typically a native result's
 * `missingGrammars`). Returns `true` when at least one of them is now
 * installed, i.e. a caller that saw them missing should re-run.
 */
export async function ensureGrammars(languages: readonly string[]): Promise<boolean> {
	const dir = getNativeGrammarsDir();
	const startedIn = selectedCachePath(dir);
	const ensure = (lang: string) => {
		const info = wasmGrammarFor({ lang });
		return !!info && (info.installed || installGrammar(info, dir));
	};
	const installed = await Promise.all(languages.map(ensure));
	if (selectedCachePath(dir) === startedIn) return installed.includes(true);

	// A sibling install can redirect native lookup after another language succeeds
	// in the old directory. Reuse those verified grammars in the final directory.
	const ready = await Promise.all(languages.map((lang, index) => installed[index] && ensure(lang)));
	return ready.includes(true);
}

/**
 * Run an idempotent native AST call (a search or a dry-run preview) against
 * the grammar cache and, when it reports `missingGrammars`, install them and
 * run it once more. Never use it for calls that write: the re-run would apply
 * rewrites twice.
 */
export async function rerunWithGrammars<T extends { missingGrammars?: string[] }>(run: () => Promise<T>): Promise<T> {
	const result = await run();
	if (!result.missingGrammars?.length || !(await ensureGrammars(result.missingGrammars))) return result;
	return run();
}

/** Tool-output note for languages whose files were skipped because their grammar could not be installed. */
export function missingGrammarsNote(languages: readonly string[]): string {
	return `Skipped ${languages.join(", ")} files: grammar could not be downloaded (offline?); results exclude them.`;
}
