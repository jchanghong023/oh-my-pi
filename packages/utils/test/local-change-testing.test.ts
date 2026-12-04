import { expect, it } from "bun:test";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { scripts } from "../../../package.json";
import { TempDir } from "../src/temp";

interface Repository {
	cwd: string;
	env: NodeJS.ProcessEnv;
	base: string;
	git: (...args: string[]) => string;
}

async function withRepository(run: (fixture: Repository) => Promise<void>) {
	await using dir = await TempDir.create("@omp-test-changed-");
	const cwd = dir.absolute();
	const gitConfig = dir.join("empty.gitconfig");
	const env = {
		PATH: process.env.PATH,
		PATHEXT: process.env.PATHEXT,
		ComSpec: process.env.ComSpec,
		SystemRoot: process.env.SystemRoot,
		HOME: cwd,
		USERPROFILE: cwd,
		TMPDIR: cwd,
		TMP: cwd,
		TEMP: cwd,
		XDG_CONFIG_HOME: cwd,
		PI_TEST_RUNTIME: "0",
		GIT_CONFIG_GLOBAL: gitConfig,
		GIT_CONFIG_NOSYSTEM: "1",
	};
	await Bun.write(gitConfig, "");
	function git(...args: string[]): string {
		const child = Bun.spawnSync(["git", "-c", "user.name=Probe", "-c", "user.email=probe@example.invalid", ...args], {
			cwd,
			env,
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(child.exitCode, child.stderr.toString()).toBe(0);
		return child.stdout.toString().trim();
	}
	git("init", "-q", "--template=", "--object-format=sha1");
	await Bun.write(dir.join("dependency.ts"), 'export const value = "before";\n');
	await Bun.write(
		dir.join("unaffected.test.ts"),
		`import { test } from "bun:test";
test("forwarded pattern with spaces", () => { throw new Error("unchanged test was selected"); });
`,
	);
	await Bun.write(
		dir.join("probe.test.ts"),
		`import { test } from "bun:test";
import { value } from "./dependency";
test("forwarded pattern with spaces", async () => {
  if (value !== "after") throw new Error("probe did not see the updated dependency");
  await Bun.write("runner-started", "yes");
  const child = Bun.spawnSync([process.execPath, "-e", 'process.exit(process.env.PI_TEST_RUNTIME === "1" ? 0 : 1)']);
  if (child.exitCode !== 0) throw new Error("child did not inherit the test runtime marker");
});
test("unselected trap", () => { throw new Error("name filter did not reach Bun"); });
`,
	);
	git("add", "dependency.ts", "probe.test.ts", "unaffected.test.ts");
	git("commit", "-qm", "base");
	const base = git("rev-parse", "HEAD");
	await Bun.write(dir.join("dependency.ts"), 'export const value = "after";\n');
	git("add", "dependency.ts");
	git("commit", "-qm", "update the probe dependency");
	await run({ cwd, env, base, git });
}

async function runChanged(cwd: string, env: NodeJS.ProcessEnv, upstreamBaseline: string) {
	// Use the real manifest script in the fixture repo, never select this checkout's tests.
	await Bun.write(
		path.join(cwd, "package.json"),
		JSON.stringify({ upstreamBaseline, scripts: { "test:changed": scripts["test:changed"] } }),
	);
	const proc = Bun.spawn(
		[process.execPath, "run", "test:changed", "--parallel=1", "--test-name-pattern", "forwarded pattern with spaces"],
		{ cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
	);
	const [exitCode, stdout, stderr] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()]);
	return { exitCode, stdout, stderr, started: existsSync(path.join(cwd, "runner-started")) };
}

it("fork regression: test:changed rejects an unrelated commit without launching Bun tests", async () => {
	await withRepository(async ({ cwd, env, base, git }) => {
		const unrelated = git("commit-tree", "HEAD^{tree}", "-m", "unrelated");
		git("update-ref", "refs/remotes/upstream/main", base);
		const result = await runChanged(cwd, env, unrelated);
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr).toContain("upstreamBaseline must be an ancestor of HEAD");
		expect(result.stderr).not.toMatch(/^bun test v/m);
		expect(result.started).toBe(false);
	});
});

it("fork regression: test:changed selects affected tests and forwards a name pattern with spaces", async () => {
	await withRepository(async ({ cwd, env, base }) => {
		const result = await runChanged(cwd, env, base);
		expect(result.exitCode, result.stdout + result.stderr).toBe(0);
		expect(result.stdout).toContain(`test:changed: baseline ${base}`);
		expect(result.started).toBe(true);
	});
});
