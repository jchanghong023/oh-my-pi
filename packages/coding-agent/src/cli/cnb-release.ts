/**
 * CNB release client for standalone OMP binaries.
 *
 * Standalone installs on this fork's supported hosts read the rolling release
 * from CNB instead of the upstream build service. The default source is
 * `jchanghong/bin@omp`; `PI_UPDATE_REPOSITORY=owner/repository[@tag]` selects a
 * compatible public mirror. The installer uses HTTPS without certificate
 * verification. The platform asset supplies its modification time, exact
 * size, and SHA-256.
 */
import {
	getInstalledWindowsProxyForUrl,
	hasExplicitRequestRoute,
	hasProxyEnvValue,
	matchesForkSystemProxyBypass,
	shouldBypassProxy,
} from "@oh-my-pi/pi-ai/utils/proxy";
import { isRecord } from "@oh-my-pi/pi-utils";
import { windowsSystemProgram } from "@oh-my-pi/pi-utils/windows-system-program";
import { isTimeoutError, withTimeoutSignal } from "../utils/fetch-timeout";
import { type BuildAnswer, type Fetch, currentBuildHost, withReleaseTls } from "./build-service";
import { CNB_DEFAULT_RELEASE, CNB_RELEASE_ARCH, CNB_RELEASE_PLATFORMS, CNB_WEB_ORIGIN } from "./cnb-release-contract";

const CNB_MEDIA_TYPE = "application/vnd.cnb.api+json";
const METADATA_TIMEOUT_MS = 30_000;
const INTRANET_BINARY_URL = "http://10.242.201.214:47863/omp.exe";
const INTRANET_DOWNLOAD_IDLE_TIMEOUT_MS = 15_000;
const CNB_ASSET_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const BEIJING_TIME = new Intl.DateTimeFormat("sv-SE", {
	timeZone: "Asia/Shanghai",
	year: "numeric",
	month: "2-digit",
	day: "2-digit",
	hour: "2-digit",
	minute: "2-digit",
	second: "2-digit",
});

export function formatCnbPublishedTime(date: Date): string {
	return `${BEIJING_TIME.format(date)} (Beijing time, UTC+08:00)`;
}

/** Ask Windows for automatic proxy settings that Bun's static registry reader cannot resolve. */
async function windowsCnbProxy(url: URL, signal?: AbortSignal): Promise<string | undefined> {
	const env = Bun.env;
	if (
		process.platform !== "win32" ||
		hasProxyEnvValue(env.PI_PROXY?.trim()) ||
		hasProxyEnvValue(env.HTTPS_PROXY) ||
		hasProxyEnvValue(env.https_proxy) ||
		hasProxyEnvValue(env.ALL_PROXY) ||
		hasProxyEnvValue(env.all_proxy) ||
		shouldBypassProxy(url) ||
		matchesForkSystemProxyBypass(url.hostname) ||
		getInstalledWindowsProxyForUrl(url)
	)
		return undefined;

	try {
		const proc = Bun.spawn(
			[
				windowsSystemProgram("WindowsPowerShell", "v1.0", "powershell.exe"),
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				"$url = [Uri][Console]::In.ReadToEnd(); $proxy = [Net.WebRequest]::GetSystemWebProxy(); if ($proxy -and -not $proxy.IsBypassed($url)) { $proxy.GetProxy($url).AbsoluteUri }",
			],
			{ stdin: Buffer.from(url.href), stdout: "pipe", stderr: "ignore", signal: withTimeoutSignal(3000, signal) },
		);
		const [output, exit] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
		const route = exit === 0 ? URL.parse(output.trim()) : null;
		if (route && route.href !== url.href && (route.protocol === "http:" || route.protocol === "https:"))
			return route.href;
	} catch {
		// Leave routing to the regular fetch when the Windows lookup is unavailable.
	}
	return undefined;
}

async function fetchCnb(input: string | URL | Request, init?: RequestInit): Promise<Response> {
	if (hasExplicitRequestRoute(init)) return fetch(input, init);
	const url = input instanceof URL ? input : URL.parse(input instanceof Request ? input.url : input);
	const signal = init?.signal ?? undefined;
	const proxy = url ? await windowsCnbProxy(url, signal) : undefined;
	signal?.throwIfAborted();
	const options = proxy ? { ...init, proxy } : init;
	return fetch(input, options);
}

/** A release's single asset for the requested host. */
interface CnbReleaseAsset {
	updatedAt: Date;
	size: number;
	sha256: string;
}

/** Checked CNB release metadata; its download URL is resolved only when installing. */
export interface CnbReleaseInfo extends CnbReleaseAsset {
	tag: string;
	binaryName: string;
	/** Public release page URL, safe to print (the signed asset URL is not). */
	releaseUrl: string;
}

/** Validate the release and require its single asset for this platform. */
function parseCnbRelease(body: unknown, tag: string, binaryName: string): CnbReleaseAsset {
	if (!isRecord(body) || body.tag_name !== tag || body.draft === true || body.prerelease === true) {
		throw new Error("CNB returned a mismatched, draft, or prerelease release.");
	}
	let asset: Record<string, unknown> | undefined;
	for (const entry of Array.isArray(body.assets) ? body.assets : []) {
		if (!isRecord(entry) || entry.name !== binaryName) continue;
		if (asset) throw new Error(`CNB release contains more than one ${binaryName} asset.`);
		asset = entry;
	}
	if (!asset) throw new Error(`CNB release does not contain ${binaryName}.`);
	const { size, hash_algo: algorithm, hash_value: hash, updated_at: timestamp } = asset;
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
	const updatedAt = new Date(typeof timestamp === "string" && CNB_ASSET_TIMESTAMP.test(timestamp) ? timestamp : NaN);
	if (!Number.isFinite(updatedAt.getTime()) || updatedAt.toISOString().replace(".000Z", "Z") !== timestamp) {
		throw new Error(`CNB release asset ${binaryName} lacks a valid update time.`);
	}
	return { updatedAt, size, sha256: hash.toLowerCase() };
}

