import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { FileSessionStorage, isSessionLeaseHeld } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { sessionDirForCwd } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { TempDir } from "@oh-my-pi/pi-utils";

const SESSION_STORAGE_MODULE = path.join(import.meta.dir, "../../src/session/session-storage.ts");
const SESSION_MANAGER_MODULE = path.join(import.meta.dir, "../../src/session/session-manager.ts");
const FILE_LOCK_MODULE = path.join(import.meta.dir, "../../../utils/src/file-lock.ts");
const CLI = path.join(import.meta.dir, "../../src/cli.ts");

type LeaseChild = Bun.Subprocess<"pipe", "pipe", "pipe">;

const uniqueId = (label: string) => `lease-probe-${label}-${process.pid}-${Bun.nanoseconds()}`;

/** Runs `body` in a subprocess; argv: id, session path. */
async function spawnScript(
	tempDir: TempDir,
	name: string,
	sessionId: string,
	body: string,
	env: Record<string, string | undefined> = process.env,
	file = tempDir.join(`${name}.jsonl`),
) {
	const script = tempDir.join(`${name}.ts`);
	await Bun.write(script, `import { FileSessionStorage } from ${JSON.stringify(SESSION_STORAGE_MODULE)};\n${body}`);
	const io = { stdin: "pipe", stdout: "pipe", stderr: "pipe" } as const;
	return Bun.spawn([process.execPath, script, sessionId, file], { ...io, env });
}

