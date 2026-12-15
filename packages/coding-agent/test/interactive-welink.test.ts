import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { decodeSixelToPng } from "@oh-my-pi/pi-natives";
import { encodeArchive } from "@oh-my-pi/pi-utils/ar";
import { AsyncJobManager } from "../src/async/job-manager";
import { parseArgs } from "../src/cli/args";
import { buildSampleImage } from "../src/modes/view-model/apps/debug/protocol-probe";
import * as transfer from "../src/welink/green-trans";
import { mainChatSender, startWeLink } from "../src/welink";
import { installReplyFormat, startYellowChat, watchFinalAnswers } from "../src/welink/yellow-chat";
import { useModeHarness } from "./helpers/tcodingagen19";
import { withEnv } from "./helpers/Ucodingagen4";

describe("WeLink main chat", () => {
	const h = useModeHarness({
		setup: ({ authStorage }) => {
			authStorage.keys.setRuntime("anthropic", "test-key");
		},
	});
	it("adds a single request-only developer message while WeLink takeover is on", async () => {
		const mock = createMockModel({ responses: Array.from({ length: 4 }, () => ({ content: ["Done"] })) });
		h.session.agent.streamFn = mock.stream;
		let on = false;
		const remove = installReplyFormat(h.session.agent, () => on);
		try {
			for (const enabled of [false, true, true, false]) {
				on = enabled;
				await h.session.prompt("hello");
			}
			const reminder = mock.calls[1].context.messages.at(-1)!;
			expect(reminder.role).toBe("developer");
			const matches = (m: { role: string; content?: unknown }) =>
				m.role === "developer" && m.content === reminder.content;
			expect(mock.calls.map(call => call.context.messages.filter(matches).length)).toEqual([0, 1, 1, 0]);
			expect(h.session.messages.some(matches)).toBe(false);
		} finally {
			remove();
		}
	});

	it("keeps /welink local from the first submission even when connection setup fails", async () => {
		const mock = createMockModel({ responses: [{ content: ["unexpected model reply"] }] });
		h.session.agent.streamFn = mock.stream;
		await withEnv({ WELINK_DB_KEY: undefined }, () =>
			h.mode.init({ suppressWelcomeIntro: true, beforeSubmitReady: () => startYellowChat(h.mode) }),
		);
		const warn = vi.spyOn(h.mode, "showWarning");
		h.mode.composer.setText("/welink on");
		h.term.press("enter");
		await h.term.waitFor(() => warn.mock.calls.some(([message]) => message.includes("WELINK_DB_KEY")));
		expect(mock.calls).toHaveLength(0);
	});

	it("keeps local queue requests in the editor during takeover without blocking controls", async () => {
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const mock = createMockModel({
			responses: [
				async () => {
					started.resolve();
					await finish.promise;
					return { content: ["First answer"] };
				},
				{ content: ["Follow-up answer"] },
			],
		});
		h.session.agent.streamFn = mock.stream;
		let takeover = true;
		h.mode.yellowChat = {
			get on() {
				return takeover;
			},
			command(args) {
				if (args === "off") takeover = false;
			},
			clear() {},
		};
		await h.mode.init({ suppressWelcomeIntro: true });
		const run = h.session.prompt("Already running");
		try {
			await started.promise;
			const request = "/queue Local follow-up";
			for (const key of ["enter", "ctrl+q"]) {
				h.mode.composer.setText(request);
				h.term.press(key);
				await h.term.settle();
				expect(h.mode.composer.text()).toBe(request);
				expect(h.session.agent.peekFollowUpQueue()).toHaveLength(0);
			}
			expect(h.term.text()).toContain("/welink off");

			h.mode.composer.setText("/display clean");
			h.term.press("enter");
			await h.term.waitFor(() => h.mode.displayMode === "clean");

			h.mode.composer.setText("/settings unexpected");
			h.term.press("enter");
			await h.term.settle();
			expect(h.mode.composer.text()).toBe("/settings unexpected");
			expect(h.session.agent.peekSteeringQueue()).toHaveLength(0);

			h.mode.composer.setText("/switch");
			h.term.press("enter");
			await h.term.waitFor(rows => rows.some(row => /switch model/i.test(row)));
			h.term.press("escape");
			await h.term.settle();

			h.mode.composer.setText("/welink off");
			h.term.press("enter");
			await h.term.waitFor(() => !takeover);
			h.mode.composer.setText(request);
			h.term.press("enter");
			await h.term.waitFor(() => h.session.agent.peekFollowUpQueue().length > 0);
			expect(JSON.stringify(h.session.agent.peekFollowUpQueue())).toContain("Local follow-up");
		} finally {
			finish.resolve();
			await run;
		}
	});

	it("submits the received task to the main model while preserving the local draft", async () => {
		const mock = createMockModel({ responses: [{ content: ["WeLink test completed"] }] });
		h.session.agent.streamFn = mock.stream;
		await h.mode.init({ suppressWelcomeIntro: true });
		h.mode.composer.setText("unfinished local draft");
		vi.spyOn(h.session.settings, "getAgentDir").mockReturnValue(h.dir);
		const zip = Buffer.from(await encodeArchive("zip", [["task.md", "WeLink test request"]]));
		vi.spyOn(transfer, "createCollector").mockReturnValue(async (_, save) => save(zip));
		startWeLink(h.mode);
		await h.term.waitFor(rows => rows.join("\n").includes("WeLink test completed"));
		expect(mock.calls).toHaveLength(1);
		expect(JSON.stringify(mock.calls[0].context.messages)).toContain("WeLink test request");
		expect(h.mode.composer.text()).toBe("unfinished local draft");
	});
	it("renders an image-only WeLink message with a numbered chip and a decodable SIXEL preview", async () => {
		Object.assign(h.term.memory.options.env!, { PI_FORCE_IMAGE_PROTOCOL: "sixel" });
		h.session.agent.streamFn = createMockModel({ responses: [{ content: ["Done"] }] }).stream;
		await h.mode.init({ suppressWelcomeIntro: true });
		const { base64, mimeType } = buildSampleImage();
		await mainChatSender(h.mode, () => true)({ text: "", images: [{ type: "image", data: base64, mimeType }] }, () =>
			h.mode.showStatus("WeLink 收到新消息"),
		);
		const preview = () => /\x1bP[^\x1b]*?q[^\x1b]*\x1b\\/.exec(h.term.memory.output.join(""))?.[0];
		await h.term.waitFor(() => !!preview());
		expect(h.term.text()).toContain("#1");
		const png = decodeSixelToPng(Buffer.from(preview()!));
		const { width, height } = await new Bun.Image(png).metadata();
		expect(width / height).toBeCloseTo(192 / 128, 1);
	});

	it("steers a running main turn without waiting for its response", async () => {
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const mock = createMockModel({
			responses: [
				async () => {
					started.resolve();
					await finish.promise;
					return { content: ["First answer"] };
				},
				{ content: ["Steer accepted"] },
			],
		});
		h.session.agent.streamFn = mock.stream;
		await h.mode.init({ suppressWelcomeIntro: true });
		vi.spyOn(h.session.settings, "getAgentDir").mockReturnValue(h.dir);
		const zip = Buffer.from(await encodeArchive("zip", [["task.md", "Change direction"]]));
		vi.spyOn(transfer, "createCollector").mockReturnValue(async (_, save) => save(zip));
		const run = h.session.prompt("Initial task");
		try {
			await started.promise;
			startWeLink(h.mode);
			await h.term.waitFor(() => h.session.agent.peekSteeringQueue().length > 0);
			expect(JSON.stringify(h.session.agent.peekSteeringQueue())).toContain("Change direction");
			expect(h.session.agent.peekFollowUpQueue()).toHaveLength(0);
		} finally {
			finish.resolve();
			await run;
		}
	});
});

