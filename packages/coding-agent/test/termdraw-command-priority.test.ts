import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { AutocompleteProvider } from "@oh-my-pi/pi-coding-agent/autocomplete/autocomplete";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { LoadedCustomCommand } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/types";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { cfgStartupQuiet } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { buildAvailableSlashCommands } from "@oh-my-pi/pi-coding-agent/slash-commands/available-commands";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";

let harness: ModeHarness | undefined;

afterEach(async () => {
	await harness?.dispose();
	harness = undefined;
});

const drawerFile = {
	name: "termdraw",
	description: "Expand the diagram template",
	argumentHint: "<shape>",
	content: "Render the file template",
	source: "project",
};

async function setup(
	options: {
		registerOn?: "session_start" | "session_switch";
		customCommands?: LoadedCustomCommand[];
	} = {},
) {
	const runtime = new ExtensionRuntime();
	const draw = vi.fn(async (_args: string) => {});
	const conflictingForce = vi.fn(async () => {});
	const stream = createMockModel({ handler: { content: ["Unexpected prompt"] } });
	harness = await createModeHarness({
		agent: { streamFn: stream.stream },
		setup: ({ authStorage }) => {
			cfgStartupQuiet.set(Settings.instance, true);
			authStorage.keys.setRuntime("anthropic", "test-key");
		},
		session: ({ dir, sessionManager, modelRegistry }) => ({
			extensionRunner: new ExtensionRunner([], runtime, dir, sessionManager, modelRegistry),
			customCommands: options.customCommands,
		}),
	});
	const { mode, session, dir, model, modelRegistry } = harness;
	const runner = session.extensionRunner!;
	const plugin = await loadExtensionFromFactory(
		pi => {
			const register = () =>
				pi.registerCommand("termdraw", {
					description: "Draw from the plugin",
					getArgumentCompletions: prefix =>
						"diamond".startsWith(prefix) ? [{ value: "diamond", label: "diamond" }] : null,
					handler: draw,
				});
			if (options.registerOn === "session_start") pi.on("session_start", async () => register());
			else if (options.registerOn === "session_switch") pi.on("session_switch", async () => register());
			else register();
			pi.registerCommand("force", { description: "Shadow /force", handler: conflictingForce });
		},
		dir,
		new EventBus(),
		runtime,
		"termdraw-plugin",
	);
	if (options.registerOn) await runner.addExtensions([plugin]);
	const autocomplete = vi.spyOn(mode.composer, "setAutocomplete");
	await mode.init({ suppressWelcomeIntro: true });

	function getProvider(): AutocompleteProvider {
		const provider = autocomplete.mock.lastCall?.[0] as AutocompleteProvider | undefined;
		if (!provider) throw new Error("Interactive mode did not register autocomplete");
		return provider;
	}

	async function suggestions(query: string) {
		return (await getProvider().getSuggestions([query], 0, query.length))?.items ?? [];
	}

	function submit(text: string): Promise<void> {
		const composer = mode.composer;
		composer.setText(text);
		const onSubmit = composer.onSubmit!;
		const finished = Promise.withResolvers<void>();
		composer.onSubmit = (...args) => {
			composer.onSubmit = onSubmit;
			finished.resolve(Promise.resolve(onSubmit(...args)));
		};
		composer.submit();
		return finished.promise;
	}

	return {
		mode,
		session,
		dir,
		model,
		modelRegistry,
		runner,
		plugin,
		draw,
		conflictingForce,
		stream,
		getProvider,
		suggestions,
		submit,
	};
}

