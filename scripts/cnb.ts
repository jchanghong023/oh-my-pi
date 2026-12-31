#!/usr/bin/env bun
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import os from "node:os";
import * as path from "node:path";
import { dlopen, FFIType } from "bun:ffi";
import {
	CNB_ASSET_NAMES,
	CNB_DEFAULT_RELEASE,
	CNB_RELEASE_ARCH,
	CNB_RELEASE_PLATFORMS,
	type CnbAssetName,
} from "../packages/coding-agent/src/cli/cnb-release-contract";

const root = path.resolve(import.meta.dir, "..");
const distro = "Ubuntu-26.04";
const wslSource = "/root/oh-my-pi";
const UPLOAD_TIMEOUT_SECONDS = 1_800;
const CNB_REQUEST_TIMEOUT_MS = 60_000;

type Host = "Windows" | "Linux";
type BunIdentity = { version: string; revision: string };

function withoutToken(): NodeJS.ProcessEnv {
	const env = { ...process.env };
	delete env.CNB_TOKEN;
	return env;
}

function wslCommand(wsl: string, ...args: string[]): string[] {
	return [wsl, "-d", distro, "--exec", ...args];
}

async function safeGit(wsl: string | undefined, host: Host, args: string[]): Promise<string> {
	const env = { ...withoutToken(), GIT_TERMINAL_PROMPT: "0" };
	const git = ["git", "-c", "core.hooksPath=/dev/null"];
	const command =
		host === "Linux"
			? wslCommand(wsl!, "env", "-u", "CNB_TOKEN", "GIT_TERMINAL_PROMPT=0", ...git, "-C", wslSource, ...args)
			: [...git, ...args];
	const proc = Bun.spawn(command, { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
	const [out, code] = await Promise.all([proc.stdout.text(), proc.exited]);
	if (code !== 0)
		throw new Error(
			`${host} git ${args[0]} failed (${code}); check branch, upstream, credentials and fast-forward status. Diagnostic output withheld.`,
		);
	return out.trim();
}

function sourceStatus(wsl: string | undefined, host: Host): Promise<string> {
	return safeGit(wsl, host, ["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"]);
}

async function verifySource(wsl: string | undefined, host: Host, commit: string): Promise<void> {
	if ((await safeGit(wsl, host, ["rev-parse", "HEAD"])) !== commit || (await sourceStatus(wsl, host)))
		throw new Error(`${host} worktree changed during the build; refusing to publish.`);
}

async function prepareHost(wsl: string | undefined, host: Host, pull: boolean): Promise<string> {
	const git = (...args: string[]) => safeGit(wsl, host, args);
	if (await sourceStatus(wsl, host))
		throw new Error(`${host} working tree is dirty; preserve local changes before publishing.`);
	if (pull) {
		await git("pull", "--ff-only");
		if (await sourceStatus(wsl, host)) throw new Error(`${host} source is not clean after Git synchronization.`);
		console.log(`${host} git pull --ff-only completed.`);
	}
	const commit = await git("rev-parse", "HEAD");
	if (!commit) throw new Error(`${host} Git source identity is incomplete.`);
	return commit;
}

async function linuxBun(wsl: string): Promise<BunIdentity> {
	const proc = Bun.spawn(wslCommand(wsl, "bash", "-l", `${wslSource}/scripts/cnb-wsl.sh`, "--bun-identity"), {
		env: withoutToken(),
		stdin: "ignore",
		stdout: "pipe",
		stderr: "inherit",
	});
	const [output, code] = await Promise.all([proc.stdout.text(), proc.exited]);
	if (code !== 0) throw new Error(`WSL Bun identity probe failed (${code}).`);
	const { version, revision } = JSON.parse(output) as BunIdentity;
	if (typeof version !== "string" || !version || typeof revision !== "string" || !revision)
		throw new Error("WSL Bun version or revision is missing.");
	return { version, revision };
}

async function run(command: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
	const proc = Bun.spawn(command, { cwd, env, stdout: "inherit", stderr: "inherit", stdin: "ignore" });
	const code = await proc.exited;
	if (code !== 0) throw new Error(`${path.basename(command[0]!)} failed (${code})`);
}

async function timed<T>(label: string, action: () => Promise<T>): Promise<T> {
	const started = performance.now();
	try {
		return await action();
	} finally {
		console.log(`${label} elapsed: ${((performance.now() - started) / 1000).toFixed(1)}s`);
	}
}

function target(): { repo: string; tag: string; assets: CnbAssetName[] } {
	let repo: string | undefined;
	let tag: string | undefined;
	const assets = new Set<CnbAssetName>();
	const args = process.argv.slice(2);
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--help") {
			console.log(
				`Usage: bun run cnb [--repo owner/repository] [--tag tag] [--asset exact-name]...\n` +
					`Defaults: ${CNB_DEFAULT_RELEASE.repo}, existing tag ${CNB_DEFAULT_RELEASE.tag}, and these four assets:\n  ${CNB_ASSET_NAMES.join("\n  ")}\n` +
					`Only selected hosts are synchronized and built. Linux builds in ${distro} WSL (${wslSource}). ` +
					"Selecting both hosts requires identical Git and Bun identities. Only selected existing attachments are overwritten.",
			);
			process.exit(0);
		}
		const value = args[++i];
		if (!value || value.startsWith("--")) throw new Error(`Missing value for ${arg}.`);
		switch (arg) {
			case "--repo":
				if (repo !== undefined) throw new Error(`Duplicate argument: ${arg}`);
				repo = value;
				break;
			case "--tag":
				if (tag !== undefined) throw new Error(`Duplicate argument: ${arg}`);
				tag = value;
				break;
			case "--asset": {
				const asset = CNB_ASSET_NAMES.find(name => name === value);
				if (!asset) throw new Error(`Unsupported CNB asset: ${value}`);
				assets.add(asset);
				break;
			}
			default:
				throw new Error(`Invalid argument: ${arg}`);
		}
	}
	repo ??= CNB_DEFAULT_RELEASE.repo;
	tag ??= CNB_DEFAULT_RELEASE.tag;
	if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+$/.test(repo) || repo.endsWith(".git"))
		throw new Error("Invalid CNB repository path.");
	if (!/^[A-Za-z0-9][A-Za-z0-9._+/-]*$/.test(tag) || tag.includes("..") || tag.endsWith("/") || tag.includes("//"))
		throw new Error("Invalid release tag.");
	return { repo, tag, assets: assets.size ? [...assets] : [...CNB_ASSET_NAMES] };
}

