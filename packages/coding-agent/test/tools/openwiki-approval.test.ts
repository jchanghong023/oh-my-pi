import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { getOpenWikiConfigDirectory } from "@oh-my-pi/pi-coding-agent/openwiki/home";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { OPENWIKI_QUERY_TOOLS, type OpenWikiQueryName } from "@oh-my-pi/pi-coding-agent/tools/openwiki";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { git } from "../helpers/tcodingagen38";
import { resultText, toolSession } from "../helpers/ucodingagen7";

const PAGE = "openwiki/guides/setup.md";

type WikiFixture = { root: string; agentDir: string; settings: Settings };

async function fixture(temp: TempDir, overrides: Record<string, unknown>, linked = false): Promise<WikiFixture> {
	const repo = temp.join("project");
	await Bun.write(path.join(repo, PAGE), "# Project\n\n## Setup\n\nUse the sample configuration.\n");
	await git(repo, ["init", "-q"]);
	const root = await fs.realpath(repo);
	const agentDir = temp.join("agent");
	const registry = path.join(getOpenWikiConfigDirectory(agentDir), "wiki-workspaces.json");
	if (linked) {
		const member = temp.join("lab");
		await Bun.write(path.join(root, "openwiki/.last-update.json"), "{}");
		await Bun.write(path.join(member, "openwiki/.last-update.json"), "{}");
		await Bun.write(path.join(member, PAGE), "# Laboratory\n\n## Setup\n\nRun the calibration worksheet.\n");
		await git(member, ["init", "-q"]);
		await Bun.write(
			registry,
			JSON.stringify({
				version: 1,
				wikis: [
					{ id: "project", name: "Project", root },
					{ id: "lab", name: "Lab", root: await fs.realpath(member) },
				],
				workspaces: [{ id: "guides", name: "Guides", wikis: ["project", "lab"] }],
				active: [],
			}),
		);
	}
	const settings = await Settings.loadIsolated({
		cwd: root,
		agentDir,
		inMemory: true,
		overrides: { "openwiki.tools.enabled": true, ...overrides },
	});
	return { root, agentDir, settings };
}

async function withTool(
	{ root, agentDir, settings }: WikiFixture,
	name: OpenWikiQueryName,
	run: (execute: (args: object, signal?: AbortSignal) => Promise<string>, prompts: string[]) => Promise<void>,
) {
	const storage = createInMemoryAuthStorage();
	try {
		const models = new ModelRegistry(storage, undefined, { settings });
		const session = SessionManager.inMemory(root);
		const runner = new ExtensionRunner([], new ExtensionRuntime(), agentDir, session, models);
		const prompts: string[] = [];
		const select = async (message: string, choices: string[]) => {
			prompts.push(message);
			return prompts.length === 1 ? "Deny" : choices.includes("Approve Once") ? "Approve Once" : "Approve";
		};
		runner.initialize(
			{} as Parameters<ExtensionRunner["initialize"]>[0],
			{} as Parameters<ExtensionRunner["initialize"]>[1],
			undefined,
			{ select } as unknown as ExtensionUIContext,
		);
		const tool = OPENWIKI_QUERY_TOOLS[name](toolSession(root, { settings }));
		if (!tool) throw new Error(`${name} is disabled`);
		const wrapper = new ExtensionToolWrapper(tool, runner);
		const context = { sessionManager: session, modelRegistry: models, settings } as unknown as AgentToolContext;
		let call = 0;
		await run(
			async (args, signal) => resultText(await wrapper.execute(`wiki-${++call}`, args, signal, undefined, context)),
			prompts,
		);
	} finally {
		storage.close();
	}
}

it("asks to read the resolved wiki page under Ask and remember", async () => {
	await using temp = await TempDir.create("@omp-wiki-approval-");
	const setup = await fixture(temp, { "tools.approvalMode": "always-ask-cached" });
	await withTool(setup, "openwiki_read", async (execute, prompts) => {
		const args = { page: PAGE, sections: ["setup"] };
		await expect(execute(args)).rejects.toThrow("denied by user");
		expect(prompts[0]).toContain(path.join(setup.root, PAGE));
		expect(await execute(args)).toContain("Use the sample configuration.");
	});
});

it("asks for the full linked wiki search scope when it includes a restricted folder", async () => {
	await using temp = await TempDir.create("@omp-wiki-approval-");
	const restricted = temp.join("lab", "openwiki", "guides");
	const setup = await fixture(temp, { "tools.approvalMode": "yolo", "tools.restrictedFolders": [restricted] }, true);
	await withTool(setup, "openwiki_search", async (execute, prompts) => {
		const cancelled = AbortSignal.abort(new Error("Search cancelled"));
		await expect(execute({ query: "calibration" }, cancelled)).rejects.toThrow("Search cancelled");
		await expect(execute({ query: "calibration", workspace: "unavailable" })).rejects.toThrow("invalid_state:");
		expect(prompts).toEqual([]);
		await expect(execute({ query: "calibration" })).rejects.toThrow("denied by user");
		expect(prompts[0]).toContain("Restricted folder:");
		expect(prompts[0]).toContain(path.join(await fs.realpath(temp.join("lab")), "openwiki"));
		expect(await execute({ query: "calibration" })).toContain("Run the calibration worksheet.");
	});
	await withTool(setup, "openwiki_read", async (execute, prompts) => {
		const args = { page: PAGE, sections: ["setup"], wiki: "lab" };
		await expect(execute(args)).rejects.toThrow("denied by user");
		expect(prompts[0]).toContain(path.join(await fs.realpath(temp.join("lab")), PAGE));
		expect(await execute(args)).toContain("Run the calibration worksheet.");
	});
});
