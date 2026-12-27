import { expect, it } from "bun:test";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

async function runCli(
	config: TempDir,
	connected: boolean,
	ready: boolean,
	args = ready ? ["config", "set", "collab.autoStart", "control"] : ["--mode", "json", "--no-session", "probe"],
) {
	const child = Bun.spawn(
		[
			process.execPath,
			"--preload",
			path.join(import.meta.dir, "fixtures/cli-startup-logs-preload.ts"),
			path.join(import.meta.dir, "../src/cli.ts"),
			...args,
		],
		{
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			env: {
				...process.env,
				OMP_CONFIG_ROOT: config.path(),
				OMP_LOG_LEVEL: "debug",
				OMP_OFFLINE: "0",
				OMP_PROFILE: undefined,
				PI_PROFILE: undefined,
				PI_CONFIG_FILES: undefined,
				STARTUP_TEST_SECRET: "private-env-secret",
				STARTUP_TEST_OTHER: "unlisted-environment-value",
				OMP_TEST_CONNECTED: connected ? "1" : undefined,
				OMP_TEST_READY: ready ? "1" : undefined,
			},
			timeout: 10_000,
		},
	);
	const [status, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { status, stdout, stderr };
}

it.each([false, true])("reports CLI startup failures only on stderr, connected=%s", async connected => {
	using config = TempDir.createSync("omp-cli-startup-logs-");
	const { status, stdout, stderr } = await runCli(config, connected, false);
	expect(status, stderr).toBe(1);
	expect(stdout).toBe("");
	expect(stderr.match(/Recoverable startup probe/g)).toHaveLength(1);
	expect(stderr.match(/\[Fatal Error\]/g)).toHaveLength(1);
	expect(stderr).toContain("Startup phase: settings and credentials");
	expect(stderr).toContain("Could not initialize using [REDACTED]");
	expect(stderr).toContain("Caused by: Error: Could not open database: password=[REDACTED]");
	expect(stderr).toContain("path: /config/settings.sqlite");
	expect(stderr).toContain("Related: Error: Could not parse [request content omitted]");
	expect(stderr).toContain("cli-startup-logs-preload.ts:");
	for (const context of ["Version:", "Platform:", "Working directory:", "PI_DEBUG_STARTUP=1"]) {
		expect(stderr).toContain(context);
	}
	expect(stderr).not.toMatch(
		/startup (debug|info|warn) probe|daemon batch|private-|unlisted-environment-value|secret-(user|pass|query)|ignored second line/,
	);
	expect(existsSync(path.join(config.path(), "logs"))).toBe(false);
});

it("reports a missing config overlay as a startup failure, with JSON stdout empty", async () => {
	using config = TempDir.createSync("omp-cli-startup-config-");
	const { status, stdout, stderr } = await runCli(config, true, true, [
		"config",
		"list",
		"--json",
		"--config",
		config.join("missing.yml"),
	]);
	expect(status, stderr).toBe(1);
	expect(stdout).toBe("");
	expect(stderr.match(/\[Fatal Error\]/g)).toHaveLength(1);
	for (const context of [
		"Config overlay not found",
		"Startup phase: loading configuration",
		"Version:",
		"Platform:",
		"Working directory:",
		"PI_DEBUG_STARTUP=1",
	]) {
		expect(stderr).toContain(context);
	}
	expect(stderr).not.toContain("daemon batch");
});

it.each([
	{ flag: "--cwd", code: 1, reason: "Cannot change working directory" },
	{ flag: "--max-context", code: 2, reason: "--max-context requires a positive integer token limit" },
])("reports a launch option failure only on stderr: $flag", async ({ flag, code, reason }) => {
	using config = TempDir.createSync("omp-cli-startup-options-");
	const value = flag === "--cwd" ? config.join("missing-project") : "0";
	const { status, stdout, stderr } = await runCli(config, true, false, ["--prepaint", "force", flag, value]);
	expect(status, stderr).toBe(code);
	expect(stdout).toBe("");
	expect(stderr.match(/\[Fatal Error\]/g)).toHaveLength(1);
	expect(stderr).toContain(reason);
	expect(stderr).toContain("Startup phase:");
	expect(stderr).not.toContain("daemon batch");
	if (code === 2) expect(stderr).toContain("Run `omp --help`");
});

it.each([false, true])(
	"exits after a noninteractive command without waiting for log storage, connected=%s",
	async connected => {
		using config = TempDir.createSync("omp-cli-runtime-logs-");
		const { status, stdout, stderr } = await runCli(config, connected, true);
		expect(status, stderr).toBe(0);
		expect(stdout).toContain("Set collab.autoStart = control");
		expect(stdout).not.toContain("runtime readiness probe");
		expect(stderr.includes("runtime readiness probe")).toBe(connected);
		expect(stderr).not.toContain("configuration initialization probe");
		expect(existsSync(path.join(config.path(), "logs"))).toBe(false);
	},
);
