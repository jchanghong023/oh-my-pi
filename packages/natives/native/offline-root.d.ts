export const LINUX_SHARED_MEMORY_ROOT: "/dev/shm";
export function offlineFromEnv(): boolean;
export function resolveConfigRootOverride(): string | undefined;
export function resolveLinuxPrivateCacheRoot(): string | undefined;
export function resolveCacheRoot(profile: string | undefined, offline?: boolean): string | undefined;
export interface NativeDirs {
	/** Grammar cache root; follows the intranet `/dev/shm` cache when active. */
	nativesDir: string;
	/**
	 * Addon cache root; never on `/dev/shm`, which may be mounted `noexec`.
	 * An XDG or `PI_NATIVES_DIR` root there serves grammars only.
	 */
	addonCacheDir: string;
}
export function resolveNativeDirs(): NativeDirs;
export function resolveNativeAddonCacheDir(): string;