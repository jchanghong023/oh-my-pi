/**
 * CNB release client for standalone OMP binaries.
 *
 * Standalone installs on this fork's supported hosts read the rolling release
 * from CNB instead of the upstream build service. The default source is
 * `jchanghong/bin@omp`; `PI_UPDATE_REPOSITORY=owner/repository[@tag]` selects a
 * compatible public mirror. Metadata and artifacts are authenticated by strict
 * TLS, and the release is checked before anything is installed: exact tag and
 * stable version, a single asset for this host with an exact size and SHA-256,
 * and an HTTPS download redirect without credentials.
 */
import { compareVersions, isRecord } from "@oh-my-pi/pi-utils";
import { isTimeoutError, withTimeoutSignal } from "../utils/fetch-timeout";
import { type BuildAnswer, type BuildHost, type Fetch, currentBuildHost, withStrictReleaseTls } from "./build-service";
import {
	CNB_DEFAULT_RELEASE,
	CNB_RELEASE_ARCH,
	CNB_RELEASE_PLATFORMS,
	CNB_TITLE_VERSION_PATTERN_PREFIX,
	CNB_WEB_ORIGIN,
	cnbReleasePath,
} from "./cnb-release-contract";

const CNB_MEDIA_TYPE = "application/vnd.cnb.api+json";
const METADATA_TIMEOUT_MS = 30_000;
const CNB_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const annotatedVersionPattern = new RegExp(String.raw`${CNB_TITLE_VERSION_PATTERN_PREFIX}(v[^\]]+)\]$`);
const FORK_RUN = /\+fork\.(\d+)$/;

/** A release's single asset for the requested host. */
export interface CnbReleaseAsset {
	version: string;
	size: number;
	sha256: string;
}

/** A public release source: repository and tag on CNB. */
export interface CnbReleaseSource {
	repo: string;
	tag: string;
}

/** Checked CNB release metadata; its download URL is resolved only when installing. */
export interface CnbReleaseInfo extends CnbReleaseAsset {
	repo: string;
	tag: string;
	binaryName: string;
	/** Public release page URL, safe to print (the signed asset URL is not). */
	releaseUrl: string;
}

/** A CNB asset ready for the shared binary installer. */
export interface CnbBuild extends BuildAnswer {
	/** Signed HTTPS asset URL; never print it or put it in an error. */
	downloadUrl: string;
}

function semver(value: string): string | undefined {
	const version = value.startsWith("v") ? value.slice(1) : value;
	return version.length <= 128 && CNB_VERSION.test(version) ? version : undefined;
}

/**
 * Compare SemVer precedence, then the fork build counter (absent means zero).
 * CNB publishes fork builds as `x.y.z+fork.N`, which plain SemVer ignores.
 */
export function compareCnbVersions(left: string, right: string): number {
	const precedence = compareVersions(left, right);
	if (precedence !== 0) return precedence;
	const leftRun = BigInt(FORK_RUN.exec(left)?.[1] ?? "0");
	const rightRun = BigInt(FORK_RUN.exec(right)?.[1] ?? "0");
	return leftRun < rightRun ? -1 : leftRun > rightRun ? 1 : 0;
}

/** Validate the release and require its single asset for this platform. */
export function parseCnbRelease(body: unknown, tag: string, binaryName: string): CnbReleaseAsset {
	if (!isRecord(body) || body.tag_name !== tag || body.draft === true || body.prerelease === true) {
		throw new Error("CNB returned a mismatched, draft, or prerelease release.");
	}
	const name = typeof body.name === "string" ? body.name : "";
	const annotated = annotatedVersionPattern.exec(name)?.[1];
	const titleVersion = semver(annotated ?? name);
	const tagVersion = semver(tag);
	const version = titleVersion ?? tagVersion;
	if (
		!version ||
		(annotated !== undefined && !titleVersion) ||
		(tagVersion && titleVersion && tagVersion !== titleVersion)
	) {
		throw new Error(
			"CNB release has no matching OMP version. Ask the release maintainer to publish version metadata.",
		);
	}
	if ((version.split("+", 1)[0] ?? "").includes("-")) {
		throw new Error(`CNB release ${version} is not a stable build.`);
	}
	let asset: Record<string, unknown> | undefined;
	for (const entry of Array.isArray(body.assets) ? body.assets : []) {
		if (!isRecord(entry) || entry.name !== binaryName) continue;
		if (asset) throw new Error(`CNB release contains more than one ${binaryName} asset.`);
		asset = entry;
	}
	if (!asset) throw new Error(`CNB release does not contain ${binaryName}.`);
	const { size, hash_algo: algorithm, hash_value: hash } = asset;
	if (
		typeof size !== "number" ||
		!Number.isSafeInteger(size) ||
		size <= 0 ||
		typeof algorithm !== "string" ||
		!/^(?:sha256|sha-256)$/i.test(algorithm) ||
		typeof hash !== "string" ||
		!/^[a-f0-9]{64}$/i.test(hash)
	) {
		throw new Error(`CNB release asset ${binaryName} lacks a valid SHA-256 digest or size.`);
	}
	return { version, size, sha256: hash.toLowerCase() };
}

