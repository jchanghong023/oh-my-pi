import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { initLoaderContext, prepareNativeVersionDir } from "../native/loader-state.js";
import packageJson from "../package.json" with { type: "json" };
import { useTempDirs } from "./helpers/tnatives1";

const ENV_KEYS = [
	"HOME",
	"USERPROFILE",
	"PI_NATIVES_DIR",
	"XDG_CACHE_HOME",
	"XDG_DATA_HOME",
	"PI_NATIVE_VARIANT",
	"__PI_NATIVE_VARIANT_CACHE",
];
const tempDir = useTempDirs();
const versionedDir = () => initLoaderContext({ isCompiledBinary: true }).versionedDir;

/** pi-utils resolves XDG roots on Linux and macOS only; Windows always uses `~/.omp`. */
const XDG_PLATFORM = process.platform === "linux" || process.platform === "darwin";

describe("native addon directory override", () => {
	let tempRoot = "";
	let home = "";
	let xdgCache = "";
	const originalEnv: Record<string, string | undefined> = {};

	beforeEach(async () => {
		for (const key of ENV_KEYS) {
			originalEnv[key] = process.env[key];
			delete process.env[key];
		}
		tempRoot = tempDir("omp-natives-dir-");
		home = path.join(tempRoot, "home");
		xdgCache = path.join(tempRoot, "cache");
		await fs.mkdir(home);
		await fs.mkdir(path.join(xdgCache, "omp"), { recursive: true });
		process.env.HOME = home;
		process.env.USERPROFILE = home;
		process.env.PI_NATIVE_VARIANT = "baseline";
		vi.spyOn(os, "homedir").mockReturnValue(home);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		for (const key of ENV_KEYS) {
			if (originalEnv[key] === undefined) delete process.env[key];
			else process.env[key] = originalEnv[key];
		}
	});

	it("places the versioned cache outside a fresh HOME and takes precedence over initialized XDG", async () => {
		const shared = path.join(tempRoot, "shared");
		process.env.PI_NATIVES_DIR = ` ${shared} `;
		const dir = versionedDir();
		prepareNativeVersionDir(dir);

		expect(dir).toBe(path.join(shared, packageJson.version));
		process.env.XDG_CACHE_HOME = xdgCache;
		expect(versionedDir()).toBe(dir);
		expect(await fs.readdir(shared)).toEqual([packageJson.version]);
		expect(await fs.readdir(home)).toEqual([]);
		expect(await fs.readdir(path.join(xdgCache, "omp"))).toEqual([]);
	});

	it.each([
		["~", []],
		[" ~/unused/../shared ", ["shared"]],
	])("expands the home-relative override %p before appending the package version", (override, segments) => {
		process.env.PI_NATIVES_DIR = override;
		expect(versionedDir()).toBe(path.join(home, ...segments, packageJson.version));
	});

	it.each([
		["empty", ""],
		["whitespace", " \t "],
		["relative", "relative/natives"],
	])("falls back to the platform cache root when the override is %s", (_label, override) => {
		process.env.XDG_CACHE_HOME = xdgCache;
		process.env.PI_NATIVES_DIR = override;

		const expectedRoot = XDG_PLATFORM ? path.join(xdgCache, "omp") : path.join(home, ".omp");
		expect(versionedDir()).toBe(path.join(expectedRoot, "natives", packageJson.version));
	});
});
