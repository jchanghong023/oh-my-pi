import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { TempDir } from "@oh-my-pi/pi-utils";

const broker = JSON.stringify(import.meta.resolve("@oh-my-pi/pi-ai/auth-broker"));
const dirs = JSON.stringify(import.meta.resolve("@oh-my-pi/pi-utils/dirs"));
const vault = JSON.stringify(import.meta.resolve("@oh-my-pi/pi-ai/auth/credential-cipher"));

async function runProfile(
	root: TempDir,
	script: string,
	env: Record<string, string | undefined> = {},
	cwd = root.path(),
) {
	const child = Bun.spawn([process.execPath, "--no-env-file", "--eval", script], {
		cwd,
		env: {
			...process.env,
			HOME: root.path(),
			USERPROFILE: root.path(),
			OMP_CONFIG_ROOT: root.path(),
			OMP_PROFILE: "work",
			PI_PROFILE: undefined,
			PI_CODING_AGENT_DIR: undefined,
			OMP_AUTH_ENCRYPT: undefined,
			...env,
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [output, error, status] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
	if (status !== 0) throw new Error(error || `Profile probe exited ${status}`);
	return JSON.parse(output);
}

test.each(["launch", "project", "home"] as const)(
	"a named profile shares a default login relocated by %s",
	async source => {
		await using root = await TempDir.create("pi-profile-root-");
		const relocated = root.join("relocated");
		const cwd = root.join("project");
		await fs.mkdir(cwd);
		if (source !== "launch") {
			const dotenv = source === "project" ? root.join("project", ".env") : root.join(".env");
			await Bun.write(dotenv, `PI_CODING_AGENT_DIR=${relocated}\n`);
		}
		const saved = await runProfile(
			root,
			`
		import { openAuthCredentialStore, openLocalAuthCredentialStore } from ${broker};
		import { setProfile } from ${dirs};
		setProfile(undefined);
		const existing = await openLocalAuthCredentialStore();
		const provider = "opencode-go";
		await existing.upsertAuthCredential(provider, { type: "api_key", key: "existing-default", source: "login" });
		setProfile("work");
		const { store } = await openAuthCredentialStore({ brokerConfig: null });
		const [row] = store.listAuthCredentials(provider);
		if (row) await store.deleteAuthCredential(row.id, "logout");
		const result = [row?.credential.key ?? null, existing.listAuthCredentials(provider).length];
		store.close();
		existing.close();
		process.stdout.write(JSON.stringify(result));
		`,
			{
				// The CLI writes this derived value when it activates the named profile before loading dotenv.
				PI_CODING_AGENT_DIR: source === "launch" ? relocated : root.join("profiles", "work", "agent"),
				OMP_AUTH_ENCRYPT: "0",
			},
			cwd,
		);
		expect(saved).toEqual(["existing-default", 0]);
		expect(await Bun.file(root.join("relocated", "agent.db")).exists()).toBe(true);
	},
);

test("a named profile cannot override the relocated default's dotenv policy for saved model logins", async () => {
	await using root = await TempDir.create("pi-profile-root-");
	const relocated = root.join("relocated");
	await Bun.write(root.join("relocated", ".env"), "OMP_AUTH_ENCRYPT=1\n");
	await Bun.write(root.join("profiles", "work", "agent", ".env"), "OMP_AUTH_ENCRYPT=0\n");
	const sealed = await runProfile(
		root,
		`
		import { Database } from "bun:sqlite";
		import { spyOn } from "bun:test";
		import * as vault from ${vault};
		import { openAuthCredentialStore } from ${broker};
		const cipher = new vault.CredentialCipher(new Uint8Array(32).fill(23));
		spyOn(vault, "loadCredentialCipher").mockResolvedValue(cipher);
		spyOn(vault, "credentialVaultAvailable").mockResolvedValue(false);
		const { store } = await openAuthCredentialStore({ brokerConfig: null });
		const provider = "opencode-go";
		await store.upsertAuthCredential(provider, { type: "api_key", key: "example-only", source: "login" });
		store.close();
		const db = new Database(${JSON.stringify(root.join("relocated", "agent.db"))}, { readonly: true });
		const row = db.query("SELECT salt FROM auth_credentials WHERE provider = ?").get(provider);
		db.close();
		process.stdout.write(JSON.stringify(typeof row?.salt === "string"));
		`,
		{ PI_CODING_AGENT_DIR: relocated },
	);
	expect(sealed).toBe(true);
});

test("opening the shared database from a named profile never unseals an existing default login", async () => {
	await using root = await TempDir.create("pi-profile-root-");
	await Bun.write(root.join("agent", ".env"), "OMP_AUTH_ENCRYPT=0\n");
	await Bun.write(
		root.join("profiles", "work", "agent", ".env"),
		`PI_CODING_AGENT_DIR=${root.join("not-the-default")}\n`,
	);
	const result = await runProfile(
		root,
		`
		import { Database } from "bun:sqlite";
		import { spyOn } from "bun:test";
		import * as vault from ${vault};
		import { openAuthCredentialStore } from ${broker};
		import { SqliteAuthCredentialStore } from ${JSON.stringify(import.meta.resolve("@oh-my-pi/pi-ai/auth-storage"))};
		const cipher = new vault.CredentialCipher(new Uint8Array(32).fill(24));
		spyOn(vault, "loadCredentialCipher").mockResolvedValue(cipher);
		const dbPath = ${JSON.stringify(root.join("agent", "agent.db"))};
		const provider = "opencode-go";
		const writer = new SqliteAuthCredentialStore(new Database(dbPath), { cipher, encrypt: true });
		await writer.upsertAuthCredential(provider, { type: "api_key", key: "existing-sealed", source: "login" });
		writer.close();
		const { store } = await openAuthCredentialStore({ brokerConfig: null });
		const [row] = store.listAuthCredentials(provider);
		store.close();
		const db = new Database(dbPath, { readonly: true });
		const sealed = db.query("SELECT salt IS NOT NULL AS sealed FROM auth_credentials WHERE provider = ?").get(provider);
		db.close();
		process.stdout.write(JSON.stringify([row?.credential.key, sealed?.sealed]));
		`,
	);
	expect(result).toEqual(["existing-sealed", 1]);
});