function cnbResponse(command: string, code: number, out: string): unknown {
	if (code !== 0)
		throw new Error(
			`CNB ${command} failed (${code}); check login, permissions, repository and release. Response withheld to protect credentials.`,
		);
	if (!out.trim()) return null;
	let response: unknown;
	try {
		response = JSON.parse(out);
	} catch {
		throw new Error(`CNB ${command} returned an unrecognized response (withheld).`);
	}
	if (response && typeof response === "object" && "status" in response && "data" in response) {
		if (typeof response.status === "number" && (response.status < 200 || response.status >= 300))
			throw new Error("CNB API returned an error status.");
		return response.data;
	}
	return response;
}

// Invoke the official npm CLI through Node, supplying arguments over stdin. This
// keeps the upload confirmation token out of the OS command line and logs.
async function cnb(args: string[]): Promise<unknown> {
	// Bun.which 找不到命令不代表未安装。先核对发布进程的 PATH 和已有的 Node.js、CNB CLI 安装位置，
	// 优先让当前进程使用已有安装，不要仅凭查找失败就重复安装或重新登录。
	const wrapper = Bun.which("cnb.cmd") ?? Bun.which("cnb");
	const node = Bun.which("node.exe") ?? Bun.which("node");
	if (!wrapper || !node)
		throw new Error("Install Node.js and the official @cnbcool/cnb-cli globally, then run cnb login.");
	const entry = path.join(path.dirname(wrapper), "node_modules", "@cnbcool", "cnb-cli", "bin", "cnb.js");
	try {
		await fs.access(entry);
	} catch {
		throw new Error("Cannot locate the official @cnbcool/cnb-cli npm entry next to cnb.cmd.");
	}
	const bootstrap =
		"const fs=require('fs');const a=JSON.parse(fs.readFileSync(0,'utf8'));process.argv=[process.execPath,a.entry,...a.args];require(a.entry)";
	const proc = Bun.spawn([node, "-e", bootstrap], {
		cwd: root,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
		timeout: CNB_REQUEST_TIMEOUT_MS,
		killSignal: "SIGKILL",
	});
	proc.stdin.write(JSON.stringify({ entry, args }));
	proc.stdin.end();
	const [out, code] = await Promise.all([proc.stdout.text(), proc.exited]);
	if (proc.signalCode === "SIGKILL")
		throw new Error(`CNB ${args[1]} did not complete within ${CNB_REQUEST_TIMEOUT_MS / 1_000}s; response withheld.`);
	return cnbResponse(args[1] ?? "command", code, out);
}

