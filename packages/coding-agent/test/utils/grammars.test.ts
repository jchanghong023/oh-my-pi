import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import * as offlineRoot from "@oh-my-pi/pi-natives/offline-root";
import * as dirs from "@oh-my-pi/pi-utils/dirs";
import { installGrammar } from "@oh-my-pi/pi-coding-agent/utils/grammars";
import { TempDir } from "@oh-my-pi/pi-utils";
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

	beforeAll(() => {
		const compressed = Bun.zstdCompressSync(WASM);
		server = Bun.serve({
			port: 0,
			fetch(request) {
				const { pathname } = new URL(request.url);
				requests.push(pathname);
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

	it("redirects both grammar installation and native lookup when the shared directory fails", async () => {
		using temp = TempDir.createSync("omp-grammar-fallback-");
		const primary = path.join(temp.path(), "blocked");
		const fallback = path.join(temp.path(), "fallback");
		await Bun.write(primary, "not a directory");
		const redirect = spyOn(dirs, "intranetFallbackPath").mockImplementation(dir =>
			dir === primary ? fallback : undefined,
		);
		const lookup = spyOn(natives, "__ompSetGrammarDir").mockImplementation(() => {});
		try {
			const first = grammarInfo("first.wasm", WASM_SHA256);
			expect(await installGrammar(first, primary)).toBe(true);
			expect(await Bun.file(path.join(fallback, first.file)).bytes()).toEqual(WASM);
			expect(lookup).toHaveBeenCalledWith(fallback);
			fs.unlinkSync(primary);
			const next = grammarInfo("next.wasm", WASM_SHA256);
			expect(await installGrammar(next, primary)).toBe(true);
			expect(await Bun.file(path.join(fallback, next.file)).bytes()).toEqual(WASM);
			expect(fs.existsSync(primary)).toBe(false);
		} finally {
			lookup.mockRestore();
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
