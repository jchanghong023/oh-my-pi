import { Readable, Writable } from "node:stream";
import { parentPort, type MessagePort } from "node:worker_threads";
import type { KeyEvent } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { encodeSgrMouse } from "@oh-my-pi/pi-tui/driver/input/mouse";
import { isWorkerHostSelector } from "@oh-my-pi/pi-utils/worker-host";
import type { CapturedSpan, ParsedKey } from "@opentui/core";
import type { TestRenderer } from "@opentui/core/testing";
import type { TermDrawInput, TermDrawViewport, TermDrawWorkerInput, TermDrawWorkerOutput } from "./protocol";

/** Pass OMP's decoded key to OpenTUI without interpreting another terminal byte stream. */
function toOpenTuiKey(key: KeyEvent): ParsedKey {
	const [, ctrl, alt, shift, superKey, name] = /^(ctrl\+)?(alt\+)?(shift\+)?(super\+)?([\s\S]+)$/.exec(key.id)!;
	return {
		name: name!,
		ctrl: ctrl !== undefined,
		meta: alt !== undefined,
		option: false,
		shift: shift !== undefined,
		super: superKey !== undefined,
		// termDRAW reads printable text from raw; OMP already extracted it from legacy and Kitty sequences.
		raw: key.text ?? key.raw,
		sequence: key.text ?? key.raw,
		eventType: key.kind,
		source: key.raw.startsWith("\x1b[") && key.raw.endsWith("u") ? "kitty" : "raw",
		number: /^[0-9]$/.test(name!),
		repeated: key.kind === "repeat",
	};
}
interface RendererSetup {
	renderer: TestRenderer;
	resize(columns: number, rows: number): void;
}

// The CLI loads this module only inside the selected worker. OpenTUI has
// asynchronous module initialization; settle it without delaying the inbox.
const rendererModules = Promise.all([import("@opentui/core/testing"), import("@termdraw/opentui")]).then(
	modules => ({ modules }),
	(error: unknown) => ({ error }),
);

class OffscreenInput extends Readable {
	readonly isTTY = true;
	override _read(): void {}
	setRawMode(): this {
		return this;
	}
}

class OffscreenOutput extends Writable {
	readonly isTTY = true;
	constructor(
		public columns: number,
		public rows: number,
	) {
		super();
	}
	override _write(_chunk: unknown, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
		callback();
	}
}

/** An OpenTUI capture is already run-length encoded into spans with identical cell styles. */
function spanToAnsi(span: CapturedSpan): string {
	const [fr, fg, fb, fa] = span.fg.toInts();
	const [br, bg, bb, ba] = span.bg.toInts();
	let sgr = "";
	// OpenTUI's eight base attribute bits match SGR 1–5, 7–9 in that order.
	for (let bit = 0; bit < 8; bit++) {
		if (span.attributes & (1 << bit)) sgr += `${bit < 5 ? bit + 1 : bit + 2};`;
	}
	if (fa) sgr += `38;2;${fr};${fg};${fb};`;
	if (ba) sgr += `48;2;${br};${bg};${bb};`;
	return sgr ? `\x1b[${sgr.slice(0, -1)}m${span.text}\x1b[0m` : span.text;
}

