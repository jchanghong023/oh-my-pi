export const CNB_WEB_ORIGIN = "https://cnb.cool";
export const CNB_DEFAULT_RELEASE = { repo: "jchanghong/bin", tag: "omp" } as const;

export const CNB_RELEASE_ARCH = "x64";

export function sdkArchiveName<const Label extends string>(label: Label) {
	return `omp-sdk-${label}.zip` as const;
}

function releasePlatform<const Platform extends "win32" | "linux", const Binary extends string>(
	platform: Platform,
	binary: Binary,
	x64Variant: "baseline" | "modern",
	cargoTarget: string,
) {
	const target = `${platform}-${CNB_RELEASE_ARCH}` as const;
	const addonStem = `pi_natives.${target}`;
	const canonicalAddon = `${addonStem}.node`;
	const releaseAddon = `${addonStem}-${x64Variant}.node`;
	// A local Windows SDK can also use an addon from the general baseline build.
	const localAddons =
		x64Variant === "modern"
			? ([canonicalAddon, `${addonStem}-baseline.node`, releaseAddon] as const)
			: ([canonicalAddon, releaseAddon] as const);
	return {
		target,
		binary,
		sdk: sdkArchiveName(target),
		x64Variant,
		cargoTarget,
		rustCpu: x64Variant === "baseline" ? "x86-64-v2" : "x86-64-v3",
		canonicalAddon,
		releaseAddon,
		localAddons,
	} as const;
}

/** Per-platform settings for CNB releases and SDK packaging, not the general release matrix. */
export const CNB_RELEASE_PLATFORMS = {
	win32: releasePlatform("win32", "omp-windows-x64.exe", "modern", "x86_64-pc-windows-msvc"),
	linux: releasePlatform("linux", "omp-linux-x64", "baseline", "x86_64-unknown-linux-gnu"),
} as const;

const { win32, linux } = CNB_RELEASE_PLATFORMS;
export const CNB_ASSET_NAMES = [win32.binary, linux.binary, win32.sdk, linux.sdk] as const;
export type CnbAssetName = (typeof CNB_ASSET_NAMES)[number];
