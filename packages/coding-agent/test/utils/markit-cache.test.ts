/**
 * Successful markit conversions are cached by content hash + normalized extension; failed and
 * imageDir conversions never are. The converter is mocked to count calls.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Markit } from "@oh-my-pi/pi-coding-agent/markit";
import * as offlineRoot from "@oh-my-pi/pi-natives/offline-root";
import { convertBufferWithMarkit, convertFileWithMarkit } from "@oh-my-pi/pi-coding-agent/utils/markit";
import {
	markitConversionCacheKey,
	MARKIT_CONVERSION_CACHE_VERSION,
	pruneMarkitConversionCache,
} from "@oh-my-pi/pi-coding-agent/utils/markit-cache";
import {
	__resetDirsFromEnvForTests,
	getAgentDir,
	getDocumentConversionCacheDir,
	setAgentDir,
	TempDir,
} from "@oh-my-pi/pi-utils";
import * as dirs from "@oh-my-pi/pi-utils/dirs";
import { usePlatformEnv } from "../helpers/ucodingagen14";

usePlatformEnv([
	"PI_CODING_AGENT_DIR",
	"OMP_PROFILE",
	"PI_PROFILE",
	"XDG_CACHE_HOME",
	"OMP_OFFLINE",
	"OMP_CONFIG_ROOT",
]);

describe("document conversion cache", () => {
	let tempDir: TempDir;
	let testDir: string;
	beforeEach(() => {
		tempDir = TempDir.createSync("markit-cache-");
		testDir = tempDir.path();
		setAgentDir(path.join(testDir, "agent"));
	});
	afterEach(async () => {
		__resetDirsFromEnvForTests();
		await tempDir.remove();
	});

	it("caches successful buffer conversions by content hash and normalized extension", async () => {
		const convert = vi.spyOn(Markit.prototype, "convert").mockResolvedValue({ markdown: "cached body" });
		const bytes = new TextEncoder().encode("hello pdf bytes");

		expect(await convertBufferWithMarkit(bytes, "pdf")).toEqual({ ok: true, content: "cached body", cache: "miss" });
		expect(await convertBufferWithMarkit(bytes, ".pdf")).toEqual({ ok: true, content: "cached body", cache: "hit" });
		expect(convert).toHaveBeenCalledTimes(1);
	});

	it.skipIf(process.platform !== "linux")("keeps converted text out of a linked shared cache directory", async () => {
		const shared = path.join(testDir, "shm");
		const outside = path.join(testDir, "workspace");
		const config = path.join(testDir, "personal");
		const parent = path.join(shared, "agent", "cache");
		await fs.mkdir(parent, { recursive: true });
		await fs.mkdir(outside);
		await fs.symlink(outside, path.join(parent, "document-conversions"));
		process.env.OMP_OFFLINE = "1";
		process.env.OMP_CONFIG_ROOT = config;
		delete process.env.PI_CODING_AGENT_DIR;
		__resetDirsFromEnvForTests();
		spyOn(offlineRoot, "resolveCacheRoot").mockReturnValue(shared);
		const convert = vi.spyOn(Markit.prototype, "convert").mockResolvedValue({ markdown: "private text" });
		const data = new TextEncoder().encode("uncached pdf");
		expect(await convertBufferWithMarkit(data, "pdf")).toMatchObject({ cache: "miss", content: "private text" });
		expect(await convertBufferWithMarkit(data, "pdf")).toMatchObject({ cache: "hit", content: "private text" });
		expect(convert).toHaveBeenCalledTimes(1);
		expect(await fs.readdir(outside)).toEqual([]);
		expect(await fs.readdir(path.join(config, "agent", "cache", "document-conversions"))).toMatchObject([
			expect.stringMatching(/\.json$/),
		]);
	});

	it("uses an existing personal conversion when the shared entry cannot be read", async () => {
		const bytes = new TextEncoder().encode("previously converted PDF");
		const filename = `${markitConversionCacheKey(bytes, "pdf")}.json`;
		const shared = path.join(getDocumentConversionCacheDir(), filename);
		const personal = path.join(testDir, "personal", filename);
		await fs.mkdir(shared, { recursive: true }); // Opening this entry as a file fails.
		await Bun.write(personal, JSON.stringify({ version: MARKIT_CONVERSION_CACHE_VERSION, content: "cached PDF" }));
		spyOn(dirs, "intranetFallbackPath").mockImplementation(file => (file === shared ? personal : undefined));
		const convert = vi.spyOn(Markit.prototype, "convert").mockRejectedValue(new Error("converter unavailable"));

		expect(await convertBufferWithMarkit(bytes, "pdf")).toEqual({ ok: true, content: "cached PDF", cache: "hit" });
		expect(convert).not.toHaveBeenCalled();
	});

	it("does not cache failed conversions", async () => {
		const convert = vi.spyOn(Markit.prototype, "convert");
		convert.mockRejectedValueOnce(new Error("boom"));
		const bytes = new TextEncoder().encode("retry me");

		expect((await convertBufferWithMarkit(bytes, ".pdf")).ok).toBe(false);
		convert.mockResolvedValueOnce({ markdown: "recovered" });
		expect(await convertBufferWithMarkit(bytes, ".pdf")).toMatchObject({
			ok: true,
			content: "recovered",
			cache: "miss",
		});
		expect(convert).toHaveBeenCalledTimes(2);
	});

	it("invalidates file conversions by content hash", async () => {
		const convert = vi.spyOn(Markit.prototype, "convert");
		const docPath = path.join(testDir, "doc.pdf");

		await Bun.write(docPath, "v1");
		convert.mockResolvedValueOnce({ markdown: "first" });
		expect(await convertFileWithMarkit(docPath)).toMatchObject({ cache: "miss", content: "first" });
		await Bun.write(docPath, "v2");
		convert.mockResolvedValueOnce({ markdown: "second" });
		expect(await convertFileWithMarkit(docPath)).toMatchObject({ cache: "miss", content: "second" });
		expect(await convertFileWithMarkit(docPath)).toMatchObject({ cache: "hit", content: "second" });

		expect(convert).toHaveBeenCalledTimes(2);
	});

	it("skips cache for imageDir conversions", async () => {
		const convert = vi.spyOn(Markit.prototype, "convert").mockResolvedValue({ markdown: "image body" });
		const docPath = path.join(testDir, "image-doc.docx");
		await Bun.write(docPath, "image bytes");
		const imageDir = path.join(testDir, "images");
		for (let read = 0; read < 2; read++) {
			expect((await convertFileWithMarkit(docPath, undefined, { imageDir })).cache).toBe("skipped");
		}
		expect(convert).toHaveBeenCalledTimes(2);
	});

	it("sweeps orphaned .tmp files during prune", async () => {
		const cacheDir = path.join(getAgentDir(), "cache", "document-conversions");
		await fs.mkdir(cacheDir, { recursive: true });

		const stalePath = path.join(cacheDir, "orphan.123.456.tmp");
		const freshPath = path.join(cacheDir, "active.789.012.tmp");
		await fs.writeFile(stalePath, "stale");
		await fs.writeFile(freshPath, "fresh");
		const old = new Date(Date.now() - 60 * 60 * 1000);
		await fs.utimes(stalePath, old, old);

		await pruneMarkitConversionCache(cacheDir);

		expect(await fs.exists(stalePath)).toBe(false);
		expect(await fs.exists(freshPath)).toBe(true);
	});
});
