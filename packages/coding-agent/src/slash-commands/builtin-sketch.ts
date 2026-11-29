import { mkdir, open, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createRoot, effect, untrack } from "@oh-my-pi/pi-tui";
import { isSsh } from "@oh-my-pi/pi-tui/driver/mux/detect";
import { errorMessage, isCompanyOffline, logger } from "@oh-my-pi/pi-utils";
import { materializeImageChipLinks } from "../modes/utils/ui-helpers";
import { compactImageMarkers, formatVisionMarker } from "../modes/view-model/prompt/composer-attachments";
import type { AgentSession } from "../session/agent-session";
import { startSketchServer, type SketchServer } from "../sketch/server";
import { copyToClipboard } from "../utils/clipboard";
import { imageAttachmentSource, tagImageAttachmentSource } from "../utils/image-source";
import { openPath } from "../utils/open";
import { restoreDetachedDraft } from "./helpers/draft";
import type { ParsedSlashCommand, SlashCommandSpec, TuiSlashCommandRuntime } from "./types";

interface SketchSessionState {
	current?: { cancel(): void };
}

const sessions = new WeakMap<AgentSession, SketchSessionState>();

function sessionState(session: AgentSession): SketchSessionState {
	let state = sessions.get(session);
	if (!state) {
		state = {};
		sessions.set(session, state);
		const owned = state;
		// One lifetime hook per session, not one retained closure per invocation.
		session.addDisposer(() => owned.current?.cancel());
	}
	return state;
}

/** Company Linux: bounded, best-effort browser URL copy; true means attempted, not confirmed. */
function requestCompanyBrowserUrlCopy(url: string): boolean {
	if (process.platform !== "linux" || !isCompanyOffline()) return false;
	const timeout = Promise.withResolvers<void>();
	const timer = setTimeout(() => timeout.resolve(), 3000);
	void Promise.race([copyToClipboard(url), timeout.promise])
		.catch(error => {
			logger.warn("sketch: browser URL copy request failed", { error: errorMessage(error) });
		})
		.finally(() => clearTimeout(timer));
	return true;
}

function restoreSketchDraft(command: ParsedSlashCommand, runtime: TuiSlashCommandRuntime): void {
	const { composer } = runtime.ctx;
	// Enter may already have removed the command; never clear newer typing or
	// turn the slash invocation itself back into ordinary prompt text.
	if (!runtime.draftDetached && composer.expandedText().trim() === command.text.trim()) composer.setText("");
	const images = runtime.input?.images;
	if (!images?.length) return;
	const missing = images.flatMap((image, index) =>
		composer.pendingImages.includes(image) ? [] : [{ image, link: runtime.input?.imageLinks?.[index] }],
	);
	const currentText = composer.expandedText();
	const refs = compactImageMarkers(currentText, composer.pendingImages.length);
	const unreferenced = images.flatMap(image => {
		const index = composer.pendingImages.indexOf(image);
		return index >= 0 && refs && !refs.keep.includes(index)
			? [formatVisionMarker(imageAttachmentSource(image)?.kind ?? "image", index + 1)]
			: [];
	});
	if (unreferenced.length)
		composer.setCollapsedText([unreferenced.join(" "), currentText].filter(Boolean).join("\n\n"));
	if (missing.length) {
		restoreDetachedDraft(
			composer,
			missing
				.map(({ image }, index) => formatVisionMarker(imageAttachmentSource(image)?.kind ?? "image", index + 1))
				.join(" "),
			missing.map(item => item.image),
			missing.map(item => item.link),
		);
	}
}

/** Pixel dimensions for the image chip label; a bare marker when the header is unreadable. */
async function imageDimensions(png: Buffer): Promise<{ width: number; height: number } | undefined> {
	try {
		const { width, height } = await new Bun.Image(png).metadata();
		if (width && height) return { width, height };
	} catch {
		// Fall back to a bare `[Image #N]` marker.
	}
	return undefined;
}

