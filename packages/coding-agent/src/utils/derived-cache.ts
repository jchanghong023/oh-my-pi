import { withCacheFallbackSync } from "@oh-my-pi/pi-utils/cache-fallback";

/** Keep a disposable cache's database and statements together when switching storage roots. */
export class DerivedCache<T extends { close(): void }> {
	#active?: { file: string; cache: T };
	#closed = false;

	constructor(
		private readonly target: string,
		private readonly open: (file: string) => T,
	) {
		withCacheFallbackSync(target, file => this.#get(file));
	}

	#get(file: string): T {
		if (this.#closed) throw new Error("Cache closed");
		if (this.#active?.file !== file) {
			this.#release();
			this.#active = { file, cache: this.open(file) };
		}
		return this.#active.cache;
	}

	/** Call only at an operation boundary. If a commit may have succeeded, switch for future calls without replay. */
	run<R>(operation: (cache: T) => R, retry: boolean | (() => boolean) = true): R {
		let failed: { error: unknown } | undefined;
		const result = withCacheFallbackSync(this.target, file => {
			const cache = this.#get(file);
			if (failed && !(typeof retry === "function" ? retry() : retry)) return failed;
			try {
				return { value: operation(cache) };
			} catch (error) {
				failed = { error };
				throw error;
			}
		});
		if ("error" in result) throw result.error;
		return result.value;
	}

	#release(): void {
		const active = this.#active;
		this.#active = undefined;
		active?.cache.close();
	}

	close(): void {
		this.#closed = true;
		this.#release();
	}
}
