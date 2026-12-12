import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { embedTermDrawNative } from "../scripts/embed-termdraw-native";

test.skipIf(process.platform !== "linux")(
	"an offline standalone OpenTUI load maps the embedded library from the addon cache",
	async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-opentui-probe-"));
		try {
			const entrypoint = path.join(import.meta.dir, "termdraw-native-probe.ts");
			const outfile = path.join(dir, "probe");
			const build = await Bun.build({
				entrypoints: [entrypoint],
				files: {
					[entrypoint]: `
import { readFileSync } from "node:fs";
if (process.argv.includes("--open")) {
	const { resolveRenderLib } = await import("@opentui/core");
	resolveRenderLib();
	console.log(readFileSync("/proc/self/maps", "utf8").split("\\n").filter(line => line.endsWith("/libopentui.so")).join("\\n"));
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

			const configRoot = path.join(dir, "config");
			const addonCache = path.join(configRoot, "profiles", "probe", "natives", "termdraw");
			async function runProbe(args: string[]): Promise<string> {
				const proc = Bun.spawn([outfile, ...args], {
					cwd: dir,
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
				const [stdout, stderr, exitCode] = await Promise.all([
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
					proc.exited,
				]);
				expect(exitCode, stderr).toBe(0);
				return stdout;
			}

			await runProbe([]);
			await expect(fs.stat(addonCache)).rejects.toMatchObject({ code: "ENOENT" });

			const mappings = await Promise.all([runProbe(["--open"]), runProbe(["--open"])]);
			const versions = await fs.readdir(addonCache);
			expect(versions).toHaveLength(1);
			const cachedLibrary = path.join(addonCache, versions[0]!, "libopentui.so");
			for (const mapping of mappings) expect(mapping).toContain(cachedLibrary);
			expect(await fs.readdir(path.dirname(cachedLibrary))).toEqual(["libopentui.so"]);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	},
	30_000,
);