/** Attach the message handler synchronously, before Bun flushes the worker's initial inbox. */
export function startTermDrawWorkerEntry(port: MessagePort): void {
	const stdin = new OffscreenInput();
	let stdout: OffscreenOutput | undefined;
	let setup: RendererSetup | undefined;
	let viewport: TermDrawViewport;
	let pointer: MouseEvent | undefined;
	let pendingFrame: Extract<TermDrawWorkerOutput, { type: "frame" }> | undefined;
	let waitingForLayout = true;
	let stopped = false;
	let backlog: Exclude<TermDrawInput, { type: "mouse" }>[] = [];

	function send(message: TermDrawWorkerOutput): void {
		port.postMessage(message);
	}

	function stop(message: Exclude<TermDrawWorkerOutput, { type: "frame" }>): void {
		if (stopped) return;
		stopped = true;
		// Upstream can call save/cancel from inside an input handler. Dispose outside that stack.
		queueMicrotask(() => {
			setup?.renderer.destroy();
			stdin.destroy();
			stdout?.destroy();
			send(message);
		});
	}

	function layoutReady(): void {
		if (stopped) return;
		waitingForLayout = false;
		if (pendingFrame) {
			send(pendingFrame);
			pendingFrame = undefined;
		}
		const queued = backlog;
		backlog = [];
		for (const input of queued) {
			if (stopped) break;
			dispatch(input);
		}
	}

	function fail(error: unknown): void {
		stop({ type: "failure", message: error instanceof Error ? error.message : String(error) });
	}

	function deliverMouse(mouse: MouseEvent): void {
		stdin.emit("data", Buffer.from(encodeSgrMouse(mouse)));
	}

	function releasePointer(mouse?: MouseEvent): void {
		if (!pointer) return;
		deliverMouse({ ...(mouse ?? pointer), button: pointer.button, action: "release" });
		pointer = undefined;
	}

	function dispatch(message: TermDrawInput): void {
		if (message.type === "mouse") {
			// Mouse events refer to the old picture, not the layout we may be about to render.
			if (waitingForLayout || message.revision !== viewport.revision) return;
			const mouse = message.mouse;
			const inside = mouse.row >= 0 && mouse.row < viewport.rows && mouse.col >= 0 && mouse.col < viewport.columns;
			if (mouse.action === "release") {
				if (mouse.button === "none" || mouse.button === pointer?.button) releasePointer(inside ? mouse : undefined);
				return;
			}
			if (!inside || (mouse.action === "drag" && mouse.button !== pointer?.button)) return;
			if (mouse.action === "press" && !mouse.button.startsWith("wheel-")) {
				releasePointer();
				pointer = mouse;
			} else if (mouse.action === "drag") {
				pointer = mouse;
			}
			deliverMouse(mouse);
			return;
		}
		if (waitingForLayout || !setup || !stdout) {
			backlog.push(message);
			return;
		}
		if (message.type === "resize") {
			const next = message.viewport;
			// End an in-flight drag on its last old-frame cell before changing the hit grid.
			releasePointer();
			viewport = next;
			waitingForLayout = true;
			stdout.columns = next.columns;
			stdout.rows = next.rows;
			setup.resize(next.columns, next.rows);
			setup.renderer.requestRender();
			void setup.renderer.idle().then(layoutReady).catch(fail);
		} else if (message.type === "key") {
			setup.renderer.keyInput.processParsedKey(toOpenTuiKey(message.key));
		} else {
			setup.renderer.keyInput.processPaste(Buffer.from(message.paste.text), { kind: "text" });
		}
	}

	async function mount(initialViewport: TermDrawViewport): Promise<void> {
		viewport = initialViewport;
		const { columns, rows } = initialViewport;
		const loaded = await rendererModules;
		if ("error" in loaded) throw loaded.error;
		const [{ createTestRenderer }, { TermDrawAppRenderable }] = loaded.modules;
		if (stopped) return;
		stdout = new OffscreenOutput(columns, rows);
		setup = await createTestRenderer({
			width: columns,
			height: rows,
			stdin: stdin as unknown as NodeJS.ReadStream,
			stdout: stdout as unknown as NodeJS.WriteStream,
			useThread: false,
			consoleMode: "disabled",
			openConsoleOnError: false,
			externalOutputMode: "passthrough",
			exitSignals: [],
			exitOnCtrlC: false,
			kittyKeyboard: true,
		});
		if (stopped) {
			setup.renderer.destroy();
			return;
		}
		const { renderer } = setup;
		// Let OpenTUI schedule and coalesce renders. Capture its styled buffer at the end of each draw.
		renderer.addPostProcessFn(buffer => {
			if (stopped) return;
			try {
				const lines = buffer.getSpanLines().map(line => line.spans.map(spanToAnsi).join(""));
				const frame = { type: "frame" as const, viewport, lines };
				if (waitingForLayout) pendingFrame = frame;
				else send(frame);
			} catch (error) {
				fail(error);
			}
		});
		const canvas = new TermDrawAppRenderable(renderer, {
			width: "100%",
			height: "100%",
			showStartupLogo: false,
			cancelOnCtrlC: true,
			footerText: "B Brush • A Select • U Box • P Line • T Text • Enter/Ctrl+S Insert • Ctrl+Q/Ctrl+C Cancel",
			onSave: art => stop({ type: "save", art }),
			onCancel: () => stop({ type: "cancel" }),
		});
		renderer.root.add(canvas);
		canvas.focus();
		await renderer.idle();
		layoutReady();
	}

	let started = false;
	port.on("message", (message: TermDrawWorkerInput) => {
		if (message.type === "close") {
			if (stopped) send({ type: "closed" });
			else stop({ type: "closed" });
			return;
		}
		if (stopped) return;
		if (!started && message.type === "resize") {
			started = true;
			void mount(message.viewport).catch(fail);
			return;
		}
		try {
			dispatch(message);
		} catch (error) {
			fail(error);
		}
	});
}

// In source tests there is no shared CLI worker host to dispatch the selector.
if (parentPort && !Bun.argv.some(isWorkerHostSelector)) startTermDrawWorkerEntry(parentPort);