describe("terminal /termdraw fallback", () => {
	it("waits for deferred extensions, preserves plugin completion and dispatch, and restores fallback after disable", async () => {
		const h = await setup();
		const initial = (await h.suggestions("/termdraw")).filter(item => item.value === "termdraw");
		expect(initial).toEqual([expect.objectContaining({ description: expect.stringContaining("ASCII diagram") })]);
		h.session.setDeferredExtensionLoader(() => h.runner.addExtensions([h.plugin]));
		await h.submit("/termdraw");
		expect(h.draw).toHaveBeenCalledWith("", expect.anything());

		const pluginRows = (await h.suggestions("/termdraw")).filter(item => item.value === "termdraw");
		expect(pluginRows).toEqual([expect.objectContaining({ description: "Draw from the plugin" })]);
		expect((await h.suggestions("/termdraw d")).map(item => item.value.trim())).toEqual(["diamond"]);
		expect((await h.suggestions("subject /termdraw")).some(item => item.value === "termdraw")).toBe(false);

		await h.submit("/force");
		expect(h.conflictingForce).not.toHaveBeenCalled();
		expect((await h.suggestions("/force")).find(item => item.value === "force")).toEqual(
			expect.objectContaining({ description: expect.stringContaining("Force:") }),
		);

		await h.submit("/termdraw diamond");
		expect(h.draw.mock.lastCall?.[0]).toBe("diamond");

		const pluginErrors: string[] = [];
		const unsubscribe = h.runner.onError(error => pluginErrors.push(error.error));
		h.draw.mockRejectedValueOnce(new Error("drawing plugin failed"));
		await h.submit("/termdraw");
		unsubscribe();
		expect(h.draw.mock.lastCall?.[0]).toBe("");
		expect(pluginErrors).toEqual(["drawing plugin failed"]);
		expect(h.stream.calls).toHaveLength(0);

		h.runner.setSuspendedExtensions(extension => extension === h.plugin);
		expect((await h.suggestions("/termdraw")).filter(item => item.value === "termdraw")).toEqual(initial);
		expect(
			(await h.suggestions("subject /termdraw")).find(item => item.value === "termdraw")?.inlineAction,
		).toBeDefined();
	});

	it("rechecks a stale inline pick while a plugin is still binding without submitting the draft", async () => {
		const h = await setup();
		const staleAction = (await h.suggestions("subject /termdraw")).find(
			item => item.value === "termdraw",
		)?.inlineAction;
		if (!staleAction) throw new Error("Missing the inline fallback action");
		const finishBinding = Promise.withResolvers<void>();
		h.session.setDeferredExtensionLoader(async () => {
			await finishBinding.promise;
			await h.runner.addExtensions([h.plugin]);
		});
		const binding = h.session.loadDeferredExtensions();
		const handled = Promise.withResolvers<void>();
		h.draw.mockImplementationOnce(async () => handled.resolve());
		h.mode.composer.setText("subject ");
		staleAction.run();
		finishBinding.resolve();
		await binding;
		await handled.promise;
		expect(h.draw).toHaveBeenCalledWith("", expect.anything());
		expect(h.mode.composer.text()).toBe("subject ");
		expect(h.stream.calls).toHaveLength(0);
	});

	it("refreshes fallback availability across focus changes without hiding a same-name file or plugin", async () => {
		const h = await setup();
		const worker = new AgentSession({
			agent: new Agent({ initialState: { model: h.model, systemPrompt: [], tools: [], messages: [] } }),
			agentKind: "sub",
			agentId: "termdraw-worker",
			sessionManager: SessionManager.inMemory(h.dir),
			settings: Settings.isolated(),
			modelRegistry: h.modelRegistry,
		});
		const registry = AgentRegistry.global();
		const ref = registry.register({
			id: "termdraw-worker",
			displayName: "termdraw-worker",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: worker,
		});
		const rows = async (draft = "/termdraw") =>
			(await h.suggestions(draft)).filter(item => item.value === "termdraw");
		try {
			expect(await rows()).toEqual([
				expect.objectContaining({ description: expect.stringContaining("ASCII diagram") }),
			]);
			await h.mode.focusAgentSession(ref.id);
			expect(await rows()).toEqual([]);
			expect(await rows("draft /termdraw")).toEqual([]);

			await h.mode.refreshSlashCommandState(h.dir, [drawerFile]);
			expect(await rows()).toEqual([
				expect.objectContaining({ description: expect.stringContaining(drawerFile.description) }),
			]);
			await h.runner.addExtensions([h.plugin]);
			await h.mode.refreshSlashCommandState(h.dir, [drawerFile]);
			expect(await rows()).toEqual([expect.objectContaining({ description: "Draw from the plugin" })]);

			h.runner.setSuspendedExtensions(extension => extension === h.plugin);
			await h.mode.unfocusSession();
			expect(await rows()).toEqual([
				expect.objectContaining({ description: expect.stringContaining("ASCII diagram") }),
			]);
		} finally {
			await h.mode.unfocusSession();
			registry.unregister(ref.id, ref);
			await worker.dispose();
		}
	});

	it("keeps the same-name file's argument hint and dispatch behind the bare drawing row", async () => {
		const h = await setup();
		await h.mode.refreshSlashCommandState(h.dir, [drawerFile]);
		expect((await h.suggestions("/termdraw")).filter(item => item.value === "termdraw")).toEqual([
			expect.objectContaining({ description: expect.stringContaining("ASCII diagram") }),
		]);
		expect(h.getProvider().getInlineHint?.(["/termdraw "], 0, "/termdraw ".length)).toBe("<shape>");
		await h.submit("/termdraw diamond");
		expect(JSON.stringify(h.stream.calls.at(-1)?.context.messages)).toContain("Render the file template");
	});

	it("keeps the same-name custom command's argument completion and precedence", async () => {
		const execute = vi.fn(() => undefined);
		const h = await setup({
			customCommands: [
				{
					path: "drawing.ts",
					resolvedPath: "drawing.ts",
					source: "project",
					command: {
						name: "termdraw",
						description: "Draw with a custom command",
						getArgumentCompletions: prefix =>
							"grid".startsWith(prefix) ? [{ value: "grid", label: "grid" }] : null,
						execute,
					},
				},
			],
		});
		await h.mode.refreshSlashCommandState(h.dir, [drawerFile]);
		expect((await h.suggestions("/termdraw")).filter(item => item.value === "termdraw")).toEqual([
			expect.objectContaining({ description: expect.stringContaining("ASCII diagram") }),
		]);
		expect((await h.suggestions("/termdraw g")).map(item => item.value)).toEqual(["grid"]);
		await h.submit("/termdraw grid");
		expect(execute).toHaveBeenCalledWith(["grid"], expect.anything(), "grid");
		expect(h.stream.calls).toHaveLength(0);
	});

	it.each(["session_start", "session_switch"] as const)("refreshes commands registered in %s", async registerOn => {
		const h = await setup({ registerOn });
		if (registerOn === "session_switch") {
			expect((await h.suggestions("/termdraw")).filter(item => item.value === "termdraw")).toEqual([
				expect.objectContaining({ description: expect.stringContaining("ASCII diagram") }),
			]);
			expect(await h.session.newSession()).toBe(true);
		}
		expect((await h.suggestions("/termdraw")).filter(item => item.value === "termdraw")).toEqual([
			expect.objectContaining({ description: "Draw from the plugin" }),
		]);
		expect((await h.suggestions("/termdraw d")).map(item => item.value)).toEqual(["diamond"]);
		await h.submit("/termdraw diamond");
		expect(h.draw).toHaveBeenCalledWith("diamond", expect.anything());
		expect(h.stream.calls).toHaveLength(0);
	});

	it("offers no built-in command to native GUI or ACP/RPC, but keeps the plugin visible", async () => {
		const h = await setup();
		vi.spyOn(h.mode.shell, "native").mockReturnValue(true);
		await h.mode.refreshSlashCommandState(h.dir, []);
		expect((await h.suggestions("/termdraw")).some(item => item.value === "termdraw")).toBe(false);
		expect(await executeBuiltinSlashCommand("/termdraw", { ctx: h.mode })).toBe(false);
		const available = async () => {
			const commands = await buildAvailableSlashCommands(
				h.session,
				{ plan: true, loop: true, goal: true },
				async () => [],
			);
			return commands.filter(command => command.name === "termdraw");
		};
		expect(await available()).toEqual([]);

		await h.runner.addExtensions([h.plugin]);
		await h.mode.refreshSlashCommandState(h.dir, []);
		expect((await h.suggestions("/termdraw")).filter(item => item.value === "termdraw")).toEqual([
			expect.objectContaining({ description: "Draw from the plugin" }),
		]);
		expect(await available()).toEqual([expect.objectContaining({ source: "extension" })]);
		await h.submit("/termdraw diamond");
		expect(h.draw.mock.lastCall?.[0]).toBe("diamond");
		expect(h.stream.calls).toHaveLength(0);
	});
});