/** Exercise the production namespace selection without touching real HOME or system temp sidecars. */
function isolatedOwnershipEnv(temp: TempDir, configRoot: string, home = temp.join("home")) {
	const systemTemp = temp.join("system-temp");
	for (const dir of [home, configRoot, systemTemp]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	return {
		...process.env,
		HOME: home,
		USERPROFILE: home,
		OMP_CONFIG_ROOT: configRoot,
		OMP_PROFILE: "",
		PI_PROFILE: "",
		PI_CONFIG_DIR: ".omp",
		PI_CODING_AGENT_DIR: "",
		XDG_STATE_HOME: "",
		PI_TEST_RUNTIME: "1",
		PI_TEST_SESSION_OWNERS_DIR: "",
		PI_TEST_SESSION_OWNERS_TMP: systemTemp,
	};
}

const TRY_LEASE = `
import { isSessionLeaseHeld, tryAcquireSessionLease } from ${JSON.stringify(SESSION_STORAGE_MODULE)};
const [id, file] = process.argv.slice(2);
const held = isSessionLeaseHeld(id, file);
const lock = tryAcquireSessionLease(id, file);
lock?.release();
const claim = new FileSessionStorage().claimSession(id, file);
claim?.();
process.stdout.write(JSON.stringify({ held, acquired: !!lock, claimed: !!claim }));`;

async function outputOf(child: LeaseChild): Promise<string> {
	child.stdin.end();
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	expect(code, stderr).toBe(0);
	return stdout;
}

async function ownerReady(child: LeaseChild) {
	const reader = child.stdout.getReader();
	try {
		const { value } = await reader.read();
		expect(new TextDecoder().decode(value)).toBe("claimed\n");
	} finally {
		reader.releaseLock();
	}
}

/** Another process that claims `sessionId` like a writing omp and holds it until stdin closes. */
async function spawnOwner(tempDir: TempDir, sessionId: string) {
	const child = await spawnScript(
		tempDir,
		"owner",
		sessionId,
		`const release = new FileSessionStorage().claimSession(process.argv[2], process.argv[3]);
process.stdout.write(release ? "claimed\\n" : "refused\\n");
for await (const _ of console) {}`,
	);
	const { value } = await child.stdout.getReader().read();
	expect(new TextDecoder().decode(value)).toBe("claimed\n");
	return child;
}

describe("session lease probe", () => {
	it("counts a lease this process holds as held", () => {
		using tempDir = TempDir.createSync("omp-lease-self-");
		const sessionId = uniqueId("self");
		const release = new FileSessionStorage().claimSession(sessionId, tempDir.join("self.jsonl"));
		expect(isSessionLeaseHeld(sessionId)).toBe(true);
		release?.();
		expect(isSessionLeaseHeld(sessionId)).toBe(false);
	});

	it("ignores a draft marker left by a dead owner but still finds an active draft", async () => {
		using tempDir = TempDir.createSync("omp-lease-drafts-");
		const sessionId = uniqueId("draft");
		const child = await spawnScript(
			tempDir,
			"drafts",
			sessionId,
			`import * as path from "node:path";
import { findActiveSessionDraft, tryAcquireSessionLease } from ${JSON.stringify(SESSION_STORAGE_MODULE)};
const owners = process.env.PI_TEST_SESSION_OWNERS_DIR;
const id = process.argv[2];
const find = () => findActiveSessionDraft(cwd => cwd === owners) ?? null;
await Bun.write(path.join(owners, "interrupted.draft.json"), "{");
const inactive = find();
const lease = tryAcquireSessionLease(id);
if (!lease) throw new Error("Could not acquire the test draft lease");
let active;
try {
	await Bun.write(path.join(owners, id + ".draft.json"), JSON.stringify({ id, cwd: owners }));
	active = find();
} finally {
	lease.release();
}
process.stdout.write(JSON.stringify([inactive, active, find()]));`,
			{ ...process.env, PI_TEST_SESSION_OWNERS_DIR: tempDir.path() },
		);
		child.stdin.end();
		const [code, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(code, stderr).toBe(0);
		expect(JSON.parse(stdout)).toEqual([null, sessionId, null]);
	});

	it("never makes a concurrent claim fail", async () => {
		using tempDir = TempDir.createSync("omp-lease-race-");
		const sessionId = uniqueId("claim");
		// Another process claims and releases the lease 3000 times while this one probes it in a tight loop.
		const child = await spawnScript(
			tempDir,
			"claimer",
			sessionId,
			`const [id, sessionPath] = process.argv.slice(2);
const storage = new FileSessionStorage();
let failures = 0;
for (let i = 0; i < 3000; i++) {
	const release = storage.claimSession(id, sessionPath);
	if (release) release();
	else failures++;
}
process.stdout.write(String(failures));`,
		);
		const output = new Response(child.stdout).text();
		let probes = 0;
		let sawHeld = 0;
		while (child.exitCode === null) {
			for (let i = 0; i < 500; i++) if (isSessionLeaseHeld(sessionId)) sawHeld++;
			probes += 500;
			// A zero-delay yield, not a wait: lets the event loop deliver the child's exit.
			await Bun.sleep(0);
		}
		expect(child.exitCode, await new Response(child.stderr).text()).toBe(0);
		expect(await output).toBe("0");
		// The probe saw the lease both held and free, so the two actually overlapped.
		expect(sawHeld).toBeGreaterThan(0);
		expect(probes).toBeGreaterThan(sawHeld);
	}, 60_000);

	it("sees another process's lease until it exits; `omp session lease --json` lists only held ids", async () => {
		using tempDir = TempDir.createSync("omp-lease-cli-");
		const heldId = uniqueId("held");
		// Not a plain token, so claim and probe must agree on the hashed lease name.
		const hashedHeldId = `${uniqueId("hashed")} with space/../x`;
		expect(isSessionLeaseHeld(heldId)).toBe(false);
		const owners = [await spawnOwner(tempDir, heldId), await spawnOwner(tempDir, hashedHeldId)];
		try {
			expect(isSessionLeaseHeld(heldId)).toBe(true);
			const ids = [heldId, uniqueId("free"), "../../etc/passwd", "", "-dash", "x".repeat(300), hashedHeldId];
			const result = Bun.spawnSync([process.execPath, CLI, "session", "lease", "--json", "--", ...ids], {
				env: { ...process.env, PI_CODING_AGENT_DIR: tempDir.join("agent") },
			});
			expect(result.exitCode, result.stderr.toString()).toBe(0);
			expect(JSON.parse(result.stdout.toString())).toEqual({ held: [heldId, hashedHeldId], unknown: [] });
		} finally {
			for (const child of owners) {
				child.stdin.end();
				await child.exited;
			}
		}
		expect(isSessionLeaseHeld(heldId)).toBe(false);
	}, 60_000);

	it.skipIf(process.platform === "win32" || process.geteuid?.() === 0)(
		"persists a new session under the writable custom root when HOME is read-only",
		async () => {
			using temp = TempDir.createSync("@omp-lease-readonly-home-");
			const config = temp.join("config");
			const env = isolatedOwnershipEnv(temp, config);
			const homeConfig = path.join(env.HOME, ".omp");
			fs.mkdirSync(homeConfig, { mode: 0o500 });
			fs.chmodSync(env.HOME, 0o500);
			try {
				const child = await spawnScript(
					temp,
					"create",
					uniqueId("readonly-home"),
					`import { SessionManager } from ${JSON.stringify(SESSION_MANAGER_MODULE)};
const manager = SessionManager.create(${JSON.stringify(temp.path())});
try {
	await manager.ensureOnDisk();
	process.stdout.write(JSON.stringify(manager.getSessionFile()));
} finally {
	await manager.close();
}`,
					env,
				);
				const file: string = JSON.parse(await outputOf(child));
				expect(file).toStartWith(`${config}${path.sep}`);
				expect(await Bun.file(file).exists()).toBe(true);
				expect(fs.readdirSync(homeConfig)).toEqual([]);
			} finally {
				fs.chmodSync(env.HOME, 0o700);
				fs.chmodSync(homeConfig, 0o700);
			}
		},
	);

	it.skipIf(process.platform === "win32" || process.geteuid?.() === 0)(
		"degrades to the config-root owners dir when the system temp namespace is unwritable or unsafe, and fails closed when both are unavailable",
		async () => {
			for (const mode of ["unwritable", "unsafe"] as const) {
				using temp = TempDir.createSync("@omp-lease-degraded-");
				const config = temp.join("config");
				const env = isolatedOwnershipEnv(temp, config);
				const systemTemp = env.PI_TEST_SESSION_OWNERS_TMP!;
				fs.chmodSync(systemTemp, mode === "unwritable" ? 0o500 : 0o755);
				try {
					const child = await spawnScript(
						temp,
						"create-degraded",
						uniqueId(`degraded-${mode}`),
						`import { SessionManager } from ${JSON.stringify(SESSION_MANAGER_MODULE)};
import * as fs from "node:fs";
import * as path from "node:path";
const manager = SessionManager.create(${JSON.stringify(temp.path())});
try {
	await manager.ensureOnDisk();
	const fallback = path.join(process.env.HOME as string, ".omp", "run", "session-owners");
	const entries = fs.existsSync(fallback) ? fs.readdirSync(fallback) : [];
	process.stdout.write(JSON.stringify({ file: manager.getSessionFile(), entries }));
} finally {
	await manager.close();
}`,
						env,
					);
					const { file, entries } = JSON.parse(await outputOf(child)) as { file: string; entries: string[] };
					expect(file).toStartWith(`${config}${path.sep}`);
					expect(await Bun.file(file).exists()).toBe(true);
					expect(entries.some(entry => entry.endsWith(".draft.json"))).toBe(true);
					expect(fs.existsSync(path.join(systemTemp, `omp-session-owners-${process.geteuid!()}`))).toBe(false);
				} finally {
					fs.chmodSync(systemTemp, 0o700);
				}
			}
			using temp = TempDir.createSync("@omp-lease-degraded-closed-");
			const env = isolatedOwnershipEnv(temp, temp.join("config"));
			const systemTemp = env.PI_TEST_SESSION_OWNERS_TMP!;
			const homeConfig = path.join(env.HOME, ".omp");
			fs.mkdirSync(homeConfig, { mode: 0o500 });
			fs.chmodSync(systemTemp, 0o755);
			try {
				const child = await spawnScript(
					temp,
					"both-broken",
					uniqueId("both-broken"),
					`try {
	new FileSessionStorage().claimSession(process.argv[2], process.argv[3]);
	process.stdout.write(JSON.stringify({ error: "none" }));
} catch (e) {
	process.stdout.write(JSON.stringify({ error: (e as Error).name }));
}`,
					env,
				);
				const { error } = JSON.parse(await outputOf(child)) as { error: string };
				expect(error).toBe("SessionLeaseUnavailableError");
			} finally {
				fs.chmodSync(systemTemp, 0o700);
				fs.chmodSync(homeConfig, 0o700);
			}
		},
		30_000,
	);

	it("contends on the same absolute journal across distinct writable config roots and read-only HOME", async () => {
		using temp = TempDir.createSync("@omp-lease-cross-root-");
		const id = uniqueId("cross-root");
		const file = temp.join("shared.jsonl");
		await Bun.write(file, `${JSON.stringify({ type: "session", id, cwd: temp.path() })}\n`);
		const envA = isolatedOwnershipEnv(temp, temp.join("a"));
		const homeB = process.platform === "win32" ? envA.HOME : temp.join("other-home");
		const envB = { ...isolatedOwnershipEnv(temp, temp.join("b"), homeB), TMPDIR: temp.join("b") };
		const owner = await spawnScript(
			temp,
			"shared-owner",
			id,
			`const release = new FileSessionStorage().claimSession(process.argv[2], process.argv[3]);
try {
	process.stdout.write(release ? "claimed\\n" : "refused\\n");
	for await (const _ of console) {}
} finally { release?.(); }`,
			envA,
			file,
		);
		try {
			await ownerReady(owner);
			const blocked = async () =>
				JSON.parse(await outputOf(await spawnScript(temp, "shared-contender", id, TRY_LEASE, envB, file)));
			expect(await blocked()).toEqual({ held: true, acquired: false, claimed: false });
			if (process.platform !== "win32" && process.geteuid?.() !== 0) {
				fs.chmodSync(homeB, 0o500);
				try {
					expect(await blocked()).toEqual({ held: true, acquired: false, claimed: false });
				} finally {
					fs.chmodSync(homeB, 0o700);
				}
			}
		} finally {
			owner.stdin.end();
			await owner.exited;
		}
	}, 15_000);

	it.each(["home", "managed-root"])(
		"blocks acquisition and probes on a live pre-upgrade lease at %s",
		async legacy => {
			using temp = TempDir.createSync("@omp-lease-legacy-root-");
			const id = uniqueId("legacy");
			const cwd = temp.path();
			const root = temp.join("legacy-root");
			const current = isolatedOwnershipEnv(temp, temp.join("current-root"));
			const owners = path.join(legacy === "home" ? path.join(current.HOME, ".omp") : root, "run", "session-owners");
			fs.mkdirSync(owners, { recursive: true, mode: 0o700 });
			const session = path.join(sessionDirForCwd(cwd, path.join(root, "agent", "sessions")), "shared.jsonl");
			await Bun.write(session, `${JSON.stringify({ type: "session", id, cwd })}\n`);
			const old = await spawnScript(
				temp,
				"legacy-owner",
				id,
				`import { tryAcquireFileLock } from ${JSON.stringify(FILE_LOCK_MODULE)};
const lock = tryAcquireFileLock(${JSON.stringify(path.join(owners, id))});
try {
	process.stdout.write(lock ? "claimed\\n" : "refused\\n");
	for await (const _ of console) {}
} finally { lock?.release(); }`,
				current,
			);
			const observe = async () =>
				JSON.parse(await outputOf(await spawnScript(temp, "legacy-contender", id, TRY_LEASE, current, session)));
			try {
				await ownerReady(old);
				expect(await observe()).toEqual({ held: true, acquired: false, claimed: false });
			} finally {
				old.stdin.end();
				await old.exited;
			}
			expect(await observe()).toEqual({ held: false, acquired: true, claimed: true });
		},
	);
});
