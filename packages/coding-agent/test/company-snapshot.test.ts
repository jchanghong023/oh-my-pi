import { expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { runBun } from "./helpers/Ucodingagen30";

const credentials = {
	ANTHROPIC_BASE_URL: "https://chat.test/",
	ANTHROPIC_AUTH_TOKEN: "chat-secret",
	OMP_COMPANY_EMBEDDING_API_URL: "https://vectors.test/v1/",
	OMP_COMPANY_EMBEDDING_API_KEY: "vector-secret",
};

// A company snapshot lives for the process lifetime, including failed reads.
async function start(overrides: Partial<typeof credentials> = {}) {
	using home = TempDir.createSync("company-snapshot-");
	await Bun.write(home.join("settings.json"), JSON.stringify({ env: { ...credentials, ...overrides } }));
	const result = await runBun([path.join(import.meta.dir, "fixtures/company-snapshot.ts")], home.path(), {
		HOME: home.path(),
		USERPROFILE: home.path(),
		CLAUDE_CONFIG_DIR: home.path(),
		OMP_CONFIG_ROOT: home.join("omp"),
		NODE_ENV: "test",
	});
	expect(result.exitCode, result.stderr).toBe(0);
	return JSON.parse(result.stdout);
}

it("company snapshot preserves separate chat and vector credentials in workers without serializing either secret", async () => {
	const { main, worker } = await start();
	for (const view of [main, worker]) {
		expect(view).toMatchObject({
			chat: true,
			vector: true,
			chatUrl: "https://chat.test",
			vectorUrl: "https://vectors.test/v1",
			leaked: false,
		});
	}
});

it("company snapshot rejects an unsafe vector URL without disabling valid chat credentials", async () => {
	const { main } = await start({ OMP_COMPANY_EMBEDDING_API_URL: "https://user:pass@vectors.test/v1" });
	expect(main.chat).toBe(true);
	expect(main.vectorUrl).toBeUndefined();
	expect(main.vector).toBe(false);
});

it("company snapshot rejects a multiline chat token and explains how to recover without exposing it", async () => {
	const { main } = await start({ ANTHROPIC_AUTH_TOKEN: "chat-secret\nsecond-line" });
	expect(main.error).toMatch(/ANTHROPIC_AUTH_TOKEN.*restart/i);
	expect(main.error).not.toContain("chat-secret");
	expect(main.chatUrl).toBeUndefined();
});
