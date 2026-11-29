export const CNB_WEB_ORIGIN = "https://cnb.cool";
export const CNB_DEFAULT_RELEASE = { repo: "jchanghong/bin", tag: "omp" } as const;

export function cnbReleasePath(repo: string): string {
	return `/${repo}/-/releases`;
}

export const CNB_RELEASE_ARCH = "x64";

/** The binary and SDK assets this fork publishes and installs per platform. */
export const CNB_RELEASE_PLATFORMS = {
	win32: {
		target: `win32-${CNB_RELEASE_ARCH}`,
		binary: "omp-windows-x64.exe",
		sdk: "omp-sdk-win32-x64.zip",
	},
	linux: {
		target: `linux-${CNB_RELEASE_ARCH}`,
		binary: "omp-linux-x64",
		sdk: "omp-sdk-linux-x64.zip",
	},
} as const;

const { win32, linux } = CNB_RELEASE_PLATFORMS;
export const CNB_BINARY_NAMES = [win32.binary, linux.binary] as const;
export const CNB_ASSET_NAMES = [...CNB_BINARY_NAMES, win32.sdk, linux.sdk] as const;
export type CnbAssetName = (typeof CNB_ASSET_NAMES)[number];

// Releases mark their published version in the title as " [omp:vX.Y.Z]";
// the consumers share the marker, not their version validation policies.
export const CNB_TITLE_VERSION_PREFIX = " [omp:";
export const CNB_TITLE_VERSION_PATTERN_PREFIX = String.raw` \[omp:`;
