export const DEFAULT_CONFIG_DIR_NAME: string;
export function normalizeProfileName(profile: string | undefined): string | undefined;
export function resolveAbsoluteDir(value: string | undefined): string | undefined;
export function resolveNativesDirOverride(): string | undefined;
export function resolveConfigRootOverride(): string | undefined;
export function resolvePersistentRoot(): string;
export function offlineFromEnv(): boolean;
export function resolveLinuxPrivateCacheRoot(): string | undefined;
export function resolveXdgRoot(value: string | undefined, profile?: string): string | undefined;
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