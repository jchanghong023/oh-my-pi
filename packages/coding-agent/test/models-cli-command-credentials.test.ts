import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { resolveConfigValue } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { TempDir } from "@oh-my-pi/pi-utils";
import { runBun } from "./helpers/Ucodingagen30";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");

describe("omp models refresh with a provider named company", () => {
	it.each([false, true])(
		"reports the correct refresh mode (intranet=%s)",
		async offline => {
			using dir = TempDir.createSync("models-company-refresh-");
			const agentDir = dir.join("agent");
			const model = (id: string) => ({
				baseUrl: "https://models.example.invalid/v1",
				api: "openai-completions",
				apiKey: "test-key",
				models: [{ id }],
			});
			await Bun.write(
				path.join(agentDir, "models.yml"),
				JSON.stringify({ providers: { company: model("private-model"), custom: model("other-model") } }),
			);
			const modelsCli = new URL("../src/cli/models-cli.ts", import.meta.url).href;
			const result = await runBun(
				[
					"-e",
					`import { runModelsCommand } from ${JSON.stringify(modelsCli)};
				Object.defineProperty(process.stderr, "isTTY", { value: true });
				globalThis.fetch = async () => { throw new Error("network not available"); };
				await runModelsCommand({ action: "refresh", flags: { noExtensions: true } });`,
				],
				dir.path(),
				{
					...Bun.env,
					PI_CODING_AGENT_DIR: agentDir,
					OMP_CONFIG_ROOT: dir.join("root"),
					CLAUDE_CONFIG_DIR: dir.join("claude"),
					PI_TEST_RUNTIME: "1",
					OMP_PROFILE: "",
					OMP_AUTH_BROKER_URL: undefined,
					OMP_AUTH_BROKER_TOKEN: undefined,
					OMP_AUTH_BROKER_ACCOUNT_POOL_FILE: undefined,
					OMP_OFFLINE: offline ? "1" : undefined,
				},
			);
			expect(result.exitCode, result.stderr).toBe(0);
			expect(result.stdout).toContain("other-model");
			if (offline) {
				expect(result.stderr).toContain("showing local models only");
				expect(result.stderr).not.toContain("Refreshing models from all providers");
				expect(result.stdout).toContain('Provider "company" is reserved');
				expect(result.stdout).not.toContain("private-model");
			} else {
				expect(result.stderr).toContain("Refreshing models from all providers");
				expect(result.stdout).toContain("private-model");
			}
		},
		10_000,
	);
});

/**
 * `omp models ls/find` reads model metadata only: a `!command` API key must not run
 * while listing, yet request-time resolution of the same value still executes it (#18438).
 */
describe("omp models command-backed credentials", () => {
	it("lists configured providers without executing their !command API keys", async () => {
		using dir = TempDir.createSync("models-command-key-");
		const sentinel = dir.join("sentinel");
		const touch = `!touch ${JSON.stringify(sentinel)}`;
		await Bun.write(dir.join("agent/models.yml"), `providers:\n  openai:\n    apiKey: ${JSON.stringify(touch)}\n`);

		const result = await runBun([cliEntry, "models", "--json", "--no-extensions"], dir.path(), {
			...process.env,
			PI_CODING_AGENT_DIR: dir.join("agent"),
			PI_TEST_RUNTIME: "1",
			OPENAI_API_KEY: undefined,
			OMP_PROFILE: "",
			PI_PROFILE: "",
		});

		expect(result.exitCode, result.stderr).toBe(0);
		const { models } = JSON.parse(result.stdout) as { models: { provider: string }[] };
		expect(models.some(model => model.provider === "openai")).toBe(true);
		expect(await Bun.file(sentinel).exists()).toBe(false);

		expect(await resolveConfigValue(touch)).toBeUndefined();
		expect(await Bun.file(sentinel).exists()).toBe(true);
	}, 60_000);
});
