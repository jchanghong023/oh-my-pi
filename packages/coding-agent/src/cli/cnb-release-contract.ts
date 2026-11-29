export const CNB_WEB_ORIGIN = "https://cnb.cool";
export const CNB_DEFAULT_RELEASE = { repo: "jchanghong/bin", tag: "omp" } as const;

export function cnbReleasePath(repo: string): string {
	return `/${repo}/-/releases`;
}

export const CNB_RELEASE_ARCH = "x64";

/** The standalone binary this updater installs on each CNB-published platform. */
export const CNB_RELEASE_PLATFORMS = {
	win32: {
		binary: "omp-windows-x64.exe",
	},
	linux: {
		target: `linux-${CNB_RELEASE_ARCH}`,
		binary: "omp-linux-x64",
	},
} as const;

// Releases mark their published version in the title as " [omp:vX.Y.Z]";
// only the escaped prefix is needed to read that marker.
export const CNB_TITLE_VERSION_PATTERN_PREFIX = String.raw` \[omp:`;
