import { intranetFallbackPath, isInitialIntranetFallbackPath, isIntranetStorageError } from "./dirs";
import { notifyStorageWarning, warn } from "./logger";
import { LRUCache } from "./lru";

// Remember individual failed targets, not the entire mount. A new process tries SHM again.
const redirected = new LRUCache<string, string>({ max: 1024 });
// Evicting a live database redirect would silently reopen the stale store.
const databases = new Map<string, string>();
function redirects(target: string) {
	return /\.(?:db|sqlite3?)$/i.test(target) ? databases : redirected;
}

// The native loader keeps one directory until explicitly redirected, even after LRU eviction.
let activeGrammarCache: { target: string; fallback: string } | undefined;

export function pinGrammarCache(target: string, fallback: string): void {
	activeGrammarCache = { target, fallback };
}

export function selectedCachePath(target: string): string {
	const previous = activeGrammarCache?.target === target ? activeGrammarCache.fallback : redirects(target).get(target);
	return previous && previous === intranetFallbackPath(target) ? previous : target;
}

/** Find a complete cache without starting writes into an empty shared directory. */
export async function findReadyCachePath(
	target: string,
	isReady: (target: string) => Promise<boolean>,
): Promise<string | undefined> {
	const fallback = intranetFallbackPath(target);
	if (!fallback) return (await isReady(target)) ? target : undefined;
	async function probe(candidate: string): Promise<boolean> {
		try {
			return await isReady(candidate);
		} catch (error) {
			if (isIntranetStorageError(error)) return false;
			throw error;
		}
	}
	if (await probe(target)) return target;
	return (await probe(fallback)) ? fallback : undefined;
}

function alternate(target: string, error: unknown): string {
	if (!isIntranetStorageError(error)) throw error;
	const fallback = intranetFallbackPath(target);
	if (fallback) return fallback;
	if (isInitialIntranetFallbackPath(target)) return unavailable(error);
	throw error;
}

let warned = false;
function unavailable(error: unknown): never {
	if (!isIntranetStorageError(error)) throw error;
	const message = "OMP 共享内存与个人缓存均不可用，部分运行数据未保存";
	if (!warned) {
		warned = true;
		if (!notifyStorageWarning(message)) warn(message);
	}
	throw Object.assign(new Error(message), { code: (error as NodeJS.ErrnoException).code });
}

/** Only for replaceable cache data. Release live handles before opening the alternate store. */
export function withCacheFallbackSync<T>(target: string, operation: (file: string) => T, release?: () => void): T {
	const selected = selectedCachePath(target);
	try {
		return operation(selected);
	} catch (error) {
		if (selected !== target) return unavailable(error);
		return fallbackCacheSync(target, error, operation, release);
	}
}

/** Continue a failed operation once its caller has left a transaction or released a file lock. */
export function fallbackCacheSync<T>(
	target: string,
	error: unknown,
	operation: (file: string) => T,
	release?: () => void,
): T {
	const fallback = alternate(target, error);
	release?.();
	try {
		const value = operation(fallback);
		redirects(target).set(target, fallback);
		return value;
	} catch (second) {
		return unavailable(second);
	}
}

/** The callback must be safe to repeat once, with all temporary paths relative to its argument. */
export async function withCacheFallback<T>(target: string, operation: (file: string) => Promise<T>): Promise<T> {
	const selected = selectedCachePath(target);
	try {
		return await operation(selected);
	} catch (error) {
		if (selected !== target) return unavailable(error);
		const fallback = alternate(target, error);
		try {
			const value = await operation(fallback);
			redirects(target).set(target, fallback);
			return value;
		} catch (second) {
			return unavailable(second);
		}
	}
}
