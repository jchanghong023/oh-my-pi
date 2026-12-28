import * as fs from "node:fs/promises";
import * as path from "node:path";
import { windowsSystemProgram } from "@oh-my-pi/pi-utils/windows-system-program";
import type { Context } from "../helpers/suite";

export const assetName = "omp-windows-x64.exe";
export const publishedAt = "2025-04-03T19:06:07Z";
export const beijingTime = "2025-04-04 03:06:07 (Beijing time, UTC+08:00)";
const oldTime = new Date("2025-04-02T19:06:07Z");
const release = "https://cnb.cool/e2e-fixtures/standalone/-/releases";
export const metadataUrl = `${release}/tags/rolling`;
export const redirectUrl = `${release}/download/rolling/${assetName}`;
export const signedUrl = `https://artifacts.example.test/rolling/${assetName}?fixture=signature`;
export const intranetUrl = "http://10.242.201.214:47863/omp.exe";
export const digest = (bytes: Uint8Array) => new Bun.SHA256().update(bytes).digest("hex");

export function mockRelease(t: Context, bytes?: Uint8Array<ArrayBuffer>, defaultSource = false) {
	const upstream = "https://cnb.cool/jchanghong/bin/-/releases";
	const metadataEndpoint = defaultSource ? `${upstream}/tags/omp` : metadataUrl;
	const downloadEndpoint = defaultSource ? `${upstream}/download/omp/${assetName}` : redirectUrl;
	const proxies: (string | null)[] = [];
	const requests: { url: string; method: string; accept: string | null; redirect: string; proxyDisabled: boolean }[] =
		[];
	const metadata = {
		tag_name: defaultSource ? "omp" : "rolling",
		assets: [
			{
				name: assetName,
				updated_at: publishedAt,
				size: bytes?.length ?? 17,
				hash_algo: "sha256",
				hash_value: bytes ? digest(bytes) : "a".repeat(64),
			},
		],
	};
	let download: (request: Request, server: Bun.Server<undefined>) => Response = () => new Response(bytes);
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		fetch(request, server) {
			const url = request.headers.get("x-fixture-original-url") ?? request.url;
			proxies.push(request.headers.get("x-fixture-proxy-url"));
			requests.push({
				url,
				method: request.headers.get("x-fixture-original-method") ?? request.method,
				accept: request.headers.get("x-fixture-original-accept"),
				redirect: request.headers.get("x-fixture-original-redirect") ?? "unset",
				proxyDisabled: request.headers.get("x-fixture-proxy-disabled") === "true",
			});
			if (url === metadataEndpoint) return Response.json(metadata);
			if (url === downloadEndpoint) return new Response(null, { status: 302, headers: { location: signedUrl } });
			if (url === signedUrl || url === intranetUrl) return download(request, server);
			return new Response("Unexpected request to distribution fixture", { status: 502 });
		},
	});
	t.defer(() => server.stop(true));
	const local = server.url.href;
	const env = {
		OMP_OFFLINE: "0",
		OMP_E2E_DISTRIBUTION_TRANSPORT: local,
		PI_UPDATE_REPOSITORY: defaultSource ? "" : "e2e-fixtures/standalone@rolling",
		PI_PROXY: local,
		HTTP_PROXY: local,
		HTTPS_PROXY: local,
		ALL_PROXY: local,
		NO_PROXY: "127.0.0.1,localhost",
		NPM_CONFIG_REGISTRY: local,
	};
	return {
		local,
		env,
		requests,
		proxies,
		urls: () => requests.map(request => request.url),
		respondWith(response: typeof download) {
			download = response;
		},
	};
}

export function guardedContext(t: Context, env: Record<string, string>): Context {
	const clean = { ...t.env, TERM: "xterm-256color", COLORTERM: "truecolor", ...env };
	return {
		...t,
		env: { ...clean, OMP_E2E_DISTRIBUTION_ENV: JSON.stringify(clean) },
		cliArgs(args) {
			const [bun, ...cli] = t.cliArgs(args);
			return [bun, "--no-env-file", "--preload", path.join(import.meta.dir, "loopback-preload.ts"), ...cli];
		},
	};
}

export function isolatedCli(t: Context, args: string[], env: Record<string, string>) {
	const guarded = guardedContext(t, env);
	return t.run(guarded.cliArgs(args), { env: guarded.env });
}

export function powershell() {
	return windowsSystemProgram("WindowsPowerShell", "v1.0", "powershell.exe");
}

