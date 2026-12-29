import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as asyncFs from "node:fs/promises";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import * as offlineRoot from "@oh-my-pi/pi-natives/offline-root";
import * as dirs from "@oh-my-pi/pi-utils/dirs";
import { installGrammar, rerunWithGrammars } from "@oh-my-pi/pi-coding-agent/utils/grammars";
import { TempDir } from "@oh-my-pi/pi-utils";
import { fallbackCacheSync } from "@oh-my-pi/pi-utils/cache-fallback";
import { DIRECTORY_MODE, mockSharedMemory, UID } from "../../../utils/test/helpers/offline-cache";

const RELEASE = "grammars-test";
// The wasm magic + version header, then random bytes.
const WASM = new Uint8Array([
	0x00,
	0x61,
	0x73,
	0x6d,
	0x01,
	0x00,
	0x00,
	0x00,
	...crypto.getRandomValues(new Uint8Array(4096)),
]);
const WASM_SHA256 = new Bun.CryptoHasher("sha256").update(WASM).digest("hex");

function grammarInfo(file: string, sha256: string): natives.WasmGrammarInfo {
	return { language: "testlang", release: RELEASE, file, sha256, size: WASM.byteLength, installed: false };
}

describe("wasm grammar install", () => {
	let server: Bun.Server<undefined>;
	let previousUrl: string | undefined;
	const requests: string[] = [];
	let beforeResponse: ((pathname: string) => Promise<void>) | undefined;

	beforeAll(() => {
		const compressed = Bun.zstdCompressSync(WASM);
		server = Bun.serve({
			port: 0,
			async fetch(request) {
				const { pathname } = new URL(request.url);
				requests.push(pathname);
				if (beforeResponse) await beforeResponse(pathname);
				if (pathname.startsWith(`/${RELEASE}/`) && pathname.endsWith(".wasm.zst")) return new Response(compressed);
				return new Response("not found", { status: 404 });
			},
		});
		previousUrl = process.env.PI_GRAMMARS_URL;
		// `server.url` ends in `/`: the installer must trim it.
		process.env.PI_GRAMMARS_URL = server.url.href;
	});

	afterAll(() => {
		if (previousUrl === undefined) delete process.env.PI_GRAMMARS_URL;
		else process.env.PI_GRAMMARS_URL = previousUrl;
		server.stop(true);
	});

	it("keeps installs in the native lookup directory after unrelated cache redirects evict older entries", async () => {
		using temp = TempDir.createSync("omp-grammar-fallback-");
		const primary = path.join(temp.path(), "blocked");
		const fallback = path.join(temp.path(), "fallback");
		await Bun.write(primary, "not a directory");
		const redirect = spyOn(dirs, "intranetFallbackPath").mockImplementation(dir =>
			dir === primary ? fallback : `${dir}.personal`,
		);
		const lookup = spyOn(natives, "__ompSetGrammarDir").mockImplementation(() => {});
		try {
			const first = grammarInfo("first.wasm", WASM_SHA256);
			expect(await installGrammar(first, primary)).toBe(true);
			expect(await Bun.file(path.join(fallback, first.file)).bytes()).toEqual(WASM);
			expect(lookup).toHaveBeenCalledWith(fallback);
			fs.unlinkSync(primary);
			const full = Object.assign(new Error("cache full"), { code: "ENOSPC" });
			for (let i = 0; i < 1025; i++) {
				fallbackCacheSync(temp.join(`other-${i}`), full, file => file);
			}
			const next = grammarInfo("next.wasm", WASM_SHA256);
			expect(await installGrammar(next, primary)).toBe(true);
			expect(await Bun.file(path.join(fallback, next.file)).bytes()).toEqual(WASM);
			expect(fs.existsSync(primary)).toBe(false);
		} finally {
			lookup.mockRestore();
			redirect.mockRestore();
		}
	});

	it("shares a pending fallback download and preserves its backoff after a sibling redirects the directory", async () => {
		using temp = TempDir.createSync("omp-grammar-backoff-");
		const primary = temp.join("blocked");
		const fallback = temp.join("fallback");
		await Bun.write(primary, "not a directory");
		const redirect = spyOn(dirs, "intranetFallbackPath").mockImplementation(dir =>
			dir === primary ? fallback : undefined,
		);
		const lookup = spyOn(natives, "__ompSetGrammarDir").mockImplementation(() => {});
		const started = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const broken = grammarInfo("broken.wasm", "0".repeat(64));
		beforeResponse = async pathname => {
			if (!pathname.endsWith(`${broken.file}.zst`)) return;
			started.resolve();
			await resume.promise;
		};
		try {
			requests.length = 0;
			const first = installGrammar(broken, primary);
			await started.promise;
			expect(await installGrammar(grammarInfo("working.wasm", WASM_SHA256), primary)).toBe(true);
			const second = installGrammar(broken, primary);
			resume.resolve();
			expect(await Promise.all([first, second])).toEqual([false, false]);
			expect(await installGrammar(broken, primary)).toBe(false);
			expect(requests.filter(url => url.endsWith(`${broken.file}.zst`))).toHaveLength(1);
		} finally {
			resume.resolve();
			beforeResponse = undefined;
			lookup.mockRestore();
			redirect.mockRestore();
		}
	});

	it("reuses a persisted grammar when the shared directory is empty", async () => {
		using temp = TempDir.createSync("omp-grammar-persistent-");
		const primary = temp.join("shared");
		const fallback = temp.join("personal");
		const grammar = grammarInfo("persisted.wasm", WASM_SHA256);
		await fs.promises.mkdir(primary);
		await Bun.write(path.join(fallback, grammar.file), WASM);
		const redirect = spyOn(dirs, "intranetFallbackPath").mockImplementation(dir =>
			dir === primary ? fallback : undefined,
		);
		try {
			requests.length = 0;
			expect(await installGrammar(grammar, primary)).toBe(true);
			expect(await Bun.file(path.join(primary, grammar.file)).bytes()).toEqual(WASM);
			expect(requests).toEqual([]);
		} finally {
			redirect.mockRestore();
		}
	});

	it("reuses the requested grammar from the readable primary directory instead of downloading it", async () => {
		using temp = TempDir.createSync("omp-grammar-reuse-");
		const primary = path.join(temp.path(), "primary");
		const fallback = path.join(temp.path(), "fallback");
		fs.mkdirSync(primary);
		const trigger = grammarInfo("trigger.wasm", WASM_SHA256);
		// A directory at the destination makes the primary install's rename fail.
		fs.mkdirSync(path.join(primary, trigger.file));
		const redirect = spyOn(dirs, "intranetFallbackPath").mockImplementation(dir =>
			dir === primary ? fallback : undefined,
		);
		const lookup = spyOn(natives, "__ompSetGrammarDir").mockImplementation(() => {});
		try {
			expect(await installGrammar(trigger, primary)).toBe(true);
			expect(lookup).toHaveBeenCalledWith(fallback);
			const local = grammarInfo("local.wasm", WASM_SHA256);
			await Bun.write(path.join(primary, local.file), WASM);
			const unrelated = grammarInfo("unrelated.wasm", WASM_SHA256);
			await Bun.write(path.join(primary, unrelated.file), WASM);
			requests.length = 0;
			expect(await installGrammar(local, primary)).toBe(true);
			expect(await Bun.file(path.join(fallback, local.file)).bytes()).toEqual(WASM);
			expect(fs.existsSync(path.join(fallback, unrelated.file))).toBe(false);
			expect(requests.some(pathname => pathname.endsWith(`${local.file}.zst`))).toBe(false);
			const corrupt = grammarInfo("corrupt.wasm", WASM_SHA256);
			await Bun.write(path.join(primary, corrupt.file), WASM.slice(0, -1));
			requests.length = 0;
			expect(await installGrammar(corrupt, primary)).toBe(true);
			expect(await Bun.file(path.join(fallback, corrupt.file)).bytes()).toEqual(WASM);
			expect(requests.some(pathname => pathname.endsWith(`${corrupt.file}.zst`))).toBe(true);
		} finally {
			lookup.mockRestore();
			redirect.mockRestore();
		}
	});

	it("reruns a mixed-language search with grammars installed on both sides of a redirect", async () => {
		using temp = TempDir.createSync("omp-grammar-mixed-");
		const primary = temp.join("shared");
		const fallback = temp.join("personal");
		const first = { ...grammarInfo("mixed-first.wasm", WASM_SHA256), language: "first" };
		const second = { ...grammarInfo("mixed-second.wasm", WASM_SHA256), language: "second" };
		const grammars = [first, second];
		fs.mkdirSync(path.join(primary, second.file), { recursive: true });
		let lookupDir = primary;
		const getDir = spyOn(dirs, "getNativeGrammarsDir").mockReturnValue(primary);
		const redirect = spyOn(dirs, "intranetFallbackPath").mockImplementation(dir =>
			dir === primary ? fallback : undefined,
		);
		const lookup = spyOn(natives, "__ompSetGrammarDir").mockImplementation(dir => {
			lookupDir = dir;
		});
		const isInstalled = (info: natives.WasmGrammarInfo) =>
			fs.statSync(path.join(lookupDir, info.file), { throwIfNoEntry: false })?.isFile() ?? false;
		const grammar = spyOn(natives, "wasmGrammarFor").mockImplementation(({ lang }) => {
			const info = grammars.find(item => item.language === lang);
			return info ? { ...info, installed: isInstalled(info) } : null;
		});
		const firstInstalled = Promise.withResolvers<void>();
		const originalRename = asyncFs.rename;
		const rename = spyOn(asyncFs, "rename").mockImplementation(async (from, to) => {
			if (to === path.join(primary, second.file)) await firstInstalled.promise;
			await originalRename(from, to);
			if (to === path.join(primary, first.file)) firstInstalled.resolve();
		});
		try {
			requests.length = 0;
			const result = await rerunWithGrammars(async () => ({
				missingGrammars: grammars.filter(info => !isInstalled(info)).map(info => info.language),
				matches: grammars.filter(isInstalled).map(info => info.language),
			}));
			expect(result).toEqual({ missingGrammars: [], matches: ["first", "second"] });
			expect(requests.filter(url => url.endsWith(`${first.file}.zst`))).toHaveLength(1);
		} finally {
			rename.mockRestore();
			grammar.mockRestore();
			lookup.mockRestore();
			redirect.mockRestore();
			getDir.mockRestore();
		}
	});

	it("reuses only the active profile's verified XDG grammars after switching to intranet storage", async () => {
		using temp = TempDir.createSync("omp-grammar-xdg-");
		const root = temp.join("shared");
		const shared = path.join(root, "natives", "grammars");
		const cache = temp.join("cache");
		const xdg = path.join(cache, "omp", "profiles", "work", "natives", "grammars");
		const stored = grammarInfo("stored.wasm", WASM_SHA256);
		const corrupt = grammarInfo("corrupt.wasm", WASM_SHA256);
		const invalid = new Uint8Array(WASM.length);
		await Bun.write(path.join(xdg, stored.file), WASM);
		await Bun.write(path.join(xdg, corrupt.file), invalid);
		await Bun.write(path.join(cache, "omp", "natives", "grammars", corrupt.file), WASM);
		const restoreDirs = dirs.__saveDirsForTests();
		const shm = mockSharedMemory();
		const trustedRoot = spyOn(offlineRoot, "resolveCacheRoot").mockReturnValue(root);
		try {
			process.env.OMP_PROFILE = "work";
			process.env.XDG_CACHE_HOME = cache;
			dirs.__resetDirsFromEnvForTests();
			expect(dirs.getNativeGrammarsDir()).toBe(xdg);
			process.env.OMP_OFFLINE = "1";
			expect(dirs.getNativeGrammarsDir()).toBe(shared);
			requests.length = 0;
			expect(await installGrammar(stored)).toBe(true);
			expect(await Bun.file(path.join(shared, stored.file)).bytes()).toEqual(WASM);
			expect(requests).toEqual([]);
			expect(await installGrammar(corrupt)).toBe(true);
			expect(requests).toEqual([`/${RELEASE}/${corrupt.file}.zst`]);
			expect(await Bun.file(path.join(xdg, corrupt.file)).bytes()).toEqual(invalid);
		} finally {
			trustedRoot.mockRestore();
			shm.restore();
			restoreDirs();
		}
	});

	it("restores a verified grammar from a read-only startup cache without contacting the mirror", async () => {
		using temp = TempDir.createSync("omp-grammar-startup-reuse-");
		const root = temp.join("shared");
		const primary = path.join(root, "natives", "grammars");
		const stored = grammarInfo("stored.wasm", WASM_SHA256);
		const tampered = grammarInfo("tampered.wasm", WASM_SHA256);
		await Bun.write(path.join(primary, stored.file), WASM);
		const badWasm = new Uint8Array(WASM.length);
		await Bun.write(path.join(primary, tampered.file), badWasm);
		const restoreDirs = dirs.__saveDirsForTests();
		const shm = mockSharedMemory();
		const trustedRoot = spyOn(offlineRoot, "resolveCacheRoot").mockReturnValue(root);
		try {
			shm.entries.set(path.dirname(primary), { mode: DIRECTORY_MODE | 0o700, uid: UID });
			shm.entries.set(primary, { mode: DIRECTORY_MODE | 0o500, uid: UID });
			process.env.OMP_OFFLINE = "1";
			process.env.OMP_CONFIG_ROOT = temp.join("personal");
			dirs.__resetDirsFromEnvForTests();
			const persistent = temp.join("personal", "natives", "grammars");
			expect(dirs.getNativeGrammarsDir()).toBe(persistent);
			requests.length = 0;
			expect(await installGrammar(stored)).toBe(true);
			expect(await Bun.file(path.join(persistent, stored.file)).bytes()).toEqual(WASM);
			expect(requests).toEqual([]);

			expect(await installGrammar(tampered)).toBe(true);
			expect(await Bun.file(path.join(persistent, tampered.file)).bytes()).toEqual(WASM);
			expect(requests).toEqual([`/${RELEASE}/${tampered.file}.zst`]);
		} finally {
			trustedRoot.mockRestore();
			shm.restore();
			restoreDirs();
		}
	});

	it.each([
		["installs the verified grammar at <dir>/<file>", WASM_SHA256, true],
		["rejects a digest mismatch without leaving files behind", "0".repeat(64), false],
	])("%s", async (_name, sha256, installed) => {
		using tempDir = TempDir.createSync("omp-grammar-install-");
		const info = grammarInfo("testlang.wasm", sha256);
		const dest = path.join(tempDir.path(), info.file);

		expect(await installGrammar(info, tempDir.path())).toBe(installed);
		if (installed) expect(await Bun.file(dest).bytes()).toEqual(WASM);
		else expect(fs.existsSync(dest)).toBe(false);
		expect(fs.existsSync(`${dest}.part`)).toBe(false);
		expect(fs.existsSync(`${dest}.zst.part`)).toBe(false);
	});
});
