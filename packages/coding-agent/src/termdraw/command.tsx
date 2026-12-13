/** @jsxImportSource @oh-my-pi/pi-tui */
import { effect, onCleanup, signal, type KeyEvent, type PasteEvent } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { replaceTabs, truncate } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { errorMessage } from "@oh-my-pi/pi-utils";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import { compactImageAtoms } from "../atoms";
import { stripDraftPrefix } from "../modes/view-model/prompt/queue-input";
import type { ParsedSlashCommand, TuiSlashCommandRuntime } from "../slash-commands/types";
import { presentFullscreen } from "../ui/apps/fullscreen";
import { imageAttachmentSource } from "../utils/image-source";
import { startTermDrawWorker } from "./client";
import type { TermDrawOutput } from "./protocol";

export async function runTermDraw(command: ParsedSlashCommand, runtime: TuiSlashCommandRuntime): Promise<void> {
	const { ctx, input } = runtime;
	const { composer, session, shell, dialogSignal } = ctx;
	const sessionId = ctx.sessionManager.getSessionId();
	const generation = session.sessionTransitionGeneration;
	const stillCurrent = () =>
		!dialogSignal.aborted &&
		!ctx.isShuttingDown &&
		!session.isDisposed &&
		!session.isSessionTransitioning &&
		ctx.session === session &&
		ctx.sessionManager.getSessionId() === sessionId &&
		session.sessionTransitionGeneration === generation;
	if (!stillCurrent()) return;

	if (input?.images?.length) {
		// Enter consumed the command; return its attachments as a local, undoable edit.
		const { images, imageLinks } = input;
		const rich = stripDraftPrefix(input.richText, command.name.length + 1) ?? [];
		const refs = compactImageAtoms(rich, images);
		const restored: RichTextPart[] = [...rich];
		if (refs) {
			// Input hooks can add image slots without adding references to the submitted text.
			let next = 0;
			for (let i = 0; i < images.length; i++) {
				if (refs.keep[next] === i) next++;
				else {
					if (restored.length) restored.push(" ");
					restored.push({ type: imageAttachmentSource(images[i]!)?.kind ?? "image", n: i + 1 });
				}
			}
		}
		if (composer.text()) restored.push("\n\n");
		composer.insertRichText(restored, images, imageLinks, { at: 0 });
	}
	// Refusing to open the canvas still keeps the consumed attachments in the draft.
	if (shell.focused() !== composer.field || ctx.approvalOwnsComposer) {
		ctx.showWarning("Return to the main composer before opening termDRAW.");
		return;
	}
	const frame = signal<Extract<TermDrawOutput, { type: "frame" }> | undefined>(undefined);
	const result = Promise.withResolvers<string | null>();
	const cancel = () => result.resolve(null);
	const removeSessionChange = session.registerSessionChangeCallback(cancel);
	dialogSignal.addEventListener("abort", cancel, { once: true });
	try {
		const worker = startTermDrawWorker(message => {
			if (message.type === "frame") frame.set(message);
			else result.resolve(message.type === "save" ? message.art : null);
		}, result.reject);
		let art: string | null;
		try {
			art = await presentFullscreen(shell, ({ columns, rows }) => {
				const bodyHeight = () => Math.max(1, rows() - 1);
				let revision = 0;
				let paintedRevision = 0;
				return {
					view: () => {
						onCleanup(cancel);
						effect(() => {
							worker.send({
								type: "resize",
								viewport: { columns: columns(), rows: bodyHeight(), revision: ++revision },
							});
						});
						return (
							<canvas
								paint={width => {
									const current = frame();
									const body = bodyHeight();
									paintedRevision =
										current?.viewport.revision === revision &&
										current.viewport.columns === width &&
										current.viewport.rows === body
											? revision
											: 0;
									const lines = current?.lines;
									const viewport = Array.from({ length: rows() }, (_, row) => {
										if (row >= body) {
											return truncate(
												currentTheme().fg("dim", "Enter or Ctrl+S inserts · Ctrl+Q or Ctrl+C cancels"),
												width,
												"",
											);
										}
										if (row === 0 && !lines) return truncate("Opening termDRAW…", width, "");
										return truncate(replaceTabs(lines?.[row] ?? ""), width, "");
									});
									return viewport;
								}}
								onKey={(key: KeyEvent) => {
									if (key.kind !== "release") {
										if (key.id === "ctrl+q" || key.id === "ctrl+c") cancel();
										else worker.send({ type: "key", key });
									}
									return true;
								}}
								onPaste={(paste: PasteEvent) => {
									worker.send({ type: "paste", paste });
									return true;
								}}
								onMouse={(mouse: MouseEvent) => {
									const viewport = frame()?.viewport;
									if (
										viewport?.revision === paintedRevision &&
										paintedRevision === revision &&
										viewport.columns === columns() &&
										viewport.rows === bodyHeight()
									) {
										worker.send({ type: "mouse", revision, mouse });
									}
									return true;
								}}
							/>
						);
					},
					mouse: "any",
					blockUnderlyingFocus: true,
					exclusiveKeyboard: true,
					done: result.promise,
				};
			});
		} finally {
			worker.close();
		}
		if (art === null || !stillCurrent()) return;
		const at = composer.cursor();
		const prefix = at > 0 && composer.text()[at - 1] !== "\n" ? "\n" : "";
		composer.insertRichText(`${prefix}\`\`\`text\n${art || " "}\n\`\`\`\n`, undefined, undefined, { at });
	} catch (error) {
		if (stillCurrent()) ctx.showError(`Could not open termDRAW: ${errorMessage(error)}`);
	} finally {
		removeSessionChange();
		dialogSignal.removeEventListener("abort", cancel);
	}
}