type Release = { id: string; tag_name?: unknown; assets?: unknown };
async function getRelease(repo: string, tag: string, assets: readonly CnbAssetName[]): Promise<Release> {
	const value = await cnb(["releases", "get-release-by-tag", "--repo", repo, "--tag", tag, "--verbose"]);
	if (!value || typeof value !== "object")
		throw new Error("CNB release not found or response invalid; create the release separately first.");
	const release = value as Release;
	if (typeof release.id !== "string" || !release.id || release.tag_name !== tag || !Array.isArray(release.assets))
		throw new Error("CNB release response lacks a valid ID, tag or asset list; refusing to publish.");
	const existingNames = release.assets.map((asset: unknown) =>
		asset && typeof asset === "object" && "name" in asset ? asset.name : undefined,
	);
	const missing = assets.filter(name => existingNames.filter(existing => existing === name).length !== 1);
	if (missing.length)
		throw new Error(
			`Expected one existing CNB attachment for each selected asset. Missing or ambiguous: ${missing.join(", ")}.`,
		);
	return release;
}

type Artifact = { file: string; name: CnbAssetName; size: number };
type Upload = { url: URL; token: string; assetPath: string };

async function prepareUpload(repo: string, release: Release, { name, size }: Artifact): Promise<Upload> {
	const result = await cnb([
		"releases",
		"post-release-asset-upload-url",
		"--repo",
		repo,
		"--release-id",
		release.id,
		"--asset-name",
		name,
		"--size",
		String(size),
		"--overwrite",
		"--verbose",
	]);
	if (!result || typeof result !== "object") throw new Error(`CNB upload initialization failed for ${name}.`);
	const { upload_url: uploadUrl, verify_url: verifyUrl } = result as { upload_url?: unknown; verify_url?: unknown };
	if (typeof uploadUrl !== "string" || typeof verifyUrl !== "string")
		throw new Error(`CNB upload response incomplete for ${name}.`);
	let url: URL, verify: URL;
	try {
		url = new URL(uploadUrl);
		verify = new URL(verifyUrl, "https://api.cnb.cool");
	} catch {
		throw new Error("CNB returned invalid upload URLs.");
	}
	if (url.protocol !== "https:" || verify.protocol !== "https:" || verify.hostname !== "api.cnb.cool")
		throw new Error(`CNB returned unsafe upload URLs for ${name}.`);
	const prefix = `/${repo}/-/releases/${release.id}/asset-upload-confirmation/`;
	if (!verify.pathname.startsWith(prefix)) throw new Error("CNB returned an unexpected confirmation path.");
	const remainder = verify.pathname.slice(prefix.length);
	const split = remainder.indexOf("/");
	if (split <= 0 || split === remainder.length - 1) throw new Error("CNB returned an incomplete confirmation path.");
	try {
		const token = decodeURIComponent(remainder.slice(0, split));
		const assetPath = remainder
			.slice(split + 1)
			.split("/")
			.map(decodeURIComponent)
			.join("/");
		return { url, token, assetPath };
	} catch {
		throw new Error(`CNB returned an invalid confirmation path for ${name}.`);
	}
}