describe("WeLink while main waits on background work", () => {
	let jobs: AsyncJobManager;
	const h = useModeHarness({
		setup: ({ authStorage }) => {
			authStorage.keys.setRuntime("anthropic", "test-key");
		},
		session: () => {
			jobs = new AsyncJobManager({});
			return { agentId: "Main", asyncJobManager: jobs };
		},
	});

	it("wakes main with a literal steer and never replies with the answer cancelled by Esc", async () => {
		const mock = createMockModel({
			responses: [
				{ content: ["Waiting for the job"] },
				{ content: ["Still waiting"] },
				{ content: ["Next answer"] },
			],
		});
		h.session.agent.streamFn = mock.stream;
		await h.mode.init({ suppressWelcomeIntro: true });
		const sent: string[] = [];
		using answers = watchFinalAnswers(
			h.session,
			() => !!h.session.getAsyncJobSnapshot()?.running.length,
			text => sent.push(text),
		);
		h.mode.yellowChat = {
			on: true,
			cancelAnswer: answers.cancel,
			command: () => {
				throw new Error("Remote control command ran");
			},
		};
		const gate = Promise.withResolvers<string>();
		jobs.register("bash", "background job", () => gate.promise, { ownerId: "Main" });
		try {
			await h.session.prompt("Start work");
			await h.term.waitFor(() => h.mode.eventController.isAwaitingAsyncWork());
			let admissions = 0;
			await mainChatSender(h.mode, () => true)({ text: "/welink off", images: [] }, () => admissions++);
			await h.term.waitFor(() => mock.calls.length === 2 && h.mode.eventController.isAwaitingAsyncWork());
			expect(admissions).toBe(1);
			expect(JSON.stringify(mock.calls[1].context.messages)).toContain("/welink off");
			h.term.press("escape");
			await h.term.waitFor(() => !h.session.isRunActive);
			gate.resolve("finished");
			await jobs.waitForAll();
			await jobs.drainDeliveries();
			await h.session.waitForRunEnd();
			expect(sent).toEqual([]);
			await h.session.prompt("Next request");
			await h.session.waitForRunEnd();
			expect(sent).toEqual(["Next answer"]);
		} finally {
			gate.resolve("finished");
			await jobs.dispose();
		}
	});
});

it("rejects --welink without the company environment, even alongside --offline", async () => {
	const cli = path.resolve(import.meta.dir, "../src/cli.ts");
	const proc = Bun.spawn([process.execPath, cli, "--offline", "--welink"], {
		env: { ...process.env, OMP_OFFLINE: "0" },
		stdin: "ignore",
		stdout: "ignore",
		stderr: "pipe",
	});
	const diagnostic = await new Response(proc.stderr).text();
	expect(await proc.exited).not.toBe(0);
	expect(diagnostic).toContain("OMP_OFFLINE=1");
});

it("rejects inline WeLink values without consuming normal prompts", () => {
	for (const flag of ["--welink=false", "--welink=0", "--welink=", "--welink=true"]) {
		const parsed = parseArgs([flag]);
		expect(parsed.welink).toBeUndefined();
		expect(parsed.invalidFlagValues[0]).toContain("--welink");
	}
	expect(parseArgs(["--welink", "task"])).toMatchObject({ welink: true, messages: ["task"] });
	expect(parseArgs(["--", "--welink=false"]).messages).toEqual(["--welink=false"]);
});