export const sketchCommands: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "sketch",
		description: "Draw in a local browser canvas and attach the PNG to your draft",
		handleTui: (command, runtime) => {
			const { ctx } = runtime;
			const { composer, session, sessionManager } = ctx;
			restoreSketchDraft(command, runtime);
			const state = sessionState(session);
			if (state.current) {
				ctx.showWarning("A sketch is already open in this session; finish it or press Escape to cancel.");
				return;
			}
			if (session.isDisposed || session.isSessionTransitioning || ctx.isShuttingDown) return;
			const sessionId = sessionManager.getSessionId();
			const view = ctx.viewSession;
			const focusedAgentId = ctx.focusedAgentId;
			const focus = ctx.shell.focused();
			if (focus && focus !== composer.field) {
				ctx.showWarning("Return to the main composer before opening a sketch.");
				return;
			}
			let cancelled = false;
			let server: SketchServer | undefined;
			let removeInput: (() => void) | undefined;
			let removeSessionChange: (() => void) | undefined;
			let removeOwnershipEffect: (() => void) | undefined;
			const statusKey = `sketch:${crypto.randomUUID()}`;
			const owned = {
				cancel() {
					cancelled = true;
					server?.close();
				},
			};
			const isCurrent = () =>
				!cancelled &&
				!session.isDisposed &&
				!session.isSessionTransitioning &&
				!ctx.isShuttingDown &&
				ctx.session === session &&
				ctx.sessionManager === sessionManager &&
				sessionManager.getSessionId() === sessionId &&
				ctx.viewSession === view &&
				ctx.focusedAgentId === focusedAgentId &&
				ctx.composer === composer &&
				ctx.shell.focused() === focus;
			state.current = owned;
			const dispose = () => {
				removeInput?.();
				removeSessionChange?.();
				removeOwnershipEffect?.();
				ctx.setHookStatus(statusKey, undefined);
				server?.close();
				if (state.current === owned) state.current = undefined;
			};
			try {
				server = startSketchServer(async (png, isOpen) => {
					const ownsDraft = () => isOpen() && isCurrent();
					if (!ownsDraft()) return "stale";
					let ownedPath: string | undefined;
					let attached = false;
					try {
						const artifactsDir =
							sessionManager.getArtifactsDir() ?? path.join(os.tmpdir(), `omp-sketch-${crypto.randomUUID()}`);
						await mkdir(artifactsDir, { recursive: true });
						if (!ownsDraft()) return "stale";
						const filePath = path.join(artifactsDir, `sketch-${crypto.randomUUID()}.png`);
						const file = await open(filePath, "wx");
						ownedPath = filePath;
						try {
							await file.writeFile(png);
						} finally {
							await file.close();
						}
						if (!ownsDraft()) return "stale";
						// Prepare the attachment and its chip link before the final ownership
						// check; nothing awaits between that check and the composer mutation.
						const image = tagImageAttachmentSource(
							{ type: "image", data: png.toString("base64"), mimeType: "image/png" },
							filePath,
							"image",
						);
						const [link] = await materializeImageChipLinks([image], sessionManager);
						const dims = await imageDimensions(png);
						if (!ownsDraft()) return "stale";
						const imageNum = composer.pendingImages.length + 1;
						composer.insertAtom(
							composer.chipLabel("image", imageNum),
							formatVisionMarker("image", imageNum, dims),
							{ kind: "image", image, link },
						);
						attached = true;
						return "attached";
					} catch (error) {
						if (!ownsDraft()) return "stale";
						ctx.showError(`Sketch failed: ${errorMessage(error)}`);
						return "failed";
					} finally {
						if (ownedPath && !attached) {
							try {
								await rm(ownedPath, { force: true });
							} catch (error) {
								logger.warn("Failed to remove unattached sketch", {
									path: ownedPath,
									error: errorMessage(error),
								});
							}
						}
					}
				});
				removeSessionChange = session.registerSessionChangeCallback(owned.cancel);
				removeOwnershipEffect = createRoot(dispose => {
					effect(() => {
						if (!isCurrent()) untrack(owned.cancel);
					});
					return dispose;
				});
				removeInput = ctx.shell.interceptInput(event => {
					if (!isCurrent()) {
						owned.cancel();
						return false;
					}
					if (event.type !== "key" || event.key.kind === "release" || event.key.id !== "escape") return false;
					owned.cancel();
					return true;
				});
				ctx.setHookStatus(statusKey, "Sketch open · Esc to cancel");
				const copyRequested = requestCompanyBrowserUrlCopy(server.url);
				const offline = isCompanyOffline();
				const hint = isSsh(process.env)
					? "open this URL in a browser on the remote host, or forward its port over SSH before opening it locally"
					: copyRequested
						? "attempted to copy the full URL; paste it into your browser's address bar or copy it manually"
						: offline
							? "offline mode does not launch a browser; open this URL manually"
							: "open this URL if the browser does not launch";
				ctx.showStatus(`Sketch canvas: ${server.url} (${hint})`);
				if (!offline) openPath(server.url);
				// The canvas owns its lifetime; never hold the input queue open for it.
				void server.result.finally(dispose).catch(error => {
					logger.warn("Sketch canvas cleanup failed", { error: errorMessage(error) });
				});
			} catch (error) {
				try {
					if (isCurrent()) ctx.showError(`Sketch failed: ${errorMessage(error)}`);
				} finally {
					dispose();
				}
			}
		},
	},
];
