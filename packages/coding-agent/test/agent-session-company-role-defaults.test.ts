import { afterAll, beforeAll, expect, it, vi } from "bun:test";
import { getCompanyChatModels, initializeModelLane } from "@oh-my-pi/pi-coding-agent/config/company-models";
import * as companyProvider from "@oh-my-pi/pi-coding-agent/config/company-provider";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgDisabledProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useSessionHarness } from "./helpers/agent-session-9";
import { restoreEnvValue } from "./helpers/settings-test-state";

const COMPANY_DEFAULT = "company/GLM-5.3-public";
const previousOffline = process.env.OMP_OFFLINE;
const previousClaudeDir = process.env.CLAUDE_CONFIG_DIR;
const previousCompanyLane = companyProvider.isCompanyLaneActive();
const companyConfig = { baseUrl: "http://company.test", token: "token" };
const h = useSessionHarness();
let claudeDir: TempDir;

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

it("installs the company lane's default roles when the provider is re-enabled mid-session", async () => {
	// A writable layer, not an isolated override: the switch below must change the effective value.
	const settings = Settings.isolated({ "compaction.enabled": false });
	cfgDisabledProviders.set(settings, ["company"]);
	const { session } = h.create({ settings });
	// The lane was unusable when the session started, so it filled nothing in.
	expect(settings.getModelRoles().default).toBeUndefined();

	cfgDisabledProviders.set(settings, []);
	for (let tick = 0; tick < 500 && settings.getModelRoles().default !== COMPANY_DEFAULT; tick++) await Bun.sleep(1);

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
	for (let tick = 0; tick < 500 && settings.getModelRoles().default !== undefined; tick++) await Bun.sleep(1);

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
	const model = getCompanyChatModels().find(model => `${model.provider}/${model.id}` === COMPANY_DEFAULT);
	if (!model) throw new Error(`Expected ${COMPANY_DEFAULT} in the company catalog`);
	const modelRegistry = new ModelRegistry(h.auth, h.dir.join("models.yml"), { settings });
	const { session } = h.create({ settings, model, modelRegistry });

	cfgDisabledProviders.set(settings, ["company"]);
	await expect(session.prompt("Continue")).rejects.toThrow(
		"The company model provider is disabled. Re-enable it in settings or use /model to select a different model.",
	);
	expect(session.model).toMatchObject({ provider: "company", id: model.id });
});