// Both PE images intentionally report the same version. Distinct stdout for
// --fixture-build lets a newly published attachment be identified after swap.
const buildImages = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
foreach ($build in @('installed', 'candidate')) {
    $code = @'
using System;
using System.IO;
using System.Diagnostics;
public static class Fixture_BUILD_LABEL {
    public static int Main(string[] args) {
        string build = "BUILD_LABEL";
        if (args.Length == 1 && args[0] == "--version") {
            bool badAfterSwap = Environment.GetEnvironmentVariable("OMP_E2E_BAD_FINAL_VERSION") == "1"
                && build == "candidate"
                && Path.GetFileName(Environment.GetCommandLineArgs()[0]) == "omp.exe";
            Console.WriteLine(badAfterSwap ? "omp/4.5.7" : "omp/4.5.6");
        } else if (args.Length == 1 && args[0] == "--fixture-build") {
            Console.WriteLine("BUILD_LABEL");
        } else if (args.Length >= 1 && args[0] == "--hold") {
            using (var handle = args.Length == 2 ? File.Open(args[1], FileMode.Open, FileAccess.Read, FileShare.ReadWrite) : null) {
                Console.WriteLine(handle != null ? "fixture holding the target file" : "fixture holding its image");
                Console.ReadLine();
            }
        } else if (args.Length == 2 && args[0] == "browser-relay" && args[1] == "sync") {
            File.WriteAllText(Environment.GetEnvironmentVariable("OMP_E2E_RELAY_CALL"), "BUILD_LABEL");
            string relayProgram = Environment.GetEnvironmentVariable("OMP_E2E_RELAY_PROGRAM");
            if (relayProgram != null) {
                var relayStart = new ProcessStartInfo(relayProgram, Environment.GetEnvironmentVariable("OMP_E2E_RELAY_ARGS"));
                relayStart.UseShellExecute = false;
                relayStart.RedirectStandardError = true;
                using (var relay = Process.Start(relayStart)) {
                    string diagnostics = relay.StandardError.ReadToEnd();
                    relay.WaitForExit();
                    File.WriteAllText(Environment.GetEnvironmentVariable("OMP_E2E_RELAY_DIAGNOSTICS"), diagnostics);
                    Console.Error.Write(diagnostics);
                    return relay.ExitCode;
                }
            }
        } else {
            return 2;
        }
        return 0;
    }
}
'@
    Add-Type -TypeDefinition $code.Replace('BUILD_LABEL', $build) -OutputType ConsoleApplication -OutputAssembly (Join-Path $env:OMP_E2E_IMAGE_DIR "$build.exe")
}
`;

export async function installation(t: Context) {
	if (process.platform !== "win32" || process.arch !== "x64") t.block("需要 Windows x64 来生成和执行 PE 安装夹具");
	const images = path.join(t.dir, "images");
	const installedDir = path.join(t.dir, "bin");
	await fs.mkdir(images);
	await fs.mkdir(installedDir);
	const compiler = path.join(images, "build.ps1");
	await Bun.write(compiler, buildImages);
	const built = await t.run(
		[powershell(), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", compiler],
		{
			env: { OMP_E2E_IMAGE_DIR: images, TEMP: images, TMP: images, PATH: images },
		},
	);
	t.check(built.code === 0, "Windows PowerShell 用系统 C# 编译器生成隔离测试 EXE", built);
	const installed = path.join(installedDir, "omp.exe");
	await fs.copyFile(path.join(images, "installed.exe"), installed);
	await fs.utimes(installed, oldTime, oldTime);
	const candidate = new Uint8Array(await Bun.file(path.join(images, "candidate.exe")).arrayBuffer());
	const original = digest(new Uint8Array(await Bun.file(installed).arrayBuffer()));
	const relayCall = path.join(t.dir, "relay-called.txt");
	// A strictly private PATH: do not let a fallback resolve the daily OMP,
	// package managers, or shell wrappers. Windows probes use absolute paths.
	const env = { PATH: installedDir, PATHEXT: ".EXE", OMP_E2E_RELAY_CALL: relayCall, OMP_E2E_UPDATE_TARGET: installed };
	return {
		installed,
		installedDir,
		candidate,
		original,
		relayCall,
		env,
		async assertOriginal() {
			t.equal(digest(new Uint8Array(await Bun.file(installed).arrayBuffer())), original);
			t.equal((await t.run([installed, "--fixture-build"], { env })).stdout.trim(), "installed");
		},
		async assertNoSwapResidue() {
			t.equal(
				(await fs.readdir(installedDir)).filter(name => /\.(?:new(?:\.exe)?|bak|patch)$/.test(name)),
				[],
			);
		},
	};
}

export async function holdImage(t: Context, executable: string, file?: string) {
	const child = Bun.spawn([executable, "--hold", ...(file ? [file] : [])], {
		cwd: t.cwd,
		env: t.env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
		signal: t.signal,
	});
	t.defer(async () => {
		if (child.exitCode === null) child.kill();
		await child.exited;
	});
	const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
	let ready = "";
	try {
		while (!ready.includes("\n")) {
			const { value, done } = await reader.read();
			if (done) break;
			ready += value;
		}
	} finally {
		reader.releaseLock();
	}
	t.equal(ready.trim(), file ? "fixture holding the target file" : "fixture holding its image");
	return child;
}
