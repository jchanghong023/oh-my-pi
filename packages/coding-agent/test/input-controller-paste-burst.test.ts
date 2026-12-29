/**
 * Input that arrives with or right after a paste:
 * - a menu-sized paste whose stdin read also carries Enter (the driver marks that key
 *   `afterPaste`) is staged as a chip and submitted instead of opening the large-paste menu;
 * - keys typed before an image paste's chip is in the draft wait for it and replay in order;
 * - the chip shows while its image loads and typing goes on, but Enter waits for the image, so
 *   it submits with the image attached.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { join, normalize } from "node:path";
import { pathToFileURL } from "node:url";
import { isSettingsInitialized, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionUiController } from "@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { SubmittedUserInput } from "@oh-my-pi/pi-coding-agent/modes/types";
import { imageAttachmentSource } from "@oh-my-pi/pi-coding-agent/utils/image-source";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as audio from "../src/utils/audio";
import * as uiHelpers from "../src/modes/utils/ui-helpers";
import * as readPaths from "../src/tools/path-utils";
import { initTheme } from "../src/ui/theme/service";
import * as imageLoading from "../src/utils/image-loading";
import * as mediaFile from "../src/utils/media-file";
import * as video from "../src/utils/video";
import { attachTerminal, createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { gate } from "./helpers/tcodingagen16";
import { nativeShell } from "./helpers/native-shell";

const PNG_1X1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);
const LARGE = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");
const restoreTheme = currentTheme();

beforeAll(async () => {
	initTheme();
	if (!isSettingsInitialized()) await Settings.init({ inMemory: true });
});

afterAll(() => {
	setCurrentTheme(restoreTheme);
});

afterEach(() => {
	vi.restoreAllMocks();
});

function setup(
	readImage: () => Promise<{ data: Uint8Array; mimeType: string } | null> = async () => null,
	readMacFileUrls: () => Promise<string[]> = async () => [],
	autoFileThreshold = 0,
) {
	const ctx = createInteractiveModeContext({
		settings: Settings.isolated({
			"paste.largeMenuThreshold": 20,
			"paste.autoFileThreshold": autoFileThreshold,
			"images.noAutoResize": true,
		}),
		session: { prewarmModelConnection: () => {} },
	});
	const submitted: string[] = [];
	const controller = new InputController(ctx, {
		readImage: readImage as never,
		readText: async () => "",
		readMacFileUrls,
		isTerminalLocal: () => true,
	});
	controller.setupKeyHandlers();
	ctx.composer.onSubmit = text => void submitted.push(text);
	const enter = (afterPaste: boolean) =>
		ctx.shell.input({
			type: "key",
			key: { id: "enter", kind: "press", raw: "\r", ...(afterPaste ? { afterPaste } : {}) },
		});
	return { ctx, controller, term: attachTerminal(ctx), submitted, enter };
}

describe("paste then Enter", () => {
	it("in one read stages the paste and submits it without the large-paste menu", async () => {
		const { ctx, term, submitted, enter } = setup();
		term.paste(LARGE);
		enter(true);
		await Promise.resolve();
		expect(ctx.showHookSelector).not.toHaveBeenCalled();
		// The chip is staged with the space after it, as a typed chip is.
		expect(submitted).toEqual([`${LARGE} `]);
	});

	it.each([
		[0, "Attach as a wrapped block"],
		[20, "Attach as local file"],
	])(
		"in a later read lets the open menu take the Enter (file threshold %p: %p)",
		async (autoFileThreshold, action) => {
			const { ctx, term, submitted, enter } = setup(undefined, undefined, autoFileThreshold);
			const menu = new ExtensionUiController(ctx);
			const picks: Promise<string | undefined>[] = [];
			vi.spyOn(ctx, "showHookSelector").mockImplementation((...args) => {
				const pick = menu.showHookSelector(...args);
				picks.push(pick);
				// The controller sees a cancelled menu, so picking the file writes none.
				return pick.then(() => undefined);
			});
			term.paste(LARGE);
			await Promise.resolve();
			expect(picks).toHaveLength(1);
			// It picks the first action instead of submitting the draft.
			enter(false);
			expect(await picks[0]).toBe(action);
			expect(submitted).toEqual([]);
		},
	);
});

describe("keys typed during an image paste", () => {
	it("wait for the image and replay in order", async () => {
		const g = gate();
		const { ctx, term, submitted, enter } = setup(async () => {
			await g.hold();
			return { data: new Uint8Array(PNG_1X1), mimeType: "image/png" };
		});
		term.paste("");
		term.type("hi");
		enter(false);
		expect(ctx.composer.text()).toBe("");
		expect(submitted).toEqual([]);

		g.release();
		for (let i = 0; i < 200 && submitted.length === 0; i++) await Bun.sleep(5);
		expect(submitted[0]).toMatch(/^<IMG id="1"[^>]*\/> hi$/);
		// The submission carries the image the paste attached.
		expect(ctx.composer.pendingImages).toHaveLength(1);
		expect(ctx.composer.text()).toBe("");
	});
});

describe("Enter while a file attachment is loading", () => {
	it.each(["bracketed paths", "Finder file URLs"])(
		"submits the full batch from %s before replaying later input",
		async mode => {
			using dir = TempDir.createSync("omp-paste-batch-");
			const paths = ["first shot.png", "second shot.png"].map(name => join(dir.path(), name));
			await Promise.all(paths.map(path => Bun.write(path, PNG_1X1)));
			const urls = paths.map(path => pathToFileURL(path).href);
			const { ctx, term, enter } = setup(undefined, async () => urls);
			const g = gate();
			const linkImages = uiHelpers.materializeImageChipLinks;
			vi.spyOn(uiHelpers, "materializeImageChipLinks").mockImplementationOnce(async (...args) => {
				await g.hold();
				return linkImages(...args);
			});
			const sent = Promise.withResolvers<{ text: string; paths: (string | undefined)[] }>();
			ctx.composer.onSubmit = text =>
				sent.resolve({ text, paths: ctx.composer.pendingImages.map(image => imageAttachmentSource(image)?.path) });
			try {
				if (mode === "bracketed paths") term.paste(paths.map(path => `"${path.replaceAll("\\", "/")}"`).join("\n"));
				else term.paste(""); // Empty bracketed paste asks the smart clipboard reader for Finder's file URLs.
				await g.entered;
				enter(false);
				term.type("next ");
				term.paste("draft");
				g.release();

				const submission = await sent.promise;
				await Promise.resolve();
				expect(submission.text).toMatch(/^<IMG id="1"[^>]*\/> <IMG id="2"[^>]*\/> $/);
				expect(submission.paths.map(path => (path === undefined ? undefined : normalize(path)))).toEqual(paths);
				expect(ctx.composer.text()).toBe("next draft");
			} finally {
				g.release();
				term.dispose();
			}
		},
	);

	it("keeps both images on the first held Enter in WeLink receive-only mode", async () => {
		using dir = TempDir.createSync("omp-paste-welink-batch-");
		const paths = ["first.png", "second.png"].map(name => join(dir.path(), name));
		await Promise.all(paths.map(path => Bun.write(path, PNG_1X1)));
		const { ctx, controller, term, enter } = setup();
		const received: SubmittedUserInput[] = [];
		const sent = Promise.withResolvers<void>();
		ctx.yellowChat = { on: false, command() {} };
		ctx.onInputCallback = input => {
			received.push(input);
			if (received.length === 2) sent.resolve();
		};
		ctx.startPendingSubmission = input => ({ ...input, cancelled: false, started: false });
		ctx.isGuidedGoalInterviewActive = () => false;
		controller.setupEditorSubmitHandler();
		const g = gate();
		const linkImages = uiHelpers.materializeImageChipLinks;
		vi.spyOn(uiHelpers, "materializeImageChipLinks").mockImplementationOnce(async (...args) => {
			await g.hold();
			return linkImages(...args);
		});
		try {
			term.paste(paths.map(path => `"${path.replaceAll("\\", "/")}"`).join("\n"));
			await g.entered;
			enter(false);
			term.type("second message");
			enter(false);
			g.release();
			await sent.promise;
			const [first, second] = received;
			expect(first?.images?.map(image => normalize(imageAttachmentSource(image)!.path))).toEqual(paths);
			expect(second?.text).toBe("second message");
			expect(second?.images).toBeUndefined();
		} finally {
			g.release();
			term.dispose();
		}
	});

	it("lets Esc cancel a multi-path paste stuck on a video, keeping its paths as text", async () => {
		using dir = TempDir.createSync("omp-paste-cancel-");
		const [clip, shot] = ["clip.mp4", "shot.png"].map(name => join(dir.path(), name).replaceAll("\\", "/"));
		await Promise.all([Bun.write(clip!, ""), Bun.write(shot!, PNG_1X1)]);
		const { ctx, term } = setup();
		const probing = Promise.withResolvers<void>();
		vi.spyOn(video, "probeVideo").mockImplementationOnce((_path, signal) => {
			// A probe that never finishes on its own, like ffprobe on a stalled network mount.
			const stuck = Promise.withResolvers<never>();
			signal?.addEventListener("abort", () => stuck.reject(new video.VideoError("Video operation aborted.")));
			probing.resolve();
			return stuck.promise;
		});
		const insert = ctx.composer.insertText.bind(ctx.composer);
		const rest = Promise.withResolvers<void>();
		vi.spyOn(ctx.composer, "insertText").mockImplementation(text => {
			insert(text);
			if (text.includes("shot.png")) rest.resolve();
		});
		try {
			term.paste([clip, shot].map(path => `"${path}"`).join("\n"));
			await probing.promise;
			ctx.shell.input({ type: "key", key: { id: "escape", kind: "press", raw: "\x1b" } } as never);
			await rest.promise;
			term.type("ok");

			expect(ctx.composer.text()).toContain(clip!);
			expect(ctx.composer.text()).toContain(shot!);
			expect(ctx.composer.text().endsWith("ok")).toBe(true);
			expect(ctx.composer.pendingImages).toEqual([]);
		} finally {
			term.dispose();
		}
	});

	it("includes every canceled path in the waiting submission before replaying later input", async () => {
		using dir = TempDir.createSync("@omp-paste-cancel-submit-");
		const clip = join(dir.path(), "clip.mp4");
		const shot = join(dir.path(), "shot.png");
		await Promise.all([Bun.write(clip, ""), Bun.write(shot, PNG_1X1)]);
		const { ctx, term, enter } = setup();
		const probing = Promise.withResolvers<void>();
		vi.spyOn(video, "probeVideo").mockImplementationOnce((_path, signal) => {
			const stuck = Promise.withResolvers<never>();
			signal?.addEventListener("abort", () => stuck.reject(new video.VideoError("Video operation aborted.")), {
				once: true,
			});
			probing.resolve();
			return stuck.promise;
		});
		const sent = Promise.withResolvers<string>();
		ctx.composer.onSubmit = text => sent.resolve(text);
		try {
			term.paste([clip, shot].map(path => `"${path.replaceAll("\\", "/")}"`).join("\n"));
			await probing.promise;
			enter(false);
			term.type("next");
			ctx.shell.input({ type: "key", key: { id: "escape", kind: "press", raw: "\x1b" } });

			expect(await sent.promise).toMatch(/clip\.mp4.*shot\.png/s);
			expect(ctx.composer.text()).toBe("next");
		} finally {
			term.dispose();
		}
	});

	it("sends the original draft and all canceled paths from the native Send control", async () => {
		using dir = TempDir.createSync("omp-native-paste-cancel-");
		const clip = join(dir.path(), "clip.mp4").replaceAll("\\", "/");
		const shot = join(dir.path(), "shot.png").replaceAll("\\", "/");
		await Bun.write(clip, "");
		const ctx = createInteractiveModeContext({
			settings: Settings.isolated(),
			session: { prewarmModelConnection: () => {} },
		});
		const probing = gate();
		ctx.interceptInput = handler => ctx.shell.interceptInput(handler);
		vi.spyOn(video, "probeVideo").mockImplementationOnce(async () => {
			await probing.hold();
			throw new video.VideoError("Video operation aborted.");
		});
		new InputController(ctx).setupKeyHandlers();
		const submitted: string[] = [];
		ctx.composer.onSubmit = text => void submitted.push(text);
		await using ui = await nativeShell(ctx.shell);
		ctx.shell.focus(ctx.composer.field);
		ctx.composer.setText("Before: ");
		try {
			ctx.shell.input({ type: "paste", paste: { text: `"${clip}"\n"${shot}"` } });
			await probing.entered;
			ui.click("kbd", "send");
			expect(submitted).toEqual([]);
			ctx.shell.input({ type: "paste", paste: { text: "next" } });
			ctx.shell.input({ type: "key", key: { id: "escape", kind: "press", raw: "\x1b" } });
			await new Promise<void>(resolve => setImmediate(resolve));
			expect(submitted).toEqual([`Before: ${clip} ${shot}`]);
			expect(ctx.composer.text()).toBe("next");
		} finally {
			probing.release();
		}
	});

	it("submits canceled paths before an unresolved image read finishes and ignores its late result", async () => {
		using dir = TempDir.createSync("@omp-paste-cancel-read-");
		const paths = ["first.png", "second.png"].map(name => join(dir.path(), name).replaceAll("\\", "/"));
		const g = gate();
		const read = vi.spyOn(imageLoading, "loadImageInput").mockImplementationOnce(async ({ path }) => {
			await g.hold();
			return {
				resolvedPath: path,
				mimeType: "image/png",
				data: PNG_1X1.toBase64(),
				textNote: "",
				bytes: PNG_1X1.byteLength,
			};
		});
		const { ctx, term, submitted, enter } = setup();
		try {
			term.paste(paths.map(path => `"${path}"`).join("\n"));
			await g.entered;
			enter(false);
			term.type("next");
			ctx.shell.input({ type: "key", key: { id: "escape", kind: "press", raw: "\x1b" } });

			await new Promise<void>(resolve => setImmediate(resolve));
			expect(submitted).toEqual([paths.join(" ")]);
			expect(ctx.composer.text()).toBe("next");
			g.release();
			// Let the abandoned read return and any continuation attempt to create its chip.
			await new Promise<void>(resolve => setImmediate(resolve));
			expect(ctx.composer.text()).toBe("next");
			expect(ctx.composer.pendingImages).toEqual([]);
		} finally {
			g.release();
			read.mockRestore();
			term.dispose();
		}
	});

	it("submits canceled paths while a clipboard attachment write is pending and ignores its completion", async () => {
		using dir = TempDir.createSync("@omp-paste-cancel-attachment-");
		const paths = ["unreadable.png", "second.png"].map(name => join(dir.path(), name).replaceAll("\\", "/"));
		await Bun.write(paths[0]!, "");
		const { ctx, term, submitted, enter } = setup(async () => ({ data: PNG_1X1, mimeType: "image/png" }));
		const g = gate();
		const artifact = `pasted-image-${Bun.hash(PNG_1X1).toString(16)}.png`;
		const write = Bun.write;
		const persist = vi.spyOn(Bun, "write").mockImplementation(async (...args) => {
			const [target] = args;
			if (typeof target === "string" && target.endsWith(artifact)) {
				await g.hold();
				return PNG_1X1.byteLength;
			}
			return Reflect.apply(write, Bun, args);
		});
		try {
			term.paste(paths.map(path => `"${path}"`).join("\n"));
			await g.entered;
			enter(false);
			term.type("next");
			ctx.shell.input({ type: "key", key: { id: "escape", kind: "press", raw: "\x1b" } });

			await new Promise<void>(resolve => setImmediate(resolve));
			expect(submitted).toEqual([paths.join(" ")]);
			expect(ctx.composer.text()).toBe("next");
			expect(ctx.composer.pendingImages).toEqual([]);

			g.release();
			await new Promise<void>(resolve => setImmediate(resolve));
			expect(ctx.composer.text()).toBe("next");
			expect(ctx.composer.pendingImages).toEqual([]);
		} finally {
			g.release();
			persist.mockRestore();
			term.dispose();
		}
	});

	it("submits the same video file the paste preview used after the source is overwritten", async () => {
		using dir = TempDir.createSync("omp-paste-video-copy-");
		const path = join(dir.path(), "clip.mp4");
		await Bun.write(path, "original video bytes");
		const { ctx, term, enter } = setup();
		vi.spyOn(ctx.sessionManager, "getArtifactsDir").mockReturnValue(join(dir.path(), "artifacts"));
		vi.spyOn(video, "probeVideo").mockResolvedValue({
			durationSec: 3,
			videoCodec: "h264",
			audioCodec: undefined,
			width: 320,
			height: 180,
			fps: 30,
			formatName: "mp4",
		});
		const previewPath = Promise.withResolvers<string>();
		vi.spyOn(video, "buildVideoContactSheetPng").mockImplementation(async input => {
			previewPath.resolve(input);
			return { png: { data: PNG_1X1.toString("base64"), mimeType: "image/png" }, thumbs: 1, cols: 1, rows: 1 };
		});
		const sent = Promise.withResolvers<{
			keptPath: string | undefined;
			link: string | undefined;
		}>();
		ctx.composer.onSubmit = () => {
			sent.resolve({
				keptPath: imageAttachmentSource(ctx.composer.pendingImages[0]!)?.keptPath,
				link: ctx.composer.pendingImageLinks[0],
			});
		};
		try {
			term.paste(pathToFileURL(path).href);
			const preview = await previewPath.promise;
			await ctx.composer.whenAttached();
			await Bun.write(path, "replacement video bytes");
			enter(false);
			const submitted = await sent.promise;
			expect(submitted.keptPath).toBe(`local://${preview.slice(preview.lastIndexOf("attached-video-"))}`);
			expect(submitted.link).toBe(preview);
			expect(await Bun.file(preview).text()).toBe("original video bytes");
		} finally {
			term.dispose();
		}
	});

	it("includes a failed video's path in the waiting submission, not the next draft", async () => {
		using dir = TempDir.createSync("omp-paste-video-");
		const path = join(dir.path(), "broken.mp4");
		await Bun.write(path, "");
		const { ctx, term, submitted, enter } = setup();
		const g = gate();
		vi.spyOn(video, "probeVideo").mockImplementationOnce(async () => {
			await g.hold();
			throw new video.VideoError("Video preview failed");
		});
		try {
			term.type("Look at ");
			term.paste(pathToFileURL(path).href);
			await g.entered;
			enter(false);
			term.type("next");
			const attached = ctx.composer.whenAttached();
			g.release();
			await attached;

			expect(submitted).toEqual([`Look at ${path}`]);
			expect(ctx.composer.text()).toBe("next");
		} finally {
			g.release();
			term.dispose();
		}
	});
});

describe("Enter during an audio-only WebM paste", () => {
	const AUDIO_READY: audio.PreparedAudioResult = {
		audio: { type: "audio", data: "YXVkaW8=", mimeType: "audio/webm" },
		meta: { durationSec: 3, audioCodec: "opus", sampleRate: 48000, channels: 1, bitrate: 64000, formatName: "webm" },
		transcoded: false,
		waveform: [0.2, 0.8, 0.5],
	};
	const audioOnlyMeta: video.VideoMetadata = {
		durationSec: 3,
		videoCodec: undefined,
		audioCodec: "opus",
		width: undefined,
		height: undefined,
		fps: undefined,
		formatName: "webm",
	};

	it("submits with the audio attached, not a premature text-only draft, and keeps later typing for the next draft", async () => {
		using dir = TempDir.createSync("omp-paste-webm-");
		const path = join(dir.path(), "clip.webm");
		await Bun.write(path, "");
		const { ctx, term, submitted, enter } = setup();
		const probing = gate();
		vi.spyOn(video, "probeVideo").mockImplementationOnce(async () => {
			await probing.hold();
			return audioOnlyMeta;
		});
		const preparing = gate();
		vi.spyOn(audio, "prepareAudioContent").mockImplementationOnce(async () => {
			await preparing.hold();
			return AUDIO_READY;
		});
		try {
			term.paste(pathToFileURL(path).href);
			await probing.entered;
			// The video chip is in the draft and the paste hold has released, but its load is
			// still pending: Enter must wait for the audio to land, not submit the bare draft.
			enter(false);
			term.type("next");
			expect(submitted).toEqual([]);

			probing.release();
			await preparing.entered;
			const attached = ctx.composer.whenAttached();
			preparing.release();
			await attached;

			expect(submitted).toHaveLength(1);
			expect(submitted[0]).toMatch(/^<AUD id="1"[^>]*\/>/);
			expect(ctx.composer.pendingAudios).toHaveLength(1);
			expect(ctx.composer.text()).toBe("next");
		} finally {
			probing.release();
			preparing.release();
			term.dispose();
		}
	});
});

describe("Enter during a multi-path paste whose audio lands first", () => {
	const AUDIO_READY: audio.PreparedAudioResult = {
		audio: { type: "audio", data: "YXVkaW8=", mimeType: "audio/mpeg" },
		meta: {
			durationSec: 3,
			audioCodec: undefined,
			sampleRate: 44100,
			channels: 1,
			bitrate: 128000,
			formatName: "mp3",
		},
		transcoded: false,
		waveform: [0.2, 0.8, 0.5],
	};

	it.each(["path probe", "artifact copy", "audio-only WebM preparation"])(
		"submits the original paths and replays typing while the audio %s is stalled",
		async stage => {
			using dir = TempDir.createSync("omp-paste-cancel-audio-");
			const clip = join(dir.path(), stage === "audio-only WebM preparation" ? "clip.webm" : "clip.mp3");
			const paths = [clip, join(dir.path(), "shot.png")].map(path => path.replaceAll("\\", "/"));
			await Bun.write(clip, "");
			const g = gate();
			const prepare = vi.spyOn(audio, "prepareAudioContent").mockImplementation(async () => {
				if (stage === "audio-only WebM preparation") await g.hold();
				return AUDIO_READY;
			});
			if (stage === "path probe") {
				vi.spyOn(readPaths, "resolveReadPath").mockImplementationOnce(async () => {
					await g.hold();
					return clip;
				});
			} else if (stage === "artifact copy") {
				vi.spyOn(mediaFile, "persistSessionMediaFile").mockImplementationOnce(async () => {
					await g.hold();
					return undefined;
				});
			} else {
				vi.spyOn(video, "probeVideo").mockResolvedValueOnce({
					durationSec: 3,
					audioCodec: "opus",
					formatName: "webm",
					videoCodec: undefined,
					width: undefined,
					height: undefined,
					fps: undefined,
				});
			}
			const { ctx, term, submitted, enter } = setup();
			try {
				term.paste(paths.map(path => `"${path}"`).join("\n"));
				await g.entered;
				const expectedPrepareCalls = stage === "path probe" ? 0 : 1;
				expect(prepare).toHaveBeenCalledTimes(expectedPrepareCalls);
				enter(false);
				term.type("next");
				ctx.shell.input({ type: "key", key: { id: "escape", kind: "press", raw: "\x1b" } });
				const replayed = Promise.withResolvers<void>();
				setImmediate(replayed.resolve);
				await replayed.promise;
				expect(submitted).toEqual([paths.join(" ")]);
				expect(ctx.composer.text()).toBe("next");
				g.release();
				const late = Promise.withResolvers<void>();
				setImmediate(late.resolve);
				await late.promise;
				expect(ctx.composer.pendingAudios).toEqual([]);
				expect(ctx.composer.text()).toBe("next");
				expect(prepare).toHaveBeenCalledTimes(expectedPrepareCalls);
			} finally {
				g.release();
				term.dispose();
			}
		},
	);

	it("holds Enter until the later paths land, submitting the whole batch", async () => {
		using dir = TempDir.createSync("omp-paste-audio-batch-");
		const [audioPath, imagePath] = ["clip.mp3", "shot.png"].map(name => join(dir.path(), name).replaceAll("\\", "/"));
		await Bun.write(audioPath, "");
		await Bun.write(imagePath, PNG_1X1);
		const { ctx, term, submitted, enter } = setup();
		const preparing = gate();
		vi.spyOn(audio, "prepareAudioContent").mockImplementationOnce(async () => {
			await preparing.hold();
			return AUDIO_READY;
		});
		try {
			term.paste([audioPath, imagePath].map(path => `"${path}"`).join("\n"));
			await preparing.entered;
			// The audio chip is in the draft while the rest of the batch is still loading:
			// Enter must wait for the whole paste, not submit the audio on its own.
			enter(false);
			expect(submitted).toEqual([]);

			preparing.release();
			for (let i = 0; i < 400 && submitted.length === 0; i++) await Bun.sleep(5);
			expect(submitted).toHaveLength(1);
			expect(submitted[0]).toMatch(/^<AUD id="1"[^>]*\/> <IMG id="1"[^>]*\/> $/);
			expect(ctx.composer.text()).toBe("");
		} finally {
			preparing.release();
			term.dispose();
		}
	});
});

describe("an image the terminal pastes (OSC 5522)", () => {
	it("shows its chip while the bytes arrive, keeps typing, and holds Enter and what follows until it lands", async () => {
		const { ctx, term, submitted, enter } = setup();
		const png = Buffer.from("image/png").toString("base64");
		const osc = (metadata: string, payload?: string) =>
			ctx.shell.input({
				type: "osc",
				raw: `\x1b]5522;type=read:${metadata}${payload === undefined ? "" : `;${payload}`}\x1b\\`,
			});
		osc("status=OK");
		osc(`status=DATA:mime=${png}`);
		osc("status=DONE");
		const [chip] = ctx.composer.chips();
		expect(ctx.composer.attachmentProgress(chip!)).toBeNull();

		term.type("hi");
		expect(ctx.composer.richText()).toEqual([expect.objectContaining({ type: "image", n: 1 }), " hi"]);
		enter(false);
		term.type("x");
		expect(submitted).toEqual([]);
		const attached = ctx.composer.whenAttached();

		osc(`status=DATA:mime=${png}`, PNG_1X1.toString("base64"));
		osc("status=DONE");
		await attached;
		expect(submitted).toHaveLength(1);
		expect(submitted[0]).toMatch(/^<IMG id="1" size="\d+x\d+"[^>]*\/> hi$/);
		// The key typed after Enter starts the next draft.
		expect(ctx.composer.text()).toBe("x");
	});
});
