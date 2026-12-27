import { afterAll, beforeAll, expect, it, vi } from "bun:test";
import { getCompanyChatModels, initializeModelLane } from "@oh-my-pi/pi-coding-agent/config/company-models";
import * as companyProvider from "@oh-my-pi/pi-coding-agent/config/company-provider";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgDisabledProviders, cfgModelRoles } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { openStandaloneJudge } from "../src/judgment/standalone";
import * as sdk from "../src/sdk";
import { useSessionHarness } from "./helpers/agent-session-9";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { restoreEnvValue } from "./helpers/settings-test-state";

const COMPANY_FLASH = "company/Deepseek-v4.1-Flash";
const COMPANY_DEFAULT = `${COMPANY_FLASH}:high`;
const previousOffline = process.env.OMP_OFFLINE;
const previousClaudeDir = process.env.CLAUDE_CONFIG_DIR;
const previousCompanyLane = companyProvider.isCompanyLaneActive();
const companyConfig = { baseUrl: "http://company.test", token: "token" };
const h = useSessionHarness();
let claudeDir: TempDir;

/**
 * Wait for the session's asynchronous provider reconcile through the role-change
 * notification it emits, instead of polling wall-clock time. The effective roles
 * are read here because the change also touches the process-default role layer,
 * which the registry value alone does not include.
 */
async function whenCompanyRoleDefault(settings: Settings, expected: string | undefined): Promise<void> {
	if (settings.getModelRoles().default === expected) return;
	const changed = Promise.withResolvers<void>();
	const stop = settings.onEffectiveChange(cfgModelRoles.sources, () => {
		if (settings.getModelRoles().default !== expected) return;
		stop();
		changed.resolve();
	});
	await withTimeout(changed.promise, 5000, `Timed out waiting for company default role ${String(expected)}`).finally(
		stop,
	);
}

beforeAll(async () => {
	claudeDir = TempDir.createSync("pi-company-session-");
	await Bun.write(
		claudeDir.join("settings.json"),
		JSON.stringify({ env: { ANTHROPIC_BASE_URL: companyConfig.baseUrl, ANTHROPIC_AUTH_TOKEN: companyConfig.token } }),
	);
	restoreEnvValue("CLAUDE_CONFIG_DIR", claudeDir.path());
	restoreEnvValue("OMP_OFFLINE", "1");
	// Another suite may already have loaded a snapshot; these tests use only the fixture credentials.
	vi.spyOn(companyProvider, "getCompanyConfig").mockReturnValue(companyConfig);
	vi.spyOn(companyProvider, "getCompanyConfigError").mockReturnValue(undefined);
});

afterAll(async () => {
	vi.restoreAllMocks();
	restoreEnvValue("OMP_OFFLINE", previousOffline);
	restoreEnvValue("CLAUDE_CONFIG_DIR", previousClaudeDir);
	await companyProvider.setCompanyOfflineEnabled(previousCompanyLane);
	claudeDir.removeSync();
});

it("resolves the company judge in omp find without a prior session", async () => {
	await companyProvider.setCompanyOfflineEnabled(false);
	await Bun.write(h.dir.join(".omp", "settings.json"), JSON.stringify({ modelRoles: { judge: COMPANY_FLASH } }));
	const auth = vi.spyOn(sdk, "discoverAuthStorage").mockImplementation(async () => createInMemoryAuthStorage());
	const extensions = vi.spyOn(sdk, "loadCliExtensionProviders").mockResolvedValue(undefined);
	try {
		const standalone = await openStandaloneJudge(h.dir.path(), "find");
		try {
			expect(standalone.judge.primaryModel()).toMatchObject({ provider: "company", id: "Deepseek-v4.1-Flash" });
		} finally {
			standalone.close();
		}
	} finally {
		auth.mockRestore();
		extensions.mockRestore();
	}
});

it("installs the company lane's default roles when the provider is re-enabled mid-session", async () => {
	// A writable layer, not an isolated override: the switch below must change the effective value.
	const settings = Settings.isolated({ "compaction.enabled": false });
	cfgDisabledProviders.set(settings, ["company"]);
	const { session } = h.create({ settings });
	// The lane was unusable when the session started, so it filled nothing in.
	expect(settings.getModelRoles().default).toBeUndefined();

	cfgDisabledProviders.set(settings, []);
	await whenCompanyRoleDefault(settings, COMPANY_DEFAULT);

	expect(settings.getModelRoles().default).toBe(COMPANY_DEFAULT);
	expect(session.isDisposed).toBe(false);
});

it("withdraws company defaults when the provider is disabled without changing explicit roles", async () => {
	const settings = Settings.isolated({ "compaction.enabled": false });
	const explicitSmol = "anthropic/claude-sonnet-4-5";
	settings.setModelRole("smol", explicitSmol);
	await initializeModelLane(settings);
	h.create({ settings });
	expect(settings.getModelRoles()).toMatchObject({ default: COMPANY_DEFAULT, smol: explicitSmol });

	cfgDisabledProviders.set(settings, ["company"]);
	await whenCompanyRoleDefault(settings, undefined);

	expect(settings.getModelRoles().default).toBeUndefined();
	expect(settings.getModelRoles().advisor).toBeUndefined();
	expect(settings.getModelRoles().smol).toBe(explicitSmol);
});

it("reports a disabled company provider without abandoning the selected model", async () => {
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.fallbackChains": { default: ["anthropic/claude-sonnet-4-5"] },
	});
	await initializeModelLane(settings);
	const model = getCompanyChatModels().find(model => `${model.provider}/${model.id}` === COMPANY_FLASH);
	if (!model) throw new Error(`Expected ${COMPANY_FLASH} in the company catalog`);
	const modelRegistry = new ModelRegistry(h.auth, h.dir.join("models.yml"), { settings });
	const { session } = h.create({ settings, model, modelRegistry });

	cfgDisabledProviders.set(settings, ["company"]);
	const rejection = await session.prompt("Continue").then(
		() => {
			throw new Error("Expected the disabled company provider to reject the prompt");
		},
		error => error as Error,
	);
	// The error must tell the user the lane is disabled and point to both recovery
	// paths, without pinning the sentence's exact wording or punctuation.
	expect(rejection.message).toMatch(/company model provider is disabled/i);
	expect(rejection.message).toMatch(/re-enable/i);
	expect(rejection.message).toMatch(/\/model/);
	expect(session.model).toMatchObject({ provider: "company", id: model.id });
});
