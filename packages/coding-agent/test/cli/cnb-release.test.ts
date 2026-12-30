import { afterEach, expect, it, vi } from "bun:test";
import { cnbBuildDownload, fetchCnbReleaseInfo } from "../../src/cli/cnb-release";
import { withEnv } from "../helpers/Ucodingagen4";
import { asGlobalFetch } from "../helpers/fetch-mock";

const binaryName = "omp-linux-x64";
const releaseUrl = "https://cnb.cool/example/tools/bin/-/releases";
const tag = "stable/x64+build";
const metadataUrl = `${releaseUrl}/tags/stable%2Fx64%2Bbuild`;
const assetUrl = `${releaseUrl}/download/stable%2Fx64%2Bbuild/${binaryName}`;
const asset = {
	name: binaryName,
	size: 64,
	hash_algo: "SHA-256",
	hash_value: "AB".repeat(32),
	updated_at: "2026-12-04T21:05:06Z",
};
const source = {
	PI_UPDATE_REPOSITORY: `example/tools/bin@${tag}`,
	PI_PROXY: "http://proxy.example.test:8080",
	JCHTOOLS_UPDATE_SOURCE: "CNB",
};

function serveRelease(
	assets: unknown[],
	download?: (url: string) => Response,
	release?: { tag_name?: string; draft?: boolean; prerelease?: boolean },
) {
	return vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(input => {
			const url = String(input);
			if (url === metadataUrl) return Response.json({ tag_name: tag, assets, ...release });
			if (download) return download(url);
			throw new Error(`Unexpected CNB request: ${url}`);
		}),
	);
}

afterEach(() => vi.restoreAllMocks());

it.each([
	["mismatched tag", { tag_name: `${tag}-other` }],
	["draft", { draft: true }],
	["prerelease", { prerelease: true }],
] as const)("rejects a CNB release with a valid attachment but a %s", async (_reason, invalid) => {
	await withEnv(source, async () => {
		serveRelease([asset], undefined, invalid);
		await expect(fetchCnbReleaseInfo(binaryName)).rejects.toThrow("mismatched, draft, or prerelease");
	});
});

it("does not select an ambiguous CNB attachment even when both entries have valid metadata", async () => {
	await withEnv(source, async () => {
		serveRelease([asset, { ...asset, hash_value: "cd".repeat(32) }]);
		await expect(fetchCnbReleaseInfo(binaryName)).rejects.toThrow(`more than one ${binaryName} asset`);
	});
});

it.each([
	["size", { size: 0 }],
	["digest", { hash_value: "AB".repeat(31) }],
] as const)("rejects an invalid CNB attachment %s before offering an update", async (_field, invalid) => {
	await withEnv(source, async () => {
		serveRelease([{ ...asset, ...invalid }]);
		await expect(fetchCnbReleaseInfo(binaryName)).rejects.toThrow("lacks a valid SHA-256 digest or size");
	});
});

it("does not treat an impossible CNB publication date as a newer build", async () => {
	await withEnv(source, async () => {
		serveRelease([{ ...asset, updated_at: "2026-02-30T00:00:00Z" }]);
		await expect(fetchCnbReleaseInfo(binaryName)).rejects.toThrow("lacks a valid update time");
	});
});

it("refuses a CNB asset redirect to unencrypted HTTP before fetching it", async () => {
	await withEnv(source, async () => {
		const fetch = serveRelease([asset], url => {
			if (url !== assetUrl) throw new Error(`Unexpected CNB request: ${url}`);
			return new Response(null, { status: 302, headers: { location: "http://storage.example.test/omp" } });
		});
		const { build, fetchImpl } = cnbBuildDownload(await fetchCnbReleaseInfo(binaryName));
		await expect(fetchImpl(build.download)).rejects.toThrow("unsafe download URL");
		expect(fetch.mock.calls.map(([url]) => url)).toEqual([metadataUrl, assetUrl]);
	});
});

it("keeps the signed CNB URL out of the build and download error", async () => {
	await withEnv(source, async () => {
		const signature = "test-private-signature";
		const signedUrl = `https://storage.example.test/omp?signature=${signature}`;
		const fetch = serveRelease([asset], url => {
			if (url === assetUrl) return new Response(null, { status: 302, headers: { location: signedUrl } });
			if (url === signedUrl) throw new Error(`Connect failed: ${signedUrl}`);
			throw new Error(`Unexpected CNB request: ${url}`);
		});
		const { build, fetchImpl } = cnbBuildDownload(await fetchCnbReleaseInfo(binaryName));
		expect(build).toEqual({
			version: "2026-12-05 05:05:06 (Beijing time, UTC+08:00)",
			file: { name: binaryName, size: 64, sha256: "ab".repeat(32) },
			download: releaseUrl,
		});
		const download = fetchImpl(build.download);
		await expect(download).rejects.toThrow("Could not download the CNB binary.");
		await expect(download).rejects.not.toThrow(signature);
		expect(fetch.mock.calls.map(([url]) => url)).toEqual([metadataUrl, assetUrl, signedUrl]);
	});
});