/** Parse `PI_UPDATE_REPOSITORY` (`owner/repository[@tag]`) or use the default release. */
export function cnbReleaseSource(raw: string | undefined = process.env.PI_UPDATE_REPOSITORY): CnbReleaseSource {
	const value = (raw ?? "").trim() || CNB_DEFAULT_RELEASE.repo;
	const [repo = CNB_DEFAULT_RELEASE.repo, tag = CNB_DEFAULT_RELEASE.tag, extra] = value.split("@");
	if (
		extra !== undefined ||
		!/^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+$/.test(repo) ||
		repo.endsWith(".git") ||
		repo.split("/").some(part => part === "." || part === "..") ||
		!/^[A-Za-z0-9][A-Za-z0-9._+/-]*$/.test(tag) ||
		tag.includes("..") ||
		tag.includes("//") ||
		tag.endsWith("/")
	) {
		throw new Error("Invalid CNB update source; expected owner/repository[@tag].");
	}
	return { repo, tag };
}

/** The CNB asset name for this host, or undefined when CNB publishes no build for it. */
export async function cnbBinaryNameForHost(host?: BuildHost): Promise<string | undefined> {
	if (process.arch !== CNB_RELEASE_ARCH) return undefined;
	if (process.platform === "win32") return CNB_RELEASE_PLATFORMS.win32.binary;
	if (process.platform === "linux") {
		const current = host ?? (await currentBuildHost());
		if (current.asset === CNB_RELEASE_PLATFORMS.linux.target) return CNB_RELEASE_PLATFORMS.linux.binary;
	}
	return undefined;
}

function fetchCnbEndpoint(url: string, fetchImpl: Fetch = fetch): Promise<Response> {
	return fetchImpl(
		url,
		withStrictReleaseTls({
			headers: { Accept: CNB_MEDIA_TYPE },
			redirect: "manual",
			signal: withTimeoutSignal(METADATA_TIMEOUT_MS),
		}),
	);
}

/** Read and check the rolling release metadata; no download URL is requested. */
export async function fetchCnbReleaseInfo(binaryName: string, fetchImpl?: Fetch): Promise<CnbReleaseInfo> {
	const { repo, tag } = cnbReleaseSource();
	const releaseUrl = `${CNB_WEB_ORIGIN}${cnbReleasePath(repo)}`;
	const response = await fetchCnbEndpoint(`${releaseUrl}/tags/${encodeURIComponent(tag)}`, fetchImpl);
	if (!response.ok) throw new Error(`CNB release metadata request failed (HTTP ${response.status}).`);
	const asset = parseCnbRelease(await response.json(), tag, binaryName);
	return { ...asset, repo, tag, binaryName, releaseUrl };
}

/** Resolve the verified asset's short-lived HTTPS download URL. */
export async function resolveCnbBuild(info: CnbReleaseInfo, fetchImpl?: Fetch): Promise<CnbBuild> {
	const response = await fetchCnbEndpoint(
		`${info.releaseUrl}/download/${encodeURIComponent(info.tag)}/${info.binaryName}`,
		fetchImpl,
	);
	if (response.status !== 302) {
		throw new Error(`CNB asset request did not return a download redirect (HTTP ${response.status}).`);
	}
	const location = response.headers.get("location");
	if (!location || !URL.canParse(location)) throw new Error("CNB did not return a valid download URL.");
	const url = new URL(location);
	if (url.protocol !== "https:" || url.username || url.password) {
		throw new Error("CNB returned an unsafe download URL.");
	}
	return {
		version: info.version,
		file: { name: info.binaryName, size: info.size, sha256: info.sha256 },
		download: info.releaseUrl,
		downloadUrl: url.href,
	};
}

/**
 * Fetch the signed asset URL for a checked build while keeping it out of
 * download errors and diagnostics; the shared downloader sees the public
 * release URL, never the short-lived signature.
 */
export function cnbDownloadFetch(build: CnbBuild, baseFetch: Fetch = fetch): Fetch {
	return async (_input, init) => {
		try {
			return await baseFetch(build.downloadUrl, { ...init, redirect: "error" });
		} catch (error) {
			if (isTimeoutError(error)) throw new DOMException("CNB binary download timed out.", "TimeoutError");
			throw new Error("Could not download the CNB binary.");
		}
	};
}
