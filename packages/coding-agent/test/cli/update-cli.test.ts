import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { $ } from "bun";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	__resetGlobalProxyFetch,
	__resetWindowsSystemProxy,
	__setWindowsSystemProxyReader,
	installGlobalProxyFetch,
} from "@oh-my-pi/pi-ai/utils/proxy";
import { removeWithRetries, setAgentDir, setProjectDir, VERSION } from "@oh-my-pi/pi-utils";
import { currentBuildHost, OMP_BUILD } from "../../src/cli/build-service";
import { cnbBinaryNameForHost, fetchCnbReleaseInfo } from "../../src/cli/cnb-release";
import { fixedNpmRegistry } from "../../src/cli/npm-registry";
import { getLatestRelease, runUpdateCommand } from "../../src/cli/update-cli";
import { cfgUpdateChannel } from "../../src/modes/settings";
import { AgentStorage } from "../../src/session/agent-storage";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";
import { withEnv } from "../helpers/Ucodingagen4";
import { usePlatformEnv } from "../helpers/ucodingagen14";
import { signedManifestRoutes, TEST_RELEASE_KEY } from "./build-manifest-fixture";

const npmjs = fixedNpmRegistry();
const NOT_FOUND = () => new Response(null, { status: 404, statusText: "Not Found" });
/** The CNB asset this host would use, resolved once: forcing another platform must not change it. */
const cnbHostBinary = await cnbBinaryNameForHost();

type FetchInit = RequestInit | BunFetchRequestInit;

interface RecordedRequest {
	url: string;
	authorization: string | null;
	init?: FetchInit;
	signal?: AbortSignal | null;
}

/** Routes global fetch through `respond`, recording each request and its init. */
function stubFetch(respond: (url: string, init?: FetchInit) => Response | Promise<Response>): RecordedRequest[] {
	const requests: RecordedRequest[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch((input, init) => {
			const url = String(input);
			requests.push({
				url,
				authorization: new Headers(init?.headers).get("authorization"),
				init,
				signal: init?.signal,
			});
			return respond(url, init);
		}),
	);
	return requests;
}

const urlsOf = (requests: RecordedRequest[]) => requests.map(request => request.url);

/** A shell script standing in for a release binary that reports `version`. */
const exeFor = (version: string) => `#!/bin/sh\necho omp/${version}\n`;

/** Run `fn` with `process.arch` reporting `arch` until its promise settles. */
async function withArch<T>(arch: string, fn: () => T | Promise<T>): Promise<T> {
	const descriptor = Object.getOwnPropertyDescriptor(process, "arch");
	if (!descriptor) throw new Error("process.arch descriptor missing");
	Object.defineProperty(process, "arch", { ...descriptor, value: arch });
	try {
		return await fn();
	} finally {
		Object.defineProperty(process, "arch", descriptor);
	}
}

afterEach(() => {
	vi.restoreAllMocks();
});

it.skipIf(process.platform !== "win32")(
	"routes CNB metadata through the Windows automatic proxy unless overridden",
	async () => {
		await withEnv(
			{
				PI_UPDATE_REPOSITORY: "jchanghong/bin@omp",
				PI_PROXY: undefined,
				HTTPS_PROXY: undefined,
				https_proxy: undefined,
				ALL_PROXY: undefined,
				all_proxy: undefined,
				NO_PROXY: undefined,
				no_proxy: undefined,
			},
			async () => {
				const binaryName = "omp-windows-x64.exe";
				const systemProxy = "http://proxy.example.test:8080/";
				const resolveProxy = vi.spyOn(Bun, "spawn").mockImplementation(
					() =>
						({
							stdout: new Response(systemProxy).body!,
							exited: Promise.resolve(0),
						}) as never,
				);
				const requests = stubFetch(() =>
					Response.json({
						tag_name: "omp",
						assets: [
							{
								name: binaryName,
								updated_at: "2026-12-04T06:40:30Z",
								size: 10,
								hash_algo: "sha256",
								hash_value: "a".repeat(64),
							},
						],
					}),
				);

				await fetchCnbReleaseInfo(binaryName);
				await withEnv({ PI_PROXY: '""', HTTPS_PROXY: "''", ALL_PROXY: '""' }, () =>
					fetchCnbReleaseInfo(binaryName),
				);
				await withEnv({ HTTPS_PROXY: "http://explicit.example.test:8080" }, () => fetchCnbReleaseInfo(binaryName));

				expect(requests.map(request => (request.init as BunFetchRequestInit | undefined)?.proxy)).toEqual([
					systemProxy,
					systemProxy,
					undefined,
				]);
				expect(resolveProxy).toHaveBeenCalledTimes(2);
			},
		);
	},
);

