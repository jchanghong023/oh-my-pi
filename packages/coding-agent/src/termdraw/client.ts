import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import { decodeMouse } from "@oh-my-pi/pi-tui/driver/input/mouse";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { withTimeout } from "@oh-my-pi/pi-utils/async";
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import { TERMDRAW_WORKER_ARG } from "../cli/worker-selectors";
import { SMOKE_TEST_TIMEOUT_MS } from "../subprocess/worker-client";
import type { TermDrawInput, TermDrawOutput, TermDrawWorkerInput, TermDrawWorkerOutput } from "./protocol";

export function startTermDrawWorker(
	onMessage: (message: TermDrawOutput) => void,
	onFailure: (error: Error) => void,
): { send(message: TermDrawInput): void; close(): void } {
	let worker: Worker | undefined;
	let closing = false;
	let closeTimer: ReturnType<typeof setTimeout> | undefined;

	function terminate(): void {
		clearTimeout(closeTimer);
		worker?.terminate();
		worker = undefined;
	}

	function fail(error: Error): void {
		const notify = !closing;
		closing = true;
		terminate();
		if (notify) onFailure(error);
	}

	const host = workerHostEntry();
	try {
		worker = host
			? new Worker(host, { type: "module", argv: [TERMDRAW_WORKER_ARG] })
			: new Worker(new URL("./worker-entry.ts", import.meta.url).href, { type: "module" });
	} catch (error) {
		queueMicrotask(() => fail(error instanceof Error ? error : new Error(String(error))));
	}

	worker?.addEventListener("message", (event: MessageEvent<TermDrawWorkerOutput>) => {
		const message = event.data;
		if (message.type === "closed") terminate();
		else if (message.type === "failure") fail(new Error(message.message));
		else if (!closing) onMessage(message);
	});
	worker?.addEventListener("error", event => {
		event.preventDefault();
		fail(event.error instanceof Error ? event.error : new Error(event.message || "termDRAW worker failed"));
	});
	worker?.addEventListener("close", event => {
		worker = undefined;
		fail(new Error(`termDRAW worker exited (code ${event.code})`));
	});

	return {
		send(message) {
			if (!closing) worker?.postMessage(message);
		},
		close() {
			if (closing) return;
			closing = true;
			if (!worker) return;
			// Give OpenTUI time to release the native renderer before stopping the isolate.
			const message: TermDrawWorkerInput = { type: "close" };
			closeTimer = setTimeout(terminate, 1000);
			worker.postMessage(message);
		},
	};
}

/** Distribution probe: draw and type on the real canvas, then save the resized drawing. */
export async function smokeTestTermDrawWorker(): Promise<void> {
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	let drew = false;
	let typed = false;
	const sendKey = (raw: string) =>
		worker.send({ type: "key", key: decodeKey(raw, { kitty: true, backspaceIsCtrl: false })! });
	const sendMouse = (revision: number, raw: string) =>
		worker.send({ type: "mouse", revision, mouse: decodeMouse(raw)! });
	let sentSave = false;
	const worker = startTermDrawWorker(message => {
		if (message.type === "frame") {
			if (!drew) {
				if (
					message.lines.length !== 32 ||
					!message.lines.some(line => line.includes("\x1b[") && stripEscapes(line).includes("termDRAW!"))
				) {
					reject(new Error("termDRAW smoke: missing styled drawing frame"));
					return;
				}
				drew = true;
				sendMouse(1, "\x1b[<0;8;8M");
				sendMouse(1, "\x1b[<32;12;8M");
				sendMouse(1, "\x1b[<0;12;8m");
				worker.send({ type: "resize", viewport: { columns: 84, rows: 34, revision: 2 } });
			} else if (message.viewport.revision === 2 && !typed) {
				typed = true;
				sendKey("\x1b[116u"); // Kitty T selects text.
				// Click in the four new columns, past the old canvas's right edge.
				sendMouse(2, "\x1b[<0;61;10M");
				sendMouse(2, "\x1b[<0;61;10m");
				sendKey("\x1b[122:90;2u"); // Kitty Shift+Z.
				sendKey("\x1b[27;2;33~"); // modifyOtherKeys Shift+!.
			} else if (
				!sentSave &&
				message.viewport.revision === 2 &&
				stripEscapes(message.lines[9] ?? "").slice(60, 62) === "Z!"
			) {
				sentSave = true;
				sendKey("\x1b[27;5;115~"); // modifyOtherKeys Ctrl+S.
			}
		} else if (message.type === "save") {
			if (message.art.includes("───") && message.art.includes("Z!")) resolve();
			else reject(new Error("termDRAW smoke: the drawing did not survive resize and save"));
		} else if (message.type === "cancel") {
			reject(new Error("termDRAW smoke: unexpected cancellation"));
		}
	}, reject);
	try {
		worker.send({ type: "resize", viewport: { columns: 80, rows: 32, revision: 1 } });
		await withTimeout(promise, SMOKE_TEST_TIMEOUT_MS, "termDRAW smoke: timed out waiting for the drawing");
	} finally {
		worker.close();
	}
}
