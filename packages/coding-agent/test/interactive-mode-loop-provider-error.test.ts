import { expect, it, vi } from "bun:test";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import type { SubmittedUserInput } from "@oh-my-pi/pi-coding-agent/modes/types";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import * as usage from "@oh-my-pi/pi-coding-agent/session/software-usage";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { submitDraft } from "./helpers/tcodingagen16";
import { createModeHarness } from "./helpers/tcodingagen19";
import { withEnv } from "./helpers/Ucodingagen4";

it.each([
	['/loopn "Manual first" "Automatic second"', "Automatic second"],
	["/loop Manual first", "Manual first"],
] as const)("%s sends automatic turns without reporting them as local usage", async (command, nextPrompt) => {
	await withEnv({ OMP_OFFLINE: undefined }, async () => {
		using report = vi.spyOn(usage, "reportDailyOmpUsage").mockResolvedValue(false);
		const model = createMockModel({ handler: { content: ["done"] } });
		const { mode, session, ...h } = await createModeHarness({
			setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
			agent: { getApiKey: () => "test-key", convertToLlm, streamFn: model.stream },
			session: () => ({
				settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, "todo.enabled": false }),
			}),
		});
		let pendingInput: Promise<SubmittedUserInput> | undefined;
		const dispatch = async (input: SubmittedUserInput) => {
			await submitInteractiveInput(mode, session, input);
			await session.waitForIdle();
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await promise;
		};
		try {
			await mode.init({ suppressWelcomeIntro: true });
			pendingInput = mode.getUserInput();
			await submitDraft(mode.composer, command);
			await dispatch(await pendingInput);
			expect(model.calls).toHaveLength(1);
			expect(report).toHaveBeenCalledTimes(1);

			pendingInput = mode.getUserInput();
			const automatic = await withTimeout(pendingInput, 2000, "next loop turn did not arrive");
			expect(automatic.text).toBe(nextPrompt);
			await dispatch(automatic);
			expect(model.calls).toHaveLength(2);
			expect(report).toHaveBeenCalledTimes(1);

			if (command.startsWith("/loopn ")) {
				// Keep the original loop's starting branch and first completed item but remove its latest reply.
				const replies = session.sessionManager
					.getBranch()
					.filter(entry => entry.type === "message" && entry.message.role === "assistant");
				expect(replies).toHaveLength(2);
				expect(await session.navigateTree(replies[0]!.id, { requireIdle: true, exactLeaf: true })).toMatchObject({
					cancelled: false,
				});
				vi.useFakeTimers();
				try {
					let next: SubmittedUserInput | undefined;
					pendingInput = mode.getUserInput();
					void pendingInput.then(input => (next = input));
					vi.advanceTimersByTime(800);
					await Promise.resolve();
					expect(mode.loopNActive).toBe(false);
					expect(next).toBeUndefined();
				} finally {
					vi.useRealTimers();
				}
			}
		} finally {
			mode.disableLoopMode();
			mode.onInputCallback?.({ text: "", cancelled: true, started: false });
			await pendingInput;
			await h.dispose();
		}
	});
});

it("pauses an armed loop after a terminal provider error instead of duplicating its @file attachment", async () => {
	const model = createMockModel({
		responses: [
			{
				content: [],
				stopReason: "error",
				errorMessage: "This request would exceed your account's rate limit. Please try again later.",
			},
		],
	});
	const { mode, session, dir, ...h } = await createModeHarness({
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		agent: { getApiKey: () => "test-key", convertToLlm, streamFn: model.stream },
		session: () => ({
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, "todo.enabled": false }),
		}),
	});
	let pendingInput: Promise<SubmittedUserInput> | undefined;
	try {
		await mode.init({ suppressWelcomeIntro: true });
		await Bun.write(path.join(dir, "task.md"), "Implement the task.\n");
		mode.loopModeEnabled = true;
		mode.loopPrompt = "@task.md";
		await session.prompt("@task.md");
		await session.waitForIdle();

		vi.useFakeTimers();
		const submitted: SubmittedUserInput[] = [];
		pendingInput = mode.getUserInput();
		void pendingInput.then(input => submitted.push(input));
		vi.advanceTimersByTime(800);
		await Promise.resolve();
		await Promise.resolve();
		expect(submitted).toHaveLength(0);
		expect(mode.loopModePaused).toBe(true);
		expect(mode.loopPrompt).toBeUndefined();
		const mentions = session.sessionManager
			.getBranch()
			.filter(entry => entry.type === "message" && entry.message.role === "fileMention");
		expect(mentions).toHaveLength(1);
	} finally {
		mode.disableLoopMode();
		mode.onInputCallback?.({ text: "", cancelled: true, started: false });
		await pendingInput;
		vi.useRealTimers();
		await h.dispose();
	}
});

it("fork regression: stops /loopn after a terminal provider error without sending the next prompt", async () => {
	const model = createMockModel({
		responses: [
			{
				content: [],
				stopReason: "error",
				errorMessage: "This request would exceed your account's rate limit. Please try again later.",
			},
		],
	});
	const { mode, session, ...h } = await createModeHarness({
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		agent: { getApiKey: () => "test-key", convertToLlm, streamFn: model.stream },
		session: () => ({
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, "todo.enabled": false }),
		}),
	});
	let pendingInput: Promise<SubmittedUserInput> | undefined;
	try {
		await mode.init({ suppressWelcomeIntro: true });
		pendingInput = mode.getUserInput();
		await submitDraft(mode.composer, '/loopn "Inspect the task" "Send the follow-up"');
		expect(mode.loopNActive).toBe(true);
		const input = await pendingInput;
		expect(input.text).toBe("Inspect the task");
		try {
			await session.prompt(input.text, { expandPromptTemplates: input.expandPromptTemplates });
		} finally {
			mode.finishPendingSubmission(input);
		}
		await session.waitForIdle();

		vi.useFakeTimers();
		const submitted: SubmittedUserInput[] = [];
		pendingInput = mode.getUserInput();
		void pendingInput.then(next => submitted.push(next));
		vi.advanceTimersByTime(800);
		await Promise.resolve();
		await Promise.resolve();
		expect(submitted).toHaveLength(0);
		expect(mode.loopNActive).toBe(false);
		expect(mode.loopModeEnabled).toBe(false);
		expect(mode.loopPrompt).toBeUndefined();
	} finally {
		mode.disableLoopMode();
		mode.onInputCallback?.({ text: "", cancelled: true, started: false });
		await pendingInput;
		vi.useRealTimers();
		await h.dispose();
	}
});