async function upload(
	repo: string,
	release: Release,
	{ file, name }: Artifact,
	{ url, token, assetPath }: Upload,
): Promise<void> {
	const started = performance.now();
	// Disable curlrc (including trace files) before supplying the signed URL on stdin.
	const escape = (value: string) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
	const curl = Bun.which("curl.exe");
	if (!curl) throw new Error("curl.exe is required.");
	const proc = Bun.spawn([curl, "--disable", "--config", "-"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
	proc.stdin.write(
		`silent\nshow-error\nfail\nproto = "=https"\nmax-time = ${UPLOAD_TIMEOUT_SECONDS}\nurl = ${escape(url.href)}\nupload-file = ${escape(file)}\n`,
	);
	proc.stdin.end();
	const code = await proc.exited;
	if (code === 28) throw new Error(`Upload timed out for ${name} after ${UPLOAD_TIMEOUT_SECONDS}s.`);
	if (code !== 0) throw new Error(`curl upload failed for ${name} (${code}); response withheld.`);
	await cnb([
		"releases",
		"post-release-asset-upload-confirmation",
		"--repo",
		repo,
		"--release-id",
		release.id,
		"--upload-token",
		token,
		"--asset-path",
		assetPath,
		"--verbose",
	]);
	console.log(`Confirmed ${name}; upload elapsed: ${((performance.now() - started) / 1000).toFixed(1)}s`);
}

function acquirePublicationLock(file: string): () => void {
	// The coordinator cannot load the addon from the checkout it is rebuilding.
	// An exclusive Windows file handle releases automatically when its owner exits.
	const kernel32 = dlopen("kernel32.dll", {
		CreateFileW: {
			args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr],
			returns: FFIType.i64,
		},
		CloseHandle: { args: [FFIType.i64], returns: FFIType.i32 },
		GetLastError: { args: [], returns: FFIType.u32 },
	});
	const filename = Buffer.from(`${path.toNamespacedPath(file)}\0`, "utf16le");
	const genericReadWrite = 0xc0000000;
	const openAlways = 4;
	const fileAttributeNormal = 0x80;
	const handle = kernel32.symbols.CreateFileW(
		filename,
		genericReadWrite,
		0,
		null,
		openAlways,
		fileAttributeNormal,
		null,
	);
	if (handle === -1n) {
		const code = kernel32.symbols.GetLastError();
		kernel32.close();
		const sharingViolation = 32;
		if (code === sharingViolation) throw new Error("CNB publication is already running for this worktree.");
		throw new Error(`Could not acquire the CNB publication lock at ${file} (Windows error ${code}).`);
	}
	return () => {
		kernel32.symbols.CloseHandle(handle);
		kernel32.close();
	};
}

async function main(): Promise<void> {
	const started = performance.now();
	const { repo, tag, assets } = target();
	if (process.platform !== "win32" || process.arch !== CNB_RELEASE_ARCH)
		throw new Error("CNB distribution requires a Windows x64 coordinator.");
	const { win32, linux: linuxPlatform } = CNB_RELEASE_PLATFORMS;
	const windowsAssets = assets.filter(name => name === win32.binary || name === win32.sdk);
	const linuxAssets = assets.filter(name => name === linuxPlatform.binary || name === linuxPlatform.sdk);
	const wsl = linuxAssets.length ? (Bun.which("wsl.exe") ?? undefined) : undefined;
	if (linuxAssets.length && !wsl) throw new Error("WSL is required for the Linux assets.");
	const worktree = await fs.realpath(root);
	const cache = path.join(
		process.env.LOCALAPPDATA ?? os.tmpdir(),
		"omp-cnb",
		createHash("sha256").update(worktree.toLowerCase()).digest("hex").slice(0, 16),
	);
	await fs.mkdir(cache, { recursive: true });
	const gitDir = await safeGit(wsl, "Windows", ["rev-parse", "--absolute-git-dir"]);
	const releasePublicationLock = acquirePublicationLock(path.join(gitDir, "omp-cnb-publish.lock"));
	let releaseLegacyLock: (() => void) | undefined;
	let releaseWslLock: (() => void) | undefined;
	let temp: string | undefined;
	try {
		// Reserve the legacy mkdir path as a file. A running older publisher
		// holds a directory there, and older scripts refuse the reserved path.
		releaseLegacyLock = acquirePublicationLock(path.join(cache, "lock"));
		if (wsl) {
			// WSL distributions belong to the Windows user, not the checkout.
			// Use the OS profile even when shells override LOCALAPPDATA or HOME.
			const shared = path.join(os.userInfo().homedir, ".cache", "omp-cnb");
			await fs.mkdir(shared, { recursive: true });
			releaseWslLock = acquirePublicationLock(path.join(shared, `${distro}.lock`));
		}
		// Linux-only publication still runs this script from the Windows checkout.
		// Check it without pulling or building Windows assets.
		const coordinatorOnly = windowsAssets.length ? undefined : await prepareHost(wsl, "Windows", false);
		const [windows, linux] = await timed("Git synchronization", () =>
			Promise.allSettled([
				windowsAssets.length ? prepareHost(wsl, "Windows", true) : undefined,
				wsl ? prepareHost(wsl, "Linux", true) : undefined,
			]),
		);
		if (windows.status === "rejected") throw windows.reason;
		if (linux.status === "rejected") throw linux.reason;
		const commit = (windows.value ?? linux.value)!;
		const remoteBun = windows.value && wsl ? await linuxBun(wsl) : undefined;
		if (remoteBun) {
			if (windows.value !== linux.value)
				throw new Error("Windows and WSL Git identities differ; synchronize them through Git before publishing.");
			if (Bun.version !== remoteBun.version || Bun.revision !== remoteBun.revision)
				throw new Error("Windows and WSL Bun version and revision must match before building both hosts.");
		}
		const release = await getRelease(repo, tag, assets);
		temp = await fs.mkdtemp(path.join(os.tmpdir(), "omp-cnb-"));
		const stage = temp;
		const builds: Promise<void>[] = [];
		if (windowsAssets.length) {
			builds.push(
				run(
					[process.execPath, "scripts/cnb-build.ts", stage, commit, Bun.version, Bun.revision, ...windowsAssets],
					root,
					withoutToken(),
				),
			);
		}
		if (wsl) {
			builds.push(
				run(
					wslCommand(
						wsl,
						"bash",
						"-l",
						`${wslSource}/scripts/cnb-wsl.sh`,
						stage,
						commit,
						remoteBun?.version ?? "-",
						remoteBun?.revision ?? "-",
						...linuxAssets,
					),
					root,
					withoutToken(),
				),
			);
		}
		const outcomes = await Promise.allSettled(builds);
		const failure = outcomes.find((result): result is PromiseRejectedResult => result.status === "rejected");
		if (failure) throw failure.reason;
		const artifacts = await Promise.all(
			assets.map(async name => {
				const file = path.join(stage, name);
				const stat = await fs.stat(file);
				if (!stat.isFile() || stat.size === 0) throw new Error(`Missing or empty upload staging file: ${name}`);
				return { file, name, size: stat.size };
			}),
		);
		const prepared = await Promise.allSettled(artifacts.map(artifact => prepareUpload(repo, release, artifact)));
		const ready = prepared.map(result => {
			if (result.status === "rejected") throw result.reason;
			return result.value;
		});
		const checks = await Promise.allSettled([
			verifySource(wsl, "Windows", (windows.value ?? coordinatorOnly)!),
			wsl ? verifySource(wsl, "Linux", commit) : undefined,
		]);
		for (const check of checks) {
			if (check.status === "rejected") throw check.reason;
		}
		console.log(`Publishing ${repo} tag ${tag}, source commit ${commit}; overwriting selected attachments.`);
		const uploads = await Promise.allSettled(
			artifacts.map((artifact, index) => upload(repo, release, artifact, ready[index]!)),
		);
		const confirmed = assets.filter((_, index) => uploads[index]!.status === "fulfilled");
		const unconfirmed = assets.filter((_, index) => uploads[index]!.status === "rejected");
		console.log(`Confirmed CNB assets: ${confirmed.join(", ") || "none"}.`);
		if (unconfirmed.length) console.error(`Unconfirmed CNB assets: ${unconfirmed.join(", ")}.`);
		const uploadFailure = uploads.find((result): result is PromiseRejectedResult => result.status === "rejected");
		if (uploadFailure) throw uploadFailure.reason;
	} finally {
		console.log(`CNB total elapsed: ${((performance.now() - started) / 1000).toFixed(1)}s`);
		try {
			if (temp) await fs.rm(temp, { recursive: true, force: true });
		} finally {
			releaseWslLock?.();
			releaseLegacyLock?.();
			releasePublicationLock();
		}
	}
}

if (import.meta.main) {
	main().catch(error => {
		console.error(error instanceof Error ? error.message : "CNB distribution failed.");
		process.exitCode = 1;
	});
}
