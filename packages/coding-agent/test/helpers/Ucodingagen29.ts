import { afterEach, beforeEach, spyOn } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { __saveDirsForTests, getConfigRootDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

export function useMcpConfigFixture() {
	let root: TempDir;
	let originalHome: string | undefined;
	let originalAgentDir: string | undefined;
	let restoreHome: () => void;
	const dirs = { project: "", agent: "" };
	const fallbackAgentDir = path.join(getConfigRootDir(), "agent");
	beforeEach(async () => {
		root = await TempDir.create("omp-mcp-config-");
		dirs.project = root.join("project");
		dirs.agent = root.join("agent");
		originalHome = process.env.HOME;
		originalAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.HOME = root.path();
		const home = spyOn(os, "homedir").mockReturnValue(root.path());
		restoreHome = () => home.mockRestore();
		setAgentDir(dirs.agent);
		clearFsCache();
	});
	afterEach(async () => {
		restoreHome();
		clearFsCache();
		setAgentDir(originalAgentDir ?? fallbackAgentDir);
		if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		await root.remove();
	});
	return dirs;
}

export async function runGit(cwd: string, ...args: string[]): Promise<string> {
	const env = { ...process.env, HOME: cwd, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
	const proc = Bun.spawn(["git", "-C", cwd, ...args], { env, stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (code !== 0) throw new Error(`git ${args.join(" ")} failed (${code}): ${err}`);
	return out.trim();
}

export async function initGitWithCommit(dir: string): Promise<void> {
	await runGit(dir, "init", "-q", "-b", "main");
	await Bun.write(path.join(dir, "a.txt"), "one\n");
	await runGit(dir, "add", "a.txt");
	await runGit(dir, "config", "user.email", "test@example.com");
	await runGit(dir, "config", "user.name", "Test");
	await runGit(dir, "commit", "-q", "-m", "seed");
}

export function headlessArgs(argv: string[], sessionDir: string) {
	return {
		...parseArgs(argv),
		noExtensions: true,
		noSkills: true,
		noRules: true,
		noTools: true,
		noLsp: true,
		sessionDir,
	};
}

const xdgPaths = ["XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"];

export function isolatedCliEnv(home: string, ...extraUnset: string[]): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: "1" };
	for (const key of [
		"PI_CODING_AGENT_DIR",
		"PI_CONFIG_DIR",
		"OMP_PROFILE",
		"PI_PROFILE",
		...xdgPaths,
		...extraUnset,
	]) {
		delete env[key];
	}
	return env;
}

export function useStatsSandbox(close: () => void, ...extraUnset: string[]): void {
	const keys = [
		...xdgPaths.filter(key => key !== "XDG_CONFIG_HOME"),
		"PI_CONFIG_DIR",
		"OMP_CONFIG_ROOT",
		"OMP_OFFLINE",
		...extraUnset,
	];
	let temp: TempDir | undefined;
	let restoreDirs: (() => void) | undefined;
	let previousEnv: Array<[string, string | undefined]> = [];
	beforeEach(() => {
		restoreDirs = __saveDirsForTests();
		previousEnv = keys.map(key => [key, process.env[key]]);
		close();
		temp = TempDir.createSync("omp-stats-sandbox-");
		for (const key of keys) delete process.env[key];

		// Workers inherit these paths. TEMP may be on another Windows drive,
		// which cannot be expressed by the home-relative PI_CONFIG_DIR.
		process.env.OMP_CONFIG_ROOT = temp.join("config");
		setAgentDir(temp.join("config", "agent"));
	});
	afterEach(() => {
		try {
			close();
		} finally {
			for (const [key, value] of previousEnv) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			restoreDirs?.();
			restoreDirs = undefined;
			previousEnv = [];
			const dir = temp;
			temp = undefined;
			dir?.removeSync();
		}
	});
}