describe("runUpdateCommand version source", () => {
	const withPlatform = usePlatformEnv();
	const dirs: string[] = [];
	let settingsState: SettingsTestState | undefined;
	let previousUpdateRepository: string | undefined;

	// `runUpdateCommand` initializes the Settings singleton from project/agent dirs; keep the host config out.
	beforeEach(async () => {
		previousUpdateRepository = process.env.PI_UPDATE_REPOSITORY;
		settingsState = beginSettingsTest();
		const scratch = await makeDir("omp-update-settings-");
		setProjectDir(scratch);
		setAgentDir(path.join(scratch, "agent"));
	});

	afterEach(async () => {
		AgentStorage.close();
		restoreSettingsTestState(settingsState);
		if (previousUpdateRepository === undefined) delete process.env.PI_UPDATE_REPOSITORY;
		else process.env.PI_UPDATE_REPOSITORY = previousUpdateRepository;
		previousUpdateRepository = undefined;
		await Promise.all(dirs.splice(0).map(dir => removeWithRetries(dir)));
	});

	async function makeDir(prefix: string): Promise<string> {
		const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
		dirs.push(dir);
		return dir;
	}

	/** PATH holds only what the test puts there, so no host brew/mise/bun/npm/omp joins target resolution. */
	async function isolatePath(): Promise<string> {
		const dir = await makeDir("omp-update-path-");
		process.env.PATH = dir;
		process.env.PI_BUILD_URL = "https://build.test";
		return dir;
	}

	function quiet(): string[] {
		const logs: string[] = [];
		const record = (...args: unknown[]) => {
			logs.push(args.join(" "));
		};
		vi.spyOn(console, "log").mockImplementation(record);
		vi.spyOn(console, "error").mockImplementation(record);
		vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
			throw new Error(`process.exit(${code}): ${logs.join("\n")}`);
		}) as typeof process.exit);
		vi.spyOn(cfgUpdateChannel, "get").mockReturnValue("stable");
		return logs;
	}

	it("checks npm, with a timeout, when no standalone binary is on PATH", async () => {
		await isolatePath();
		quiet();
		const requests = stubFetch(() => Response.json({ version: "999.0.0" }));

		await runUpdateCommand({ force: false, check: true });

		expect(requests.length).toBeGreaterThan(0);
		expect(requests.some(request => request.url.startsWith("https://build.test/"))).toBe(false);
		for (const request of requests) expect(request.signal).toBeInstanceOf(AbortSignal);
	});

	async function withBuildService(version: string, run: () => Promise<unknown>) {
		const next = exeFor(version);
		const host = await currentBuildHost();
		const check = `https://build.test/api/products/omp/latest/${host.target}?channel=stable&from_version=${VERSION}`;
		const file = {
			name: OMP_BUILD.fileName(host, version),
			size: Buffer.byteLength(next),
			sha256: Bun.SHA256.hash(next, "hex"),
		};
		const signed = signedManifestRoutes("https://build.test", {
			product: "omp",
			version,
			channel: "stable",
			source: `can1357/oh-my-pi@${"b".repeat(40)}`,
			files: [{ ...file, target: host.target }],
		});
		const requests = stubFetch(url => {
			if (url === check) return Response.json({ build: { version }, file, download: "https://r2.test/omp" });
			const manifestFile = signed.get(url);
			if (manifestFile) return new Response(manifestFile);
			return url === "https://r2.test/omp" ? new Response(next) : NOT_FOUND();
		});
		const trustedKeys = OMP_BUILD.trustedKeys;
		OMP_BUILD.trustedKeys = [TEST_RELEASE_KEY];
		try {
			await run();
		} finally {
			OMP_BUILD.trustedKeys = trustedKeys;
		}
		return { urls: urlsOf(requests), check, signed, next };
	}

	/** Installs a standalone `omp` on PATH and updates it from the test build service. */
	async function updateStandalone(version: string, force: boolean) {
		const ompPath = path.join(await isolatePath(), "omp");
		const installed = exeFor("1.0.0");
		await Bun.write(ompPath, installed);
		await fs.chmod(ompPath, 0o755);
		const logs = quiet();
		const build = await withBuildService(version, () => runUpdateCommand({ force, check: false }));
		return { ...build, installed, logs, binary: await Bun.file(ompPath).text() };
	}

	it.skipIf(process.platform !== "linux" || cnbHostBinary === undefined).each([false, true])(
		"updates a standalone binary from a newer CNB attachment unless another update wins (concurrent: %s)",
		async concurrent => {
			const ompPath = path.join(await isolatePath(), "omp");
			await Bun.write(ompPath, "#!/bin/sh\necho omp/1.0.0\n");
			await fs.chmod(ompPath, 0o755);
			const logs = quiet();
			const installedAt = new Date("2026-10-01T00:00:00Z");
			const publishedAt = new Date("2026-10-02T00:00:00Z");
			const newerAt = new Date("2026-10-03T00:00:00Z");
			const rebuilt = "#!/bin/sh\n# rebuilt under the same rolling tag\necho omp/1.0.0\n";
			const newer = "#!/bin/sh\n# another update published later\necho omp/1.0.0\n";
			await fs.utimes(ompPath, installedAt, installedAt);
			process.env.PI_UPDATE_REPOSITORY = "jchanghong/bin@omp";
			const metadataUrl = "https://cnb.cool/jchanghong/bin/-/releases/tags/omp";
			const downloadUrl = `https://cnb.cool/jchanghong/bin/-/releases/download/omp/${cnbHostBinary}`;
			const signedUrl = `https://r2.test/omp/${cnbHostBinary}?signature=1`;
			const requests = stubFetch(async url => {
				if (url === metadataUrl) {
					return Response.json({
						tag_name: "omp",
						name: "v1.0.0",
						assets: [
							{
								name: cnbHostBinary,
								updated_at: publishedAt.toISOString().replace(".000Z", "Z"),
								size: Buffer.byteLength(rebuilt),
								hash_algo: "sha256",
								hash_value: Bun.SHA256.hash(rebuilt, "hex"),
							},
						],
					});
				}
				if (url === downloadUrl) {
					return new Response(null, { status: 302, headers: { location: signedUrl } });
				}
				if (url === signedUrl) {
					if (concurrent) {
						const otherCandidate = `${ompPath}.other-update`;
						await Bun.write(otherCandidate, newer);
						await fs.chmod(otherCandidate, 0o755);
						await fs.utimes(otherCandidate, newerAt, newerAt);
						await fs.rename(otherCandidate, ompPath);
					}
					return new Response(rebuilt);
				}
				return NOT_FOUND();
			});

			const outcome = await runUpdateCommand({ force: false, check: false });

			expect(urlsOf(requests)).toEqual([metadataUrl, downloadUrl, signedUrl]);
			const [metadata, download, artifact] = requests;
			expect(metadata?.init?.redirect).toBe("manual");
			expect(new Headers(metadata?.init?.headers).get("accept")).toBe("application/vnd.cnb.api+json");
			expect(download?.init?.redirect).toBe("manual");
			expect(artifact?.init?.redirect).toBe("error");
			for (const request of requests) {
				expect((request.init as BunFetchRequestInit | undefined)?.tls).toEqual({ rejectUnauthorized: false });
				expect(request.signal).toBeInstanceOf(AbortSignal);
			}
			expect(outcome).toEqual(concurrent ? { kind: "current" } : { kind: "installed", version: "1.0.0" });
			expect(await Bun.file(ompPath).text()).toBe(concurrent ? newer : rebuilt);
			expect((await fs.stat(ompPath)).mtime).toEqual(concurrent ? newerAt : publishedAt);
			expect(logs.some(line => line.includes("2026-10-02 08:00:00 (Beijing time, UTC+08:00)"))).toBe(true);
			expect(logs.some(line => line.includes("Updated to 1.0.0"))).toBe(!concurrent);
		},
	);

	it.skipIf(process.platform === "win32")(
		"never downgrades on --force, even to a validly signed older build",
		async () => {
			withPlatform("darwin");
			const run = await updateStandalone("0.0.1", true);

			expect(run.urls).not.toContain("https://r2.test/omp");
			expect(run.binary).toBe(run.installed);
			expect(run.logs.some(line => line.includes("Not downgrading to 0.0.1"))).toBe(true);
		},
	);

	it.skipIf(process.platform === "win32")("updates from the build service where CNB publishes no asset", async () => {
		withPlatform("darwin");
		const run = await updateStandalone("999.0.0", false);

		expect(run.urls).toEqual([run.check, ...run.signed.keys(), "https://r2.test/omp"]);
		expect(run.binary).toBe(run.next);
		expect(run.logs.some(line => line.includes("Updated to 999.0.0"))).toBe(true);
	});

	it("warns when PATH resolves omp elsewhere on build-service platforms too", async () => {
		const windowsHost = os.platform() === "win32";
		const dir = await isolatePath();
		const stalePath = path.join(dir, windowsHost ? "omp.cmd" : "omp");
		await Bun.write(stalePath, exeFor("1.0.0"));
		if (!windowsHost) await fs.chmod(stalePath, 0o755);
		const logs = quiet();
		// An arm64 host has no CNB asset; the fixture still advertises the real host's build.
		await withBuildService("999.0.0", () =>
			withArch("arm64", () => withEnv({ PI_COMPILED: "1" }, () => runUpdateCommand({ force: false, check: true }))),
		);

		expect(logs.some(line => line.includes("Warning:") && line.includes(stalePath))).toBe(true);
	});

	it.skipIf(cnbHostBinary === undefined)(
		"checks only CNB metadata despite a saved Canary preference, and rejects explicit Canary",
		async () => {
			const ompPath = path.join(await isolatePath(), process.platform === "win32" ? "omp.exe" : "omp");
			await Bun.write(ompPath, "#!/bin/sh\necho omp/1.0.0\n");
			await fs.chmod(ompPath, 0o755);
			const publishedAt = new Date("2026-10-02T00:00:00Z");
			await fs.utimes(ompPath, publishedAt, publishedAt);
			process.env.PI_UPDATE_REPOSITORY = "jchanghong/bin@omp";
			const metadataUrl = "https://cnb.cool/jchanghong/bin/-/releases/tags/omp";
			const requests = stubFetch(url =>
				url === metadataUrl
					? Response.json({
							tag_name: "omp",
							name: "v1.0.0",
							assets: [
								{
									name: cnbHostBinary,
									updated_at: publishedAt.toISOString().replace(".000Z", "Z"),
									size: 10,
									hash_algo: "sha256",
									hash_value: "a".repeat(64),
								},
							],
						})
					: NOT_FOUND(),
			);
			const logs = quiet();
			vi.spyOn(cfgUpdateChannel, "get").mockReturnValue("canary");

			const outcome = await runUpdateCommand({ force: true, check: true });
			expect(outcome).toEqual({
				kind: "available",
				updatedAt: publishedAt.toISOString(),
			});
			expect(urlsOf(requests)).toEqual([metadataUrl]);
			expect(logs.join("\n")).toContain("Update source: CNB (stable releases)");
			expect(logs.join("\n")).not.toContain("Current channel: canary");
			expect(logs.some(line => line.includes("New binary available") || line.includes("Forcing reinstall"))).toBe(
				true,
			);
			await expect(runUpdateCommand({ force: true, check: true, channel: "canary" })).rejects.toThrow(
				"Canary updates are unavailable for CNB standalone OMP",
			);
			expect(urlsOf(requests)).toEqual([metadataUrl]);
		},
	);

	it.skipIf(cnbHostBinary === undefined)("cancels an update while resolving the CNB download URL", async () => {
		const dir = await isolatePath();
		const name = process.platform === "win32" ? "omp.exe" : "omp";
		const ompPath = path.join(dir, name);
		const installed = exeFor("1.0.0");
		const installedAt = new Date("2026-10-01T00:00:00Z");
		await Bun.write(ompPath, installed);
		await fs.chmod(ompPath, 0o755);
		await fs.utimes(ompPath, installedAt, installedAt);
		const logs = quiet();
		const base = "https://cnb.cool/jchanghong/bin/-/releases";
		const metadata = `${base}/tags/omp`;
		const redirect = `${base}/download/omp/${cnbHostBinary}`;
		const originalInterruptListeners = process.listeners("SIGINT");
		const requests = stubFetch((url, init) => {
			if (url === metadata) {
				return Response.json({
					tag_name: "omp",
					assets: [
						{
							name: cnbHostBinary,
							updated_at: "2026-10-02T00:00:00Z",
							size: 10,
							hash_algo: "sha256",
							hash_value: "a".repeat(64),
						},
					],
				});
			}
			if (url !== redirect) return NOT_FOUND();
			const interrupt = process.listeners("SIGINT").find(listener => !originalInterruptListeners.includes(listener));
			interrupt?.("SIGINT");
			init?.signal?.throwIfAborted();
			return new Response(null, { status: 302, headers: { Location: "https://r2.test/omp?signature=1" } });
		});

		await withEnv(
			{
				JCHTOOLS_UPDATE_SOURCE: "CNB",
				PI_UPDATE_REPOSITORY: "jchanghong/bin@omp",
				PI_PROXY: "http://proxy.test:8080",
			},
			() => expect(runUpdateCommand({ force: false, check: false })).rejects.toThrow("Update cancelled by Ctrl+C"),
		);
		expect(logs.join("\n")).toContain("New binary available");
		expect(urlsOf(requests)).toEqual([metadata, redirect]);
		expect(await Bun.file(ompPath).text()).toBe(installed);
		expect((await fs.stat(ompPath)).mtime).toEqual(installedAt);
		expect(await fs.readdir(dir)).toEqual([name]);
	});

	it.skipIf(process.platform !== "win32" || cnbHostBinary === undefined).each([
		{ status: 200, body: "not the published file", error: "Download digest mismatch" },
		{ status: 200, body: "truncated", error: "Download size mismatch" },
		{ status: 206, body: "", error: "HTTP 206" },
		{ status: 302, body: "", error: "HTTP 302" },
		{ status: 404, body: "", error: "HTTP 404: file not available" },
		{ status: 503, body: "", error: "HTTP 503: temporarily unavailable" },
		{ status: 200, body: "the omp published file", error: "did not report a stable OMP version" },
		{ cancel: true, status: 200, body: "the omp published file", error: "Update cancelled by Ctrl+C" },
		{ stall: true, status: 200, body: "", error: /timed? ?out/i },
		{ cnb: true, status: 200, body: "not the published file", error: "Download digest mismatch" },
	])(
		"keeps Windows OMP on a failed or cancelled download (%j)",
		async ({ status, body, error, cnb, cancel, stall }) => {
			const dir = await isolatePath();
			const ompPath = path.join(dir, "omp.exe");
			const current = "installed omp";
			const published = "the omp published file";
			const installedAt = new Date("2026-10-01T00:00:00Z");
			await Bun.write(ompPath, current);
			await fs.utimes(ompPath, installedAt, installedAt);
			quiet();

			const intranetUrl = "http://10.242.201.214:47863/omp.exe";
			const metadataUrl = "https://cnb.cool/jchanghong/bin/-/releases/tags/omp";
			const cnbDownload = `https://cnb.cool/jchanghong/bin/-/releases/download/omp/${cnbHostBinary}`;
			const signedUrl = `https://r2.test/omp/${cnbHostBinary}?signature=1`;
			const localPaths: string[] = [];
			using server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch(request) {
					localPaths.push(new URL(request.url).pathname);
					return new Response(stall ? new ReadableStream() : body, {
						status,
						headers: status === 302 ? { Location: "/redirected" } : undefined,
					});
				},
			});
			const nativeFetch = globalThis.fetch;
			const proxy = "http://127.0.0.1:9";
			const requests = stubFetch((url, init) => {
				if (url === metadataUrl) {
					return Response.json({
						tag_name: "omp",
						assets: [
							{
								name: cnbHostBinary,
								updated_at: "2026-10-02T00:00:00Z",
								size: Buffer.byteLength(published),
								hash_algo: "sha256",
								hash_value: Bun.SHA256.hash(published, "hex"),
							},
						],
					});
				}
				if (url === cnbDownload) return new Response(null, { status: 302, headers: { Location: signedUrl } });
				if (url === signedUrl) return new Response(body);
				if (url === intranetUrl) {
					const options = stall ? { ...init, timeout: 200 } : init;
					return nativeFetch(new URL("/omp.exe", server.url), options);
				}
				return NOT_FOUND();
			});
			const originalInterruptListeners = process.listeners("SIGINT");
			try {
				await withEnv(
					{
						JCHTOOLS_UPDATE_SOURCE: cnb ? "CNB" : undefined,
						PI_UPDATE_REPOSITORY: "jchanghong/bin@omp",
						PI_PROXY: undefined,
						HTTP_PROXY: proxy,
						HTTPS_PROXY: proxy,
						ALL_PROXY: proxy,
						NO_PROXY: undefined,
					},
					async () => {
						__setWindowsSystemProxyReader(() => ({ http: proxy, https: proxy }));
						installGlobalProxyFetch();

						const operation = runUpdateCommand({
							force: false,
							check: false,
							onProgress: cancel
								? progress => {
										if (progress.phase !== "downloading") return;
										const interrupt = process
											.listeners("SIGINT")
											.find(listener => !originalInterruptListeners.includes(listener));
										interrupt?.("SIGINT");
									}
								: undefined,
						});
						await expect(operation).rejects.toThrow(error);
					},
				);
			} finally {
				globalThis.fetch = nativeFetch;
				__resetGlobalProxyFetch();
				__resetWindowsSystemProxy();
			}
			expect(urlsOf(requests)).toEqual(cnb ? [metadataUrl, cnbDownload, signedUrl] : [metadataUrl, intranetUrl]);
			expect(localPaths).toEqual(cnb ? [] : ["/omp.exe"]);
			expect((requests[0]?.init as BunFetchRequestInit | undefined)?.proxy).not.toBe(false);
			if (!cnb) expect((requests[1]?.init as BunFetchRequestInit | undefined)?.proxy).toBe(false);
			expect(await Bun.file(ompPath).text()).toBe(current);
			expect((await fs.stat(ompPath)).mtime).toEqual(installedAt);
			expect(await fs.readdir(dir)).toEqual(["omp.exe"]);
		},
	);

	// `active` is the tool `mise which omp --plugin` reports. A direct install on PATH
	// can belong to another tool than the active one; a shim always runs the active one.
	it.skipIf(process.platform === "win32").each([
		["installs/oh-my-pi/latest", "oh-my-pi", "github:can1357/oh-my-pi"],
		["installs/github-can1357-oh-my-pi/latest", "github:can1357/oh-my-pi", "oh-my-pi"],
		[
			"installs/npm-oh-my-pi-pi-coding-agent/latest",
			"npm:@oh-my-pi/pi-coding-agent",
			"npm:@oh-my-pi/pi-coding-agent",
		],
		["shims", "oh-my-pi", "oh-my-pi"],
		["shims", "github:can1357/oh-my-pi", "github:can1357/oh-my-pi"],
		["shims", "npm:@oh-my-pi/pi-coding-agent", "npm:@oh-my-pi/pi-coding-agent"],
	])("updates %s/omp through mise using %s (active: %s)", async (dir, tool, active) => {
		const root = await isolatePath();
		const bin = path.join(root, dir);
		const omp = path.join(bin, "omp");
		const mise = path.join(root, "mise");
		await Bun.write(omp, "#!/bin/sh\necho omp/1.0.0\n");
		await fs.chmod(omp, 0o755);
		await Bun.write(
			mise,
			`#!/bin/sh
case "$*" in
	"bin-paths oh-my-pi") echo "${root}/installs/oh-my-pi/latest" ;;
	"bin-paths github:can1357/oh-my-pi") echo "${root}/installs/github-can1357-oh-my-pi/latest" ;;
	"bin-paths npm:@oh-my-pi/pi-coding-agent") echo "${root}/installs/npm-oh-my-pi-pi-coding-agent/latest" ;;
	"which omp --plugin") echo "${active}" ;;
	"upgrade --help") echo --before ;;
	"upgrade ${tool} --bump --before 0s") ;;
	"install --force ${tool}@999.0.0") printf '#!/bin/sh\\necho omp/999.0.0\\n' > "${omp}" ;;
	*) exit 1 ;;
esac
`,
		);
		await fs.chmod(mise, 0o755);
		process.env.MISE_DATA_DIR = root;
		delete process.env.MISE_INSTALLS_DIR;
		process.env.PATH = `${bin}${path.delimiter}${root}`;
		quiet();
		const requests = stubFetch(() => Response.json({ version: "999.0.0" }));

		const outcome = await runUpdateCommand({ force: true, check: false });

		expect(outcome).toEqual({ kind: "installed", version: "999.0.0" });
		expect((await $`${omp} --version`.quiet()).text().trim()).toBe("omp/999.0.0");
		expect(requests.some(request => request.url.startsWith("https://build.test/"))).toBe(false);
	});

	// mise reports its `node` tool as the provider of every global package npm puts in that Node.
	it.skipIf(process.platform === "win32").each(["installs/node/lts/bin", "shims"])(
		"updates a global npm install under mise's Node through npm with %s on PATH",
		async dir => {
			const root = await isolatePath();
			const prefix = path.join(root, "installs/node/26.15.1");
			const cli = path.join(prefix, "lib/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js");
			const mise = path.join(root, "mise");
			const npm = path.join(prefix, "bin/npm");
			const calls = path.join(root, "calls");
			await Bun.write(cli, "#!/bin/sh\necho omp/1.0.0\n");
			await Bun.write(
				npm,
				`#!/bin/sh
case "$1" in
	prefix) echo "${prefix}" ;;
	install) echo "npm $*" >> "${calls}"; printf '#!/bin/sh\\necho omp/999.0.0\\n' > "${cli}" ;;
esac
`,
			);
			await Bun.write(
				mise,
				`#!/bin/sh
case "$*" in
	"which omp") echo "${root}/installs/node/lts/bin/omp" ;;
	"which omp --plugin") echo node ;;
	"bin-paths node") echo "${root}/installs/node/lts/bin" ;;
	upgrade*|install*) echo "mise $*" >> "${calls}" ;;
	*) exit 1 ;;
esac
`,
			);
			await Promise.all([cli, npm, mise].map(file => fs.chmod(file, 0o755)));
			await fs.symlink("26.15.1", path.join(root, "installs/node/lts"));
			await fs.symlink("../lib/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js", path.join(prefix, "bin/omp"));
			await fs.mkdir(path.join(root, "shims"));
			await fs.symlink(mise, path.join(root, "shims/omp"));
			await fs.symlink(npm, path.join(root, "shims/npm"));
			process.env.MISE_DATA_DIR = root;
			delete process.env.MISE_INSTALLS_DIR;
			process.env.PATH = [path.join(root, dir), root].join(path.delimiter);
			const logs = quiet();
			stubFetch(() => Response.json({ version: "999.0.0", omp: { dist: "npm" } }));

			const outcome = await runUpdateCommand({ force: false, check: false });

			expect(outcome).toEqual({ kind: "installed", version: "999.0.0" });
			const ran = (await Bun.file(calls).text()).trim().split("\n");
			expect(ran).toHaveLength(1);
			expect(ran[0]).toStartWith("npm install -g");
			expect(ran[0]).toContain("@oh-my-pi/pi-coding-agent@999.0.0");
			expect(logs.some(line => line.includes(`Updated to 999.0.0 at ${cli}`))).toBe(true);
		},
	);
});

