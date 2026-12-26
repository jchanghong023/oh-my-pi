import { Database } from "bun:sqlite";
import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import * as vault from "@oh-my-pi/pi-ai/auth/credential-cipher";
import { profileCredentialStore } from "@oh-my-pi/pi-ai/auth/profile-store";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { __saveDirsForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { AuthStorage, SqliteAuthCredentialStore } from "../src/session/auth-storage";
import { HistoryStorage } from "../src/session/history-storage";
import { closeSessionIndex } from "../src/session/session-index";
import { LoginDialogState } from "../src/ui/overlays/panels/login-dialog";
import { type NativeNode, nativeShell } from "./helpers/native-shell";
import { waitFor } from "./helpers/t-coding-agen-34";
import { createModeHarness, type ModeHarness, type ModeHarnessOptions } from "./helpers/tcodingagen19";
import { transcriptText } from "./helpers/transcript-text";
import { withEnv } from "./helpers/Ucodingagen4";

async function loginFixture(run: (h: ModeHarness) => Promise<void>, options?: ModeHarnessOptions): Promise<void> {
	await using agentDir = await TempDir.create("omp-login-ui-");
	const restoreDirs = __saveDirsForTests();
	try {
		setAgentDir(agentDir.path());
		await withEnv(
			{ OMP_OFFLINE: undefined, OMP_AUTH_BROKER_URL: undefined, OMP_AUTH_ENCRYPT: "0", PI_CONFIG_FILES: undefined },
			async () => {
				const h = await createModeHarness(options);
				try {
					await run(h);
				} finally {
					await h.dispose();
				}
			},
		);
	} finally {
		closeModelCache();
		closeSessionIndex();
		HistoryStorage.close();
		restoreDirs();
	}
}

function codeAgentItem(ui: { node(kind: "picker"): NativeNode }) {
	return (ui.node("picker").p as TspPickerProps).items?.find(item => item.id === "codeagent");
}

it("/login and /logout recognize a saved CodeAgent login from another window", async () => {
	await loginFixture(async h => {
		// Separate handles to the same database, like two profiles sharing model logins.
		const peer = await AuthStorage.create(path.join(h.dir, "auth.db"));
		try {
			await using ui = await nativeShell(h.mode.shell);
			// Skip other providers' probes; CodeAgent uses real model-bound resolution.
			spyOn(h.modelRegistry, "getApiKeyForProvider").mockResolvedValue(undefined);
			await peer.credentials.set("codeagent", { type: "api_key", key: "synthetic", source: "login" });
			for (const mode of ["logout", "login"] as const) {
				await h.mode.showOAuthSelector(mode);
				await waitFor(() => codeAgentItem(ui)?.dot !== "pending");
				expect(codeAgentItem(ui)).toMatchObject({ detail: expect.stringMatching(/^API key · /), dot: "success" });
				ui.type("\x1b[27u");
			}

			await peer.credentials.remove("codeagent");
			await h.mode.showOAuthSelector("login");
			expect(codeAgentItem(ui)).toMatchObject({ detail: "Not configured", dot: "muted" });
			ui.type("\x1b[27u");
		} finally {
			peer.close();
		}
	});
});

it("/login and /logout mark an employee ID unusable when the CodeAgent gateway is overridden", async () => {
	await loginFixture(
		async h => {
			await using ui = await nativeShell(h.mode.shell);
			spyOn(h.session.modelRegistry, "getApiKeyForProvider").mockResolvedValue(undefined);
			for (const mode of ["login", "logout"] as const) {
				await h.mode.showOAuthSelector(mode);
				await waitFor(() => codeAgentItem(ui)?.dot !== "pending");
				expect(codeAgentItem(ui)).toMatchObject({ detail: expect.stringMatching(/^API key · /), dot: "error" });
				ui.type("\x1b[27u");
			}
		},
		{
			setup: async ({ dir, authStorage }) => {
				await authStorage.credentials.set("codeagent", { type: "api_key", key: "synthetic", source: "login" });
				await Bun.write(
					path.join(dir, "models.yml"),
					JSON.stringify({ providers: { codeagent: { baseUrl: "https://not-the-company-gateway.invalid/v1" } } }),
				);
			},
			session: ({ dir, modelRegistry }) => ({
				modelRegistry: new ModelRegistry(modelRegistry.authStorage, path.join(dir, "models.yml")),
			}),
		},
	);
});

it("/login recovers a sealed shared login after the vault unlocks without a model request", async () => {
	await using dir = await TempDir.create("omp-login-locked-");
	const cipher = new vault.CredentialCipher(new Uint8Array(32).fill(5));
	const dbPath = dir.join("default.db");
	const writer = new SqliteAuthCredentialStore(new Database(dbPath), { cipher, encrypt: true });
	try {
		await writer.upsertAuthCredential("opencode-go", { type: "api_key", key: "shared", source: "login" });
	} finally {
		writer.close();
	}
	const loadCipher = spyOn(vault, "loadCredentialCipher").mockResolvedValue(undefined);
	const shared = new SqliteAuthCredentialStore(new Database(dbPath));
	const local = new SqliteAuthCredentialStore(new Database(":memory:"));
	const profile = new AuthStorage(profileCredentialStore(local, shared));
	try {
		await shared.unlock({ encrypt: "auto" });
		await profile.credentials.reload();
		expect(profile.credentials.has("opencode-go")).toBe(false);
		await withEnv({ OPENCODE_API_KEY: undefined }, () =>
			loginFixture(
				async h => {
					await using ui = await nativeShell(h.mode.shell);
					spyOn(h.session.modelRegistry, "getApiKeyForProvider").mockResolvedValue(undefined);
					loadCipher.mockResolvedValue(cipher);
					await h.mode.showOAuthSelector("login");
					const picker = ui.node("picker").p as TspPickerProps;
					expect(profile.credentials.has("opencode-go")).toBe(true);
					expect(picker.items?.find(item => item.id === "group:OpenCode")?.detail).toMatch(/^API key · /);
					ui.type("\x1b[27u");
				},
				{ session: ({ dir }) => ({ modelRegistry: new ModelRegistry(profile, path.join(dir, "models.yml")) }) },
			),
		);
	} finally {
		profile.close();
		loadCipher.mockRestore();
	}
});

describe.skipIf(process.platform !== "win32")("Windows Ascend /login", () => {
	it.each([
		[401, undefined, "Ascend rejected authentication"],
		[403, undefined, "Ascend rejected authentication"],
		[503, undefined, "Could not refresh models for Ascend"],
		[200, undefined, "Successfully logged in to Ascend"],
		[401, 200, "The new API key for Ascend has not been verified"],
		[200, 401, "The new API key for Ascend has not been verified"],
		[undefined, undefined, "The new API key for Ascend has not been verified"],
	] as const)(
		"reports new key HTTP %s with an existing key response of %s",
		async (responseStatus, oldStatus, message) => {
			const key = "synthetic-ascend-key";
			const oldKey = "synthetic-existing-key";
			let status = 200;
			const authorizations: (string | null)[] = [];
			await loginFixture(
				async h => {
					await using _ui = await nativeShell(h.mode.shell);
					spyOn(LoginDialogState.prototype, "showPrompt").mockResolvedValue(key);
					const registry = h.session.modelRegistry;
					if (oldStatus !== undefined) {
						await h.authStorage.oauth.login("ascend", { onAuth: () => {}, onPrompt: async () => oldKey });
					} else if (responseStatus === 403) {
						// A previously fetched roster does not make a now-revoked key valid.
						await h.authStorage.oauth.login("ascend", { onAuth: () => {}, onPrompt: async () => key });
						await registry.refreshProvider("ascend", "online");
						expect(registry.getAll().some(model => model.provider === "ascend")).toBe(true);
					}
					status = responseStatus ?? 200;
					authorizations.length = 0;
					await h.mode.showOAuthSelector("login", "ascend");

					const report = transcriptText(h.mode.shell);
					expect(report).toContain(message);
					if (responseStatus === undefined) {
						expect(authorizations).toEqual([]);
						expect(h.authStorage.credentials.get("ascend")).toMatchObject({ type: "api_key", key });
						expect(report).not.toContain("Successfully logged in");
						expect(report).toContain("API key saved to");
						return;
					}
					if (oldStatus !== undefined) {
						expect(authorizations).toEqual([`Bearer ${oldKey}`]);
						expect(h.authStorage.credentials.list("ascend").map(row => row.credential)).toMatchObject([
							{ type: "api_key", key: oldKey },
							{ type: "api_key", key },
						]);
						expect(report).not.toContain("Successfully logged in");
						expect(report).not.toContain("rejected authentication");
						expect(report).toContain("API key saved to");
						return;
					}
					expect(authorizations).toEqual([`Bearer ${key}`]);
					expect(h.authStorage.credentials.get("ascend")).toMatchObject({ type: "api_key", key });
					if (responseStatus === 200) {
						const model = registry.getAvailable().find(model => model.provider === "ascend");
						expect(model?.id).toBe("qwen4-35b-a3b");
					} else {
						expect(report).not.toContain("Successfully logged in");
						expect(report).toContain("API key saved to");
					}
				},
				{
					session: ({ dir, modelRegistry }) => ({
						modelRegistry: new ModelRegistry(modelRegistry.authStorage, path.join(dir, "models.yml"), {
							settings: Settings.isolated(
								responseStatus === undefined ? { disabledProviders: ["ascend"] } : undefined,
							),
							cacheDbPath: path.join(dir, "models.db"),
							fetch: async (input, init) => {
								if (String(input) !== "https://models.ascend.huawei.com/v1/models") {
									throw new Error(`Unexpected discovery endpoint: ${input}`);
								}
								const authorization = new Headers(init?.headers).get("authorization");
								authorizations.push(authorization);
								const response = authorization === `Bearer ${oldKey}` ? oldStatus : status;
								return response === 200
									? Response.json({ data: [{ id: "qwen4-35b-a3b" }] })
									: new Response(null, { status: response });
							},
						}),
					}),
				},
			);
		},
	);
});
