import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { cfgStartupQuiet } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { gate } from "./helpers/tcodingagen16";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";

let harness: ModeHarness | undefined;

afterEach(async () => {
	await harness?.dispose();
	harness = undefined;
});

async function setup(factory?: ExtensionFactory) {
	const runtime = new ExtensionRuntime();
	harness = await createModeHarness({
		setup: () => {
			cfgStartupQuiet.set(Settings.instance, true);
		},
		session: ({ dir, sessionManager, modelRegistry }) => ({
			extensionRunner: new ExtensionRunner([], runtime, dir, sessionManager, modelRegistry),
		}),
	});
	const { mode, session, term, dir } = harness;
	if (factory) {
		const extension = await loadExtensionFromFactory(factory, dir, new EventBus(), runtime, "submission-test");
		await session.extensionRunner!.addExtensions([extension]);
	}
	const autocomplete = vi.spyOn(mode.composer, "setAutocomplete");
	await mode.init({ suppressWelcomeIntro: true });
	mode.shell.focus(mode.composer.field);
	return { mode, session, term, autocomplete };
}

function pressEnter({ mode, term }: Pick<ModeHarness, "mode" | "term">): Promise<void> {
	const composer = mode.composer;
	const onSubmit = composer.onSubmit!;
	const finished = Promise.withResolvers<void>();
	composer.onSubmit = (...args) => {
		composer.onSubmit = onSubmit;
		finished.resolve(Promise.resolve(onSubmit(...args)));
	};
	term.press("enter");
	return finished.promise;
}

describe("editor submissions", () => {
	it.each(["/requirements", "/solution"])(
		"returns a stale %s submission without entering the next session",
		async command => {
			const blocked = gate();
			const h = await setup(pi => pi.on("input", blocked.hold));
			const prompt = vi.spyOn(h.session, "prompt").mockResolvedValue(true);
			const text = `${command} Investigate the original project's IR`;
			h.mode.composer.setText(text);
			const submitted = pressEnter(h);
			try {
				await blocked.entered;
				expect(await h.session.newSession()).toBe(true);
				h.mode.composer.setText("new session draft");
			} finally {
				blocked.release();
				await submitted;
			}

			expect(h.session.getVibeModeState()?.enabled).not.toBe(true);
			expect(prompt).not.toHaveBeenCalled();
			expect(h.mode.composer.text()).toBe(`${text}\n\nnew session draft`);
			await h.term.waitFor(rows => rows.some(row => row.includes("document mode command returned to the editor")));
		},
	);

	it("keeps both drafts' recordings and images when the branch changes during an input hook", async () => {
		const blocked = gate();
		const h = await setup(pi => pi.on("input", blocked.hold));
		const manager = h.session.sessionManager;
		const root = manager.appendMessage({ role: "user", content: "root", timestamp: Date.now() });
		manager.appendMessage({ role: "user", content: "old branch", timestamp: Date.now() });
		const { composer } = h.mode;
		const attach = (name: string) => {
			const data = Buffer.from(name).toString("base64");
			const audio = { type: "audio" as const, data, mimeType: "audio/mpeg" };
			const image = { type: "image" as const, data, mimeType: "image/png" };
			composer.attachAudio(audio, { link: `${name}.mp3` });
			composer.attachImage(image, { link: `${name}.png` });
			return { audio, image };
		};
		composer.setText("/requirements original ");
		const original = attach("original");
		const submitted = pressEnter(h);
		let newer;
		try {
			await blocked.entered;
			manager.branch(root);
			composer.setText("newer ");
			newer = attach("newer");
		} finally {
			blocked.release();
			await submitted;
		}
		expect(composer.pendingAudios).toEqual([newer.audio, original.audio]);
		expect(composer.pendingAudioLinks).toEqual(["newer.mp3", "original.mp3"]);
		expect(composer.pendingImages).toEqual([newer.image, original.image]);
		expect(composer.pendingImageLinks).toEqual(["newer.png", "original.png"]);
		expect(composer.richText().filter(part => typeof part !== "string")).toMatchObject([
			{ type: "audio", n: 2, link: "original.mp3" },
			{ type: "image", n: 2 },
			{ type: "audio", n: 1, link: "newer.mp3" },
			{ type: "image", n: 1 },
		]);
	});

	it.each(["session_start", "session_switch"] as const)("refreshes plugin commands registered in %s", async event => {
		const handler = vi.fn(async (_args: string) => {});
		const h = await setup(pi => {
			const register = async () => {
				pi.registerCommand("plugin-command", {
					description: "Run an extension command",
					getArgumentCompletions: prefix =>
						"inspect".startsWith(prefix) ? [{ value: "inspect", label: "inspect" }] : null,
					handler,
				});
			};
			if (event === "session_start") pi.on("session_start", register);
			else pi.on("session_switch", register);
		});

		const command = "/plugin-command";
		if (event === "session_switch") {
			const previousProvider = h.autocomplete.mock.lastCall?.[0];
			if (!previousProvider) throw new Error("Interactive mode did not register autocomplete");
			const before = await previousProvider.getSuggestions([command], 0, command.length);
			expect(before?.items.some(item => item.value === "plugin-command") ?? false).toBe(false);
			expect(await h.session.newSession()).toBe(true);
		}
		const provider = h.autocomplete.mock.lastCall?.[0];
		if (!provider) throw new Error("Interactive mode did not register autocomplete");
		const result = await provider.getSuggestions([command], 0, command.length);
		expect(result?.items).toContainEqual(expect.objectContaining({ value: "plugin-command" }));
		const argument = `${command} i`;
		const argumentMatches = await provider.getSuggestions([argument], 0, argument.length);
		expect(argumentMatches?.items.map(item => item.value)).toEqual(["inspect"]);
		h.mode.composer.setText(`${command} inspect`);
		h.mode.shell.focus(h.mode.composer.field);
		await pressEnter(h);
		expect(handler).toHaveBeenCalledWith("inspect", expect.anything());
	});
});