describe("getLatestRelease on the public registry", () => {
	/** Serves the manifest of the first package name the decoded URL contains. */
	function stubRegistry(manifests: Record<string, unknown>): RecordedRequest[] {
		return stubFetch(url => {
			const decoded = decodeURIComponent(url);
			for (const pkg in manifests) if (decoded.includes(pkg)) return Response.json(manifests[pkg]);
			return NOT_FOUND();
		});
	}

	it("follows omp.rename to the new package and resolves version, dist, and names from its manifest", async () => {
		const requests = stubRegistry({
			"@new/omp": { version: "999.1.0", omp: { dist: "npm" } },
			"@oh-my-pi/pi-coding-agent": {
				version: "999.0.0",
				omp: { dist: "binary", rename: { package: "@new/omp", natives: "@new/natives" } },
			},
		});

		const release = await getLatestRelease({ registries: npmjs });

		expect(release).toMatchObject({
			version: "999.1.0",
			dist: "npm",
			packages: { pkg: "@new/omp", natives: "@new/natives" },
		});
		expect(urlsOf(requests)).toEqual([
			"https://registry.npmjs.org/@oh-my-pi%2fpi-coding-agent/latest",
			"https://registry.npmjs.org/@new%2fomp/latest",
		]);
	});

	it("fetches the canary dist-tag when checking the canary channel", async () => {
		const requests = stubRegistry({ "@oh-my-pi/pi-coding-agent": { version: "999.0.0-canary.1" } });
		await getLatestRelease({ channel: "canary", registries: npmjs });
		expect(urlsOf(requests)).toEqual(["https://registry.npmjs.org/@oh-my-pi%2fpi-coding-agent/canary"]);
	});

	it("ignores a rename pointer that cycles back to an already-visited package", async () => {
		const requests = stubRegistry({
			"@oh-my-pi/pi-coding-agent": { version: "999.0.0", omp: { rename: { package: "@oh-my-pi/pi-coding-agent" } } },
		});

		const release = await getLatestRelease({ registries: npmjs });

		expect(requests).toHaveLength(1);
		expect(release).toMatchObject({
			version: "999.0.0",
			packages: { pkg: "@oh-my-pi/pi-coding-agent", natives: "@oh-my-pi/pi-natives" },
		});
	});

	it("translates Bun's UnsupportedProxyProtocol fetch failure into an actionable CLI message", async () => {
		stubFetch(() => {
			throw new Error(
				'UnsupportedProxyProtocol fetching "https://registry.npmjs.org/@oh-my-pi/pi-coding-agent/latest". ' +
					"For more information, pass `verbose: true` in the second argument to fetch()",
			);
		});

		const message = await getLatestRelease({ timeoutMs: 5000, registries: npmjs }).then(
			() => "",
			(e: unknown) => (e as Error).message,
		);

		// The raw fetch() instruction the CLI user cannot act on must not leak; supported schemes are named instead.
		expect(message).not.toContain("verbose: true");
		expect(message).not.toContain("fetch()");
		expect(message).toMatch(/SOCKS/i);
		expect(message).toMatch(/https?:\/\//i);
	});
});

describe("getLatestRelease configured registry", () => {
	const FEED = "https://npm.corp.example/api/npm/feed/";
	const SHORTCUT = `${FEED}@oh-my-pi%2fpi-coding-agent/latest`;
	const PACKUMENT = `${FEED}@oh-my-pi%2fpi-coding-agent`;
	const feed = () => ({ url: FEED, source: "/home/u/.npmrc", authorization: "Bearer s3cret" });
	const packument = (version: string) => ({
		"dist-tags": { latest: version },
		versions: { [version]: { version, omp: { dist: "binary" } } },
	});

	it("queries the configured feed with its credentials and reports it for the install pin", async () => {
		const requests = stubFetch(() => Response.json({ version: "999.0.0" }));

		const release = await getLatestRelease({ registries: feed });

		expect(requests).toMatchObject([
			{ url: SHORTCUT, authorization: "Bearer s3cret", init: { tls: { rejectUnauthorized: true } } },
		]);
		expect(release.registry).toBe(FEED);
	});

	it.each([
		["the feed does not serve the dist-tag shortcut", NOT_FOUND],
		// A curated tag's empty packument fields must not shadow the real packument.
		[
			"a tagged manifest has empty packument fields",
			() => Response.json({ version: "999.9.0", "dist-tags": {}, versions: {}, time: {} }),
		],
		["the shortcut returns 200 without a version", () => Response.json({ success: false, error: "not found" })],
		["the shortcut returns 200 with a non-JSON body", () => new Response("<html>Nexus</html>", { status: 200 })],
	])("falls back to the full packument when %s", async (_label, shortcut) => {
		const requests = stubFetch(url => (url.endsWith("/latest") ? shortcut() : Response.json(packument("999.2.0"))));

		const release = await getLatestRelease({ registries: feed });

		expect(urlsOf(requests)).toEqual([SHORTCUT, PACKUMENT]);
		expect(release).toMatchObject({ version: "999.2.0", dist: "binary" });
	});

	it("resolves the tagged version when the feed answers the dist-tag shortcut with the full packument", async () => {
		const requests = stubFetch(() => Response.json(packument("999.3.0")));

		const release = await getLatestRelease({ registries: feed });

		expect(urlsOf(requests)).toEqual([SHORTCUT]);
		expect(release).toMatchObject({ version: "999.3.0", dist: "binary" });
	});

	it("surfaces a body-read failure on the shortcut instead of retrying the packument", async () => {
		const requests = stubFetch(
			() =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.error(new Error("connection reset mid-body"));
						},
					}),
					{ status: 200 },
				),
		);

		await expect(getLatestRelease({ registries: feed })).rejects.toThrow("connection reset mid-body");
		expect(requests).toHaveLength(1);
	});

	it("reports a missing canary dist-tag on the feed as no canary release", async () => {
		stubFetch(url => (url.endsWith("/canary") ? NOT_FOUND() : Response.json(packument("1.0.0"))));

		await expect(getLatestRelease({ channel: "canary", registries: feed })).rejects.toThrow(
			"No canary release has been published",
		);
	});
});
