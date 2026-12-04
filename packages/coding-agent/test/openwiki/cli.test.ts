import { expect, it } from "bun:test";
import { mkdir, readdir, realpath } from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { TempDir } from "@oh-my-pi/pi-utils";
import { commitFiles, git, initRepo } from "../helpers/tcodingagen38";
import { isolatedCliEnv } from "../helpers/Ucodingagen29";

const cliEntry = path.resolve(import.meta.dir, "../../src/cli.ts");
const deadProxy = "http://127.0.0.1:9";
const platformEnv = new Set(["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "HOME", "USERPROFILE", "NO_COLOR"]);

async function runOpenWiki(home: string, cwd: string, ...args: string[]): Promise<string> {
	// Inherit only what the OS needs to find and launch Git, not provider credentials.
	const env = isolatedCliEnv(home, ...Object.keys(process.env).filter(key => !platformEnv.has(key.toUpperCase())));
	const proc = Bun.spawn([process.execPath, "--no-env-file", "--no-install", cliEntry, "openwiki", ...args], {
		cwd,
		env: {
			...env,
			APPDATA: home,
			LOCALAPPDATA: home,
			TMPDIR: home,
			TEMP: home,
			TMP: home,
			GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"),
			GIT_CONFIG_NOSYSTEM: "1",
			HTTP_PROXY: deadProxy,
			HTTPS_PROXY: deadProxy,
			PI_TEST_RUNTIME: "1",
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		signal: AbortSignal.timeout(15_000),
	});
	const [code, stdout, stderr] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()]);
	expect(code, `${stdout}\n${stderr}`).toBe(0);
	return stdout;
}

async function repositoryFixture(temp: TempDir) {
	const home = temp.join("home");
	const project = temp.join("project");
	await Promise.all([mkdir(home), mkdir(project)]);
	const root = await realpath(project);
	await initRepo(root);
	return { home, root };
}

/** Capture file contents and directory entries, including Git and profile state. */
async function snapshot(root: string): Promise<Record<string, string | null>> {
	const result: Record<string, string | null> = {};
	for (const name of await readdir(root, { recursive: true, withFileTypes: true })) {
		const file = path.join(name.parentPath, name.name);
		result[path.relative(root, file)] = name.isDirectory()
			? null
			: Bun.CryptoHasher.hash("sha256", await Bun.file(file).arrayBuffer(), "hex");
	}
	return result;
}

/** Resolve the entry page's external resources as an ordinary static host would. */
async function readStaticPage(output: string): Promise<void> {
	const urls: string[] = [];
	let isStatic = false;
	const index = pathToFileURL(path.join(output, "index.html"));
	await new HTMLRewriter()
		.on("html", {
			element: element => {
				isStatic = element.getAttribute("data-static-export") === "true";
			},
		})
		.on("script[src]", {
			element: element => {
				urls.push(element.getAttribute("src")!);
			},
		})
		.on('link[rel="stylesheet"][href]', {
			element: element => {
				urls.push(element.getAttribute("href")!);
			},
		})
		.transform(new Response(Bun.file(index)))
		.arrayBuffer();
	expect(isStatic).toBe(true);
	expect(urls).toContain("./client.js");
	expect(urls).toContain("./styles.css");
	const base = new URL("./", index);
	for (const source of urls) {
		const url = new URL(source, index);
		expect(url.href).toStartWith(base.href);
		expect((await Bun.file(url).arrayBuffer()).byteLength, source).toBeGreaterThan(0);
	}
}

it("previews repository changes without credentials or writing project, profile, or telemetry files", async () => {
	using temp = TempDir.createSync("@omp-openwiki-preview-");
	const { home, root } = await repositoryFixture(temp);
	await commitFiles(root, {
		"src/changed.ts": "export const revision = 1;\n",
		"src/unchanged.ts": "export const label = 'fixture';\n",
		"openwiki/guide.md": "# Existing guide\n\nAn existing local page.\n",
	});
	const baseline = (await git(root, ["rev-parse", "HEAD"])).trim();
	await commitFiles(root, { "src/changed.ts": "export const revision = 2;\n" }, "change one source file");
	await Bun.write(
		path.join(root, "openwiki", ".last-update.json"),
		JSON.stringify({ updatedAt: "2026-01-01T00:00:00Z", command: "init", model: "fixture/old", gitHead: baseline }),
	);
	const profile = path.join(home, ".omp");
	await Bun.write(
		path.join(profile, "agent", "config.yml"),
		"modelRoles:\n  default: fixture/wiki-page\n  plan: fixture/wiki-plan\n",
	);
	const telemetry = temp.join("telemetry.json");
	const before = await Promise.all([snapshot(root), snapshot(profile)]);

	const stdout = await runOpenWiki(
		home,
		path.join(root, "src"),
		"code",
		"--update",
		"--dry-run",
		"--telemetry-file",
		telemetry,
	);

	expect(stdout).toContain(`Repository: ${root}`);
	expect(stdout).toContain("fixture/wiki-page");
	expect(stdout).toContain("fixture/wiki-plan");
	const candidates = stdout.match(/Source snapshot candidates[^\n]*:\r?\n((?:  [^\n]*\n)+)/)?.[1];
	expect(candidates).toContain('"src/changed.ts"');
	expect(candidates).toContain('"src/unchanged.ts"');
	const changes = stdout.match(/Changed paths since completed run ([a-f0-9]+):\r?\n((?:  [^\n]*\n)+)/);
	expect(changes?.[1]).toBe(baseline);
	expect(changes?.[2].trim()).toBe('"src/changed.ts"');
	expect(await Promise.all([snapshot(root), snapshot(profile)])).toEqual(before);
	expect(await Bun.file(telemetry).exists()).toBe(false);
}, 20_000);

it("exports an existing wiki as a self-contained site without credentials", async () => {
	using temp = TempDir.createSync("@omp-openwiki-export-");
	const { home, root } = await repositoryFixture(temp);
	const setup = "# Setup\n\nStart the fixture service.\n";
	const overview = "# Project overview\n\nRead the [setup guide](guides/setup.md) before starting.\n";
	await Bun.write(path.join(root, "openwiki", "overview.md"), overview);
	await Bun.write(path.join(root, "openwiki", "guides", "setup.md"), setup);
	const output = temp.join("site");

	await runOpenWiki(home, root, "visualize", "--export", output);

	await readStaticPage(output);
	const graph = await Bun.file(path.join(output, "graph.json")).json();
	expect(graph.nodes).toMatchObject([
		{ id: "guides/setup", title: "Setup", body: setup },
		{ id: "overview", title: "Project overview", body: overview },
	]);
	expect(graph.edges).toEqual([{ source: "overview", target: "guides/setup" }]);
}, 20_000);
