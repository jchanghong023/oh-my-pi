import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pathExists } from "@oh-my-pi/pi-utils/fs-error";
import { VERSION_STAMP_MAGIC } from "../native/version-sentinel.js";
import { spawnText, useTempDirs } from "./helpers/tnatives1";

const tempDir = useTempDirs();
const version = "1.2.3";
const filename = `pi_natives.win32-${process.arch}.node`;
const stamp = `${VERSION_STAMP_MAGIC}${version}\0`;
const project = `${stamp}project`;
const history = `${stamp}history`;
const installed = `${stamp}installed`;

async function fixture() {
	const cwd = tempDir("sync-omp-native-");
	const native = path.join(cwd, "packages/natives/native");
	const dest = path.join(native, filename);
	const cache = path.join(cwd, "cache");
	const hash = Bun.hash.xxHash64(history).toString(16).padStart(16, "0");
	const cached = path.join(cache, version, `embedded-${hash}`, filename);
	const install = path.join(cwd, "install");
	const bin = path.join(cwd, "bin");
	const local = path.join(cwd, "local");
	const scope = path.join(cwd, "node_modules/@oh-my-pi");
	await fs.mkdir(scope, { recursive: true });
	await fs.symlink(path.resolve(import.meta.dir, "../../utils"), path.join(scope, "pi-utils"), "junction");
	await fs.mkdir(native, { recursive: true });
	for (const file of ["loader-state.js", "embedded-addon.js", "offline-root.js", "version-sentinel.js"]) {
		await fs.copyFile(path.resolve(import.meta.dir, "../native", file), path.join(native, file));
	}
	await Bun.write(path.join(native, "../package.json"), JSON.stringify({ version }));
	await Bun.write(dest, project);
	await Bun.write(cached, history);
	await fs.mkdir(path.join(cwd, "scripts"));
	const script = "scripts/sync-omp-native.ts";
	await fs.copyFile(path.resolve(import.meta.dir, "../../..", script), path.join(cwd, script));
	// Keep the real loader and substitute only the native library boundary in the child.
	await Bun.write(
		path.join(cwd, "addon.js"),
		`import { readFileSync } from "node:fs";
		process.dlopen = (mod, file) => {
			const bytes = readFileSync(file, "utf8");
			if (!bytes.startsWith(${JSON.stringify(stamp)})) throw new Error("invalid addon");
			mod.exports.__piNativesBuildVersion = () => ${JSON.stringify(version)};
		};`,
	);
	const run = (override?: string) =>
		spawnText([process.execPath, "--preload", "./addon.js", script], {
			cwd,
			env: {
				SystemRoot: process.env.SystemRoot,
				TEMP: cwd,
				TMP: cwd,
				USERPROFILE: cwd,
				LOCALAPPDATA: local,
				PATH: bin,
				PI_NATIVES_DIR: cache,
				PI_INSTALL_DIR: override,
			},
			killAfterMs: 10_000,
		});
	return { cwd, run, dest, cached, install, bin };
}

describe.skipIf(process.platform !== "win32")("devNoRust installed addon source", () => {
	it.each(["missing", "bad override", "project only"])("stops without replacing existing files: %s", async mode => {
		const { run, dest, cached, install, bin } = await fixture();
		if (mode === "bad override") await Bun.write(path.join(bin, "omp.exe"), "not the requested installation");
		if (mode === "project only") await fs.unlink(cached);
		const result = await run(mode === "bad override" ? install : undefined);
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("PI_INSTALL_DIR");
		expect(result.stderr).toContain("omp.exe 所在目录");
		expect(await Bun.file(dest).text()).toBe(project);
		if (mode !== "project only") expect(await Bun.file(cached).text()).toBe(history);
	});

	it("extracts the selected build instead of the same-version cache or PATH installation", async () => {
		const { cwd, run, dest, cached, install, bin } = await fixture();
		await Bun.write(path.join(bin, "omp.exe"), "not the requested installation");
		// Bun as omp.exe runs the fixture's grep command in a separate process.
		await fs.mkdir(install);
		await fs.copyFile(process.execPath, path.join(install, "omp.exe"));
		await Bun.write(
			path.join(cwd, "package.json"),
			JSON.stringify({ scripts: { grep: "./install/omp.exe extract.js" } }),
		);
		await Bun.write(
			path.join(cwd, "extract.js"),
			`import { join } from "node:path";
			const bytes = ${JSON.stringify(installed)};
			const hash = Bun.hash.xxHash64(bytes).toString(16).padStart(16, "0");
			await Bun.write(join(process.env.PI_NATIVES_DIR, "${version}", "embedded-" + hash, "${filename}"), bytes);
			await Bun.write("extracted-at", process.env.PI_NATIVES_DIR);`,
		);
		const result = await run(install);
		expect(result.stderr).toBe("");
		expect(result.exitCode).toBe(0);
		expect(await Bun.file(dest).text()).toBe(installed);
		expect(await Bun.file(cached).text()).toBe(history);
		const extraction = await Bun.file(path.join(cwd, "extracted-at")).text();
		expect(await pathExists(extraction)).toBe(false);
	}, 15_000);
});