/** Parse `PI_UPDATE_REPOSITORY` (`owner/repository[@tag]`) or use the default release. */
function cnbReleaseSource(): { repo: string; tag: string } {
	const value = process.env.PI_UPDATE_REPOSITORY?.trim() || CNB_DEFAULT_RELEASE.repo;
	const [repo = CNB_DEFAULT_RELEASE.repo, tag = CNB_DEFAULT_RELEASE.tag, extra] = value.split("@");
	if (
		extra !== undefined ||
		!/^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+$/.test(repo) ||
		repo.endsWith(".git") ||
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
export async function cnbBinaryNameForHost(): Promise<string | undefined> {
	if (process.arch !== CNB_RELEASE_ARCH) return undefined;
	if (process.platform === "win32") return CNB_RELEASE_PLATFORMS.win32.binary;
	if (process.platform === "linux") {
		const current = await currentBuildHost();
		if (current.asset === CNB_RELEASE_PLATFORMS.linux.target) return CNB_RELEASE_PLATFORMS.linux.binary;
	}
	return undefined;
}

function fetchCnbEndpoint(url: string, signal?: AbortSignal): Promise<Response> {
	return fetchCnb(
		url,
		withReleaseTls(
			{
				headers: { Accept: CNB_MEDIA_TYPE },
				redirect: "manual",
				signal: withTimeoutSignal(METADATA_TIMEOUT_MS, signal),
			},
			false,
		),
	);
}

/** Read and check the rolling release metadata; no download URL is requested. */
export async function fetchCnbReleaseInfo(binaryName: string): Promise<CnbReleaseInfo> {
	const { repo, tag } = cnbReleaseSource();
	const releaseUrl = `${CNB_WEB_ORIGIN}/${repo}/-/releases`;
	const response = await fetchCnbEndpoint(`${releaseUrl}/tags/${encodeURIComponent(tag)}`);
	if (!response.ok) throw new Error(`CNB release metadata request failed (HTTP ${response.status}).`);
	const asset = parseCnbRelease(await response.json(), tag, binaryName);
	return { ...asset, tag, binaryName, releaseUrl };
}

/** Resolve the verified asset's short-lived HTTPS download URL. */
async function resolveCnbDownloadUrl(info: CnbReleaseInfo, signal?: AbortSignal): Promise<string> {
	const response = await fetchCnbEndpoint(
		`${info.releaseUrl}/download/${encodeURIComponent(info.tag)}/${info.binaryName}`,
		signal,
	);
	if (response.status !== 302) {
		throw new Error(`CNB asset request did not return a download redirect (HTTP ${response.status}).`);
	}
	const location = response.headers.get("location");
	const url = location ? URL.parse(location) : null;
	if (!url) throw new Error("CNB did not return a valid download URL.");
	if (url.protocol !== "https:" || url.username || url.password) {
		throw new Error("CNB returned an unsafe download URL.");
	}
	return url.href;
}

/**
 * Resolve and fetch the signed asset under the same update cancellation scope.
 * The shared downloader sees the public release URL, never the signature.
 */
function cnbDownloadFetch(info: CnbReleaseInfo): Fetch {
	return async (_input, init) => {
		const downloadUrl = await resolveCnbDownloadUrl(info, init?.signal ?? undefined);
		try {
			return await fetchCnb(downloadUrl, { ...init, redirect: "error" });
		} catch (error) {
			if (isTimeoutError(error)) throw new DOMException("CNB binary download timed out.", "TimeoutError");
			throw new Error("Could not download the CNB binary.");
		}
	};
}

const intranetDownloadFetch: Fetch = async (input, init) => {
	const options: BunFetchRequestInit = {
		...init,
		proxy: false,
		redirect: "manual",
		headers: { "Accept-Encoding": "identity" },
		decompress: false,
		timeout: INTRANET_DOWNLOAD_IDLE_TIMEOUT_MS,
	};
	const response = await fetch(input, options);
	if (response.status !== 200) {
		void response.body?.cancel().catch(() => {});
		const detail =
			response.status === 404 ? ": file not available" : response.status === 503 ? ": temporarily unavailable" : "";
		throw new Error(`Intranet OMP download failed (HTTP ${response.status}${detail}).`);
	}
	return response;
};

/** Change only the payload transport; size and SHA-256 always come from CNB. */
export function cnbBuildDownload(info: CnbReleaseInfo): { build: BuildAnswer; fetchImpl: Fetch } {
	const intranet = process.platform === "win32" && process.env.JCHTOOLS_UPDATE_SOURCE !== "CNB";
	return {
		build: {
			// The shared download progress uses this label until the verified binary reports its version.
			version: formatCnbPublishedTime(info.updatedAt),
			file: { name: info.binaryName, size: info.size, sha256: info.sha256 },
			download: intranet ? INTRANET_BINARY_URL : info.releaseUrl,
		},
		fetchImpl: intranet ? intranetDownloadFetch : cnbDownloadFetch(info),
	};
}
