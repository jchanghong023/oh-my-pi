import { afterEach, expect, it } from "bun:test";
import { BROKER_CALLBACK_PORT_ENV } from "@oh-my-pi/pi-ai/registry/engine/oauth-code";
import { remoteLoginSshArgs, runAuthBrokerCommand } from "@oh-my-pi/pi-coding-agent/cli/auth-broker-cli";
import { credentialStoreLabel } from "@oh-my-pi/pi-coding-agent/session/auth-broker-config";
import {
	__saveDirsForTests,
	getAgentDbPath,
	getProfileCredentialDbPath,
	setProfile,
	TempDir,
} from "@oh-my-pi/pi-utils";
import { captureStdout, saveEnv } from "./helpers/t-coding-agen-41";
import { restoreEnvValue } from "./helpers/settings-test-state";

const env = "PI_ANTHROPIC_OAUTH_CALLBACK_PORT";
const original = process.env[env];
afterEach(() => restoreEnvValue(env, original));

it.each([undefined, "54600"])("pins remote Anthropic login to the SSH forward (local override: %s)", override => {
	restoreEnvValue(env, override);
	const port = override ?? "54545";
	expect(remoteLoginSshArgs("anthropic", "user@broker")).toEqual([
		"-L",
		`${port}:127.0.0.1:${port}`,
		"-o",
		"ExitOnForwardFailure=yes",
		"user@broker",
		`env ${BROKER_CALLBACK_PORT_ENV}=${port} omp auth-broker login anthropic`,
	]);
});

it("pins a fixed-port remote login to its SSH forward", () => {
	expect(remoteLoginSshArgs("openai-codex", "user@broker")).toEqual([
		"-L",
		"1455:127.0.0.1:1455",
		"-o",
		"ExitOnForwardFailure=yes",
		"user@broker",
		`env ${BROKER_CALLBACK_PORT_ENV}=1455 omp auth-broker login openai-codex`,
	]);
});

it("passes --no-extensions on to the remote login", async () => {
	const flags = { provider: "openai-codex", via: "user@broker", dryRun: true, noExtensions: true };
	const printed = await captureStdout(() => runAuthBrokerCommand({ action: "login", flags }));
	expect(printed).toContain("omp auth-broker login openai-codex --no-extensions");
});

it("rejects a local extension file for a remote login", async () => {
	const flags = { provider: "openai-codex", via: "user@broker", dryRun: true, extensions: ["./local.ts"] };
	await expect(runAuthBrokerCommand({ action: "login", flags })).rejects.toThrow("cannot be combined with --via");
});

it.each(["codeagent", "google-ai-ultra"])("directs %s to ordinary local login and logout", async provider => {
	await expect(runAuthBrokerCommand({ action: "login", flags: { provider } })).rejects.toThrow("Use /login");
	await expect(
		runAuthBrokerCommand({ action: "login", flags: { provider, via: "user@broker", dryRun: true } }),
	).rejects.toThrow("Use /login");
	await expect(runAuthBrokerCommand({ action: "logout", flags: { provider } })).rejects.toThrow("Use /logout");
});

it("reports the current profile's database for private logins and the shared database for model logins", async () => {
	await using temp = await TempDir.create("auth-broker-login-label-");
	const restoreDirs = __saveDirsForTests();
	const restoreEnv = saveEnv(["OMP_CONFIG_ROOT", "OMP_AUTH_BROKER_URL", "OMP_AUTH_BROKER_TOKEN"]);
	try {
		process.env.OMP_CONFIG_ROOT = temp.path();
		delete process.env.OMP_AUTH_BROKER_URL;
		delete process.env.OMP_AUTH_BROKER_TOKEN;
		setProfile("work");
		expect(await credentialStoreLabel("exa")).toBe(getAgentDbPath());
		expect(await credentialStoreLabel("mcp_oauth:profile:work:https://example.invalid")).toBe(getAgentDbPath());
		expect(await credentialStoreLabel("anthropic")).toBe(getProfileCredentialDbPath());
		expect(await credentialStoreLabel("anthropic")).not.toBe(getAgentDbPath());
	} finally {
		restoreDirs();
		restoreEnv();
	}
});

it("requires a concrete port for an SSH forward", () => {
	process.env[env] = "0";
	expect(() => remoteLoginSshArgs("anthropic", "user@broker")).toThrow("choose a fixed port");
});
