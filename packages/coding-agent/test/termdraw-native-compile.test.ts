import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { embedTermDrawNative } from "../scripts/embed-termdraw-native";

function probeExecutable(dir: TempDir): string {
	return dir.join(process.platform === "win32" ? "probe.exe" : "probe");
}

test.skipIf(!["linux", "darwin", "win32"].includes(process.platform) || !["x64", "arm64"].includes(process.arch))(
	"the standalone OpenTUI library loads on demand and uses the addon cache in offline Linux",
	async () => {
		await using dir = await TempDir.create("omp-opentui-probe-");
		const entrypoint = path.join(import.meta.dir, "termdraw-native-probe.ts");
		const outfile = probeExecutable(dir);
		const build = await Bun.build({
			entrypoints: [entrypoint],
			files: {
				[entrypoint]: `
import { readFileSync } from "node:fs";
if (process.argv.includes("--open")) {
	const { resolveRenderLib } = await import("@opentui/core");
	resolveRenderLib();
	console.log("OpenTUI loaded");
	if (process.platform === "linux") {
		console.log(readFileSync("/proc/self/maps", "utf8").split("\\n").filter(line => line.endsWith("/libopentui.so")).join("\\n"));
	}
}
`,
			},
			plugins: [embedTermDrawNative(process)],
			format: "esm",
			bytecode: true,
			splitting: true,
			compile: { outfile, autoloadBunfig: false, autoloadDotenv: false },
		});
		expect(build.success, build.logs.map(log => log.message).join("\n")).toBe(true);

		const configRoot = dir.join("config");
		const addonCache = path.join(configRoot, "profiles", "probe", "natives", "termdraw");
		async function runProbe(args: string[]): Promise<string> {
			const proc = Bun.spawn([outfile, ...args], {
				cwd: dir.path(),
				env: {
					...process.env,
					OMP_CONFIG_ROOT: configRoot,
					OMP_OFFLINE: "1",
					OMP_PROFILE: "probe",
					PI_NATIVES_DIR: "",
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
			expect(exitCode, stderr).toBe(0);
			return stdout;
		}

		await runProbe([]);
		await expect(fs.stat(addonCache)).rejects.toMatchObject({ code: "ENOENT" });

		if (process.platform !== "linux") {
			expect(await runProbe(["--open"])).toContain("OpenTUI loaded");
			await expect(fs.stat(addonCache)).rejects.toMatchObject({ code: "ENOENT" });
			return;
		}

		const mappings = await Promise.all([runProbe(["--open"]), runProbe(["--open"])]);
		const versions = await fs.readdir(addonCache);
		expect(versions).toHaveLength(1);
		const cachedLibrary = path.join(addonCache, versions[0]!, "libopentui.so");
		for (const mapping of mappings) expect(mapping).toContain(cachedLibrary);
		expect(await fs.readdir(path.dirname(cachedLibrary))).toEqual(["libopentui.so"]);
	},
	30_000,
);

const fixtureBinding = `var module = await import(\`@opentui/core-\${process.platform}-\${process.arch}/index.ts\`);
var targetLibPath = module.default;`;

async function buildFixture(
	dir: TempDir,
	chunks: Record<string, string>,
	{ compile = false, entry = 'export * from "@opentui/core";' } = {},
): Promise<Bun.BuildOutput> {
	// A tiny package graph exercises the real file hooks and target package
	// resolution without rebuilding the full OpenTUI bundle for each case.
	const files = {
		"entry.js": entry,
		"node_modules/@opentui/core/package.json": '{"main":"renamed-loader.js","type":"module"}',
		"node_modules/@opentui/core-other/package.json": '{"main":"index.js","type":"module"}',
		"node_modules/@opentui/core-other/index.js": fixtureBinding,
		"node_modules/@opentui/core-darwin-x64/package.json": '{"main":"index.ts"}',
		"node_modules/@opentui/core-darwin-x64/index.ts": 'export default "./libopentui.dylib";',
		"node_modules/@opentui/core-darwin-x64/libopentui.dylib": "fixture library bytes",
		...Object.fromEntries(
			Object.entries(chunks).map(([name, source]) => [`node_modules/@opentui/core/${name}`, source]),
		),
	};
	for (const [relative, contents] of Object.entries(files)) {
		const filename = dir.join(relative);
		await fs.mkdir(path.dirname(filename), { recursive: true });
		await fs.writeFile(filename, contents);
	}
	return Bun.build({
		entrypoints: [dir.join("entry.js")],
		plugins: [embedTermDrawNative({ platform: "darwin", arch: "x64" })],
		target: "bun",
		throw: false,
		...(compile ? { compile: { outfile: probeExecutable(dir) } } : {}),
	});
}

test("embeds a loader in a renamed OpenTUI chunk, not in a similarly named package", async () => {
	await using dir = await TempDir.create("omp-opentui-renamed-");
	const build = await buildFixture(
		dir,
		{ "renamed-loader.js": `${fixtureBinding}\nexport { targetLibPath };` },
		{ entry: 'import "@opentui/core-other"; export * from "@opentui/core";' },
	);
	expect(build.success, build.logs.map(log => log.message).join("\n")).toBe(true);
	expect(await build.outputs.find(output => output.kind === "asset")?.text()).toBe("fixture library bytes");
});

test("keeps a standalone build that does not include OpenTUI", async () => {
	await using dir = await TempDir.create("omp-opentui-absent-");
	const build = await buildFixture(dir, {}, { compile: true, entry: "console.log('no drawing');" });
	expect(build.success, build.logs.map(log => log.message).join("\n")).toBe(true);
	expect((await fs.stat(probeExecutable(dir))).isFile()).toBe(true);
}, 30_000);

test("fails a standalone build whose OpenTUI loader binding is missing and removes the executable", async () => {
	await using dir = await TempDir.create("omp-opentui-missing-");
	await expect(buildFixture(dir, { "renamed-loader.js": "export {};" }, { compile: true })).rejects.toThrow(
		"no loader binding found in @opentui/core",
	);
	await expect(fs.stat(probeExecutable(dir))).rejects.toMatchObject({ code: "ENOENT" });
}, 30_000);

test.each([
	["in one file", { "renamed-loader.js": `${fixtureBinding}\n${fixtureBinding}` }],
	[
		"across chunks",
		{
			"renamed-loader.js": `import "./chunks/second.js";\n${fixtureBinding}`,
			"chunks/second.js": fixtureBinding,
		},
	],
] as const)("rejects duplicate OpenTUI loader bindings %s", async (_where, chunks) => {
	await using dir = await TempDir.create("omp-opentui-duplicate-");
	const build = await buildFixture(dir, chunks);
	expect(build.success).toBe(false);
	expect(build.logs.map(log => log.message).join("\n")).toContain("multiple loader bindings");
});

test("keeps the original bundler failure if no loader was replaced", async () => {
	await using dir = await TempDir.create("omp-opentui-build-error-");
	const build = await buildFixture(dir, { "renamed-loader.js": 'import "./missing.js";' });
	expect(build.success).toBe(false);
	expect(build.logs.map(log => log.message).join("\n")).toContain("./missing.js");
});
