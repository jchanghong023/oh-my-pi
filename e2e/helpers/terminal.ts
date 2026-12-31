import * as path from "node:path";
import { normalizePtyDimensions, Process, PtySession } from "@oh-my-pi/pi-natives";
import { KittyTerminal } from "kitty-vt-wasm";
import type { Context } from "./suite";

interface TerminalOptions {
	cwd?: string;
	env?: Record<string, string>;
	cols?: number;
	rows?: number;
}

interface TerminalCell {
	text: string;
	fg: number | null;
	bold: boolean;
	dim: boolean;
	strikethrough: boolean;
}

export interface TerminalInput {
	keys(key: string): Promise<void>;
	type(text: string): Promise<void>;
}

export async function submit(ui: TerminalInput, text: string): Promise<void> {
	await ui.type(text);
	await ui.keys("enter");
}

export interface Terminal extends TerminalInput {
	paste(text: string): Promise<void>;
	resize(cols: number, rows: number): Promise<void>;
	screen(): Promise<string>;
	cell(col: number, row: number): TerminalCell | null;
	wait(text: string | RegExp, timeoutMs?: number): Promise<string>;
	escapeWithNextCursorReport(): Promise<void>;
	osc(code: number): readonly string[];
	waitOsc(code: number, payload: string | RegExp, timeoutMs?: number): Promise<string>;
	replyProgramStatus(): Promise<void>;
	quit(): Promise<void>;
	close(): Promise<void>;
}

type Input = { op: "write"; text: string } | { op: "resize"; cols: number; rows: number };
type Output =
	| { op: "started" }
	| { op: "data"; text: string }
	| { op: "exit"; code: number }
	| { op: "failed"; message: string };

const navigation = new Map(Object.entries({ up: "A", down: "B", right: "C", left: "D", home: "H", end: "F" }));
const functionKeys = ["OP", "OQ", "OR", "OS", "[15~", "[17~", "[18~", "[19~", "[20~", "[21~", "[23~", "[24~"];
const tilde = new Map(Object.entries({ insert: "2", delete: "3", pageup: "5", pagedown: "6" }));
const textKeys = new Map(
	Object.entries({ enter: "\r", tab: "\t", escape: "\x1b", esc: "\x1b", backspace: "\x7f", space: " " }),
);

/** Encode one key event as terminal input, not an injection into OMP's decoder. */
function keyBytes(key: string): string {
	const parts = key.toLowerCase().split("+");
	const name = parts.pop() ?? "";
	const ctrl = parts.includes("ctrl");
	const alt = parts.includes("alt");
	const shift = parts.includes("shift");
	if (parts.length !== Number(ctrl) + Number(alt) + Number(shift)) throw new Error(`Invalid terminal key: ${key}`);
	const mod = 1 + Number(shift) + 2 * Number(alt) + 4 * Number(ctrl);
	const final = navigation.get(name);
	if (final) return mod === 1 ? `\x1b[${final}` : `\x1b[1;${mod}${final}`;
	const number = tilde.get(name);
	if (number) return mod === 1 ? `\x1b[${number}~` : `\x1b[${number};${mod}~`;
	if (/^f(?:[1-9]|1[0-2])$/.test(name)) {
		const sequence = functionKeys[Number(name.slice(1)) - 1];
		if (mod === 1) return `\x1b${sequence}`;
		if (sequence.startsWith("O")) return `\x1b[1;${mod}${sequence[1]}`;
		return `\x1b${sequence.slice(0, -1)};${mod}~`;
	}
	if (name === "tab" && mod === 2) return "\x1b[Z";
	const text = textKeys.get(name) ?? (name.length === 1 ? name : "");
	if (!text) throw new Error(`Unknown terminal key: ${key}`);
	if (mod === 1) return text;
	if (mod === 2 && !textKeys.has(name)) return text.toUpperCase();
	// CSI-u keeps Ctrl+Shift+O and Ctrl+O distinct, and avoids conflating Ctrl+J with Enter.
	return `\x1b[${text.charCodeAt(0)};${mod}u`;
}

const envKey = "OMP_E2E_CONPTY_ENV";
const envPreload = `
// The Windows restart supervisor forwards --preload to its already isolated child.
if (process.env.${envKey}) {
	const clean = JSON.parse(process.env.${envKey});
	for (const name of Object.keys(process.env)) {
		if (!Object.hasOwn(clean, name.toUpperCase())) delete process.env[name];
	}
	Object.assign(process.env, clean);
}
`;

/** Native startArgv inherits the Windows registry environment before applying explicit overrides. */
async function runPtyWorker(): Promise<void> {
	const [cols, rows, preload, application, ...args] = process.argv.slice(2);
	const pty = new PtySession();
	const stop = () => pty.kill();
	const send = (message: Output) => {
		if (process.connected) process.send?.(message);
	};
	process.on("disconnect", stop);
	process.on("message", (data: unknown) => {
		const message = data as Input;
		switch (message.op) {
			case "write":
				pty.write(message.text);
				break;
			case "resize":
				pty.resize(message.cols, message.rows);
				break;
		}
	});
	try {
		if (!process.connected) return;
		const clean = process.env[envKey];
		if (!clean) throw new Error("缺少 ConPTY 用例隔离环境");
		const env = {
			BUN_OPTIONS: "",
			NODE_OPTIONS: "",
			...(JSON.parse(clean) as Record<string, string>),
			[envKey]: clean,
		};
		const failed = (error: Error) => send({ op: "failed", message: error.message });
		const result = await pty.startArgv(
			{
				application,
				args: ["--no-env-file", "--preload", preload, ...args],
				cwd: process.cwd(),
				cols: Number(cols),
				rows: Number(rows),
				env,
			},
			(error, text) => (error ? failed(error) : send({ op: "data", text })),
			error => {
				if (error) failed(error);
				else if (!process.connected) stop();
				else send({ op: "started" });
			},
		);
		send({ op: "exit", code: result.exitCode ?? (result.cancelled ? -9 : 1) });
	} catch (error) {
		send({ op: "failed", message: String(error) });
	} finally {
		process.off("disconnect", stop);
		if (process.connected) process.disconnect?.();
	}
}

if (import.meta.main) await runPtyWorker();

export type TerminalContext = Pick<
	Context,
	"dir" | "cwd" | "env" | "signal" | "cliArgs" | "block" | "wait" | "equal" | "capture" | "defer"
>;

export async function terminal(
	t: TerminalContext,
	args: string[] = [],
	options: TerminalOptions = {},
): Promise<Terminal> {
	if (process.platform !== "win32") t.block("真实终端验收需要 Windows ConPTY");
	const argv = t.cliArgs(args);
	const { cols, rows } = normalizePtyDimensions(options.cols ?? 120, options.rows ?? 40);
	// Windows variable names are case-insensitive; let explicit overrides win regardless of spelling.
	const env = { TERM: "xterm-256color", COLORTERM: "truecolor" } as Record<string, string>;
	for (const source of [t.env, options.env]) {
		if (!source) continue;
		for (const [name, value] of Object.entries(source)) env[name.toUpperCase()] = value;
	}
	const preload = path.join(t.dir, `terminal-env-${crypto.randomUUID()}.js`);
	// Scrub registry-only variables before the source CLI imports anything. No values go into this file.
	await Bun.write(preload, envPreload);
	t.signal.throwIfAborted();
	// Same VT engine as the repo's tui tool; only text, replies, and resize are needed here.
	const screen = await KittyTerminal.create({
		columns: cols,
		rows,
		// Unsupported host notifications (including OSC 7501) must not log raw payloads to stderr.
		onEvent: () => undefined,
	});
	const visible = () => Array.from({ length: screen.rows }, (_, row) => screen.line(row)).join("\n");
	const started = Promise.withResolvers<void>();
	const oscRecords = new Map<number, string[]>();
	const oscFrame = /\x1b\](\d+);([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
	let oscTail = "";
	const observeOsc = (chunk: string) => {
		if (!oscTail && !chunk.includes("\x1b]") && !chunk.endsWith("\x1b")) return;
		const text = oscTail + chunk;
		let end = 0;
		for (const { 1: id, 2: payload, index, 0: frame } of text.matchAll(oscFrame)) {
			end = index + frame.length;
			const code = Number(id);
			if (code !== 0 && code !== 2 && code !== 7501) continue;
			const records = oscRecords.get(code);
			if (!records) oscRecords.set(code, [payload]);
			else {
				if (records.length === 128) records.shift();
				records.push(payload);
			}
		}
		// A ConPTY read can end at any point in an OSC, including inside its terminator.
		const start = text.lastIndexOf("\x1b]");
		const tail = start >= end && text.length - start <= 4096 ? text.slice(start) : "";
		oscTail = /^\x1b\][^\x07\x1b]*\x1b?$/.test(tail) ? tail : text.endsWith("\x1b") ? "\x1b" : "";
	};
	let failure: Error | undefined;
	let exitCode: number | undefined;
	let closing: Promise<void> | undefined;
	const fail = (error: Error) => {
		failure ??= error;
		started.reject(failure);
	};
	try {
		t.signal.throwIfAborted();
		const worker = Bun.spawn({
			cmd: [process.execPath, "--no-env-file", import.meta.path, String(cols), String(rows), preload, ...argv],
			cwd: options.cwd ?? t.cwd,
			env: { ...env, [envKey]: JSON.stringify(env) },
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
			windowsHide: true,
			ipc(message: Output) {
				switch (message.op) {
					case "started":
						started.resolve();
						break;
					case "data":
						if (!closing) {
							observeOsc(message.text);
							screen.write(message.text);
						}
						break;
					case "failed":
						fail(new Error(message.message));
						break;
					case "exit":
						exitCode = message.code;
						fail(new Error(`OMP 终端进程已退出（退出码 ${message.code}）`));
						break;
				}
			},
		});
		void worker.exited.then(code => fail(new Error(`ConPTY 驱动进程已退出（退出码 ${code}）`)));
		const cursorReport = /\x1b\[\d+;\d+R/;
		let cursorHandshake = true;
		let combineEscape = false;
		screen.onOutput = bytes => {
			if (closing || failure) return;
			let text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString();
			if (cursorHandshake) {
				// The native host already answers ConPTY's initial cursor-position query.
				const filtered = text.replace(cursorReport, "");
				if (filtered !== text) cursorHandshake = false;
				text = filtered;
			}
			if (!text) return;
			if (combineEscape && cursorReport.test(text)) {
				// Keep Esc and this real CPR in one write. Other replies are untouched.
				worker.send({ op: "write", text: text.replace(cursorReport, "\x1b$&") } satisfies Input);
				combineEscape = false;
			} else {
				worker.send({ op: "write", text } satisfies Input);
			}
		};
		const close = () =>
			(closing ??= (async () => {
				t.signal.removeEventListener("abort", abort);
				const expired = Promise.withResolvers<never>();
				const timer = setTimeout(() => expired.reject(new Error("ConPTY 驱动进程清理超时")), 4000);
				try {
					t.capture("terminal", `── ConPTY ${screen.columns}x${screen.rows} ──\n${visible()}`);
					if (worker.exitCode === null) worker.disconnect(); // Stop and reap ConPTY in the worker first.
					const code = await Promise.race([worker.exited, expired.promise]);
					if (code !== 0) throw new Error(`ConPTY 驱动进程清理失败（退出码 ${code}）`);
				} finally {
					clearTimeout(timer);
					screen.dispose();
					if (worker.exitCode === null) {
						const tree = Process.fromPid(worker.pid);
						if (tree) tree.killTree();
						else worker.kill();
					}
				}
			})());
		const abort = () => {
			void close().catch(() => {});
		};
		t.defer(close);
		t.signal.addEventListener("abort", abort, { once: true });
		try {
			await started.promise;
			t.signal.throwIfAborted();
		} catch (error) {
			await close().catch(() => {}); // The deferred cleanup also reports its own failure.
			throw error;
		}
		const active = () => {
			t.signal.throwIfAborted();
			if (failure) throw failure;
			if (closing) throw new Error("终端已关闭");
		};
		const write = (text: string) => {
			active();
			worker.send({ op: "write", text } satisfies Input);
		};
		const viewport = () => {
			if (closing) throw new Error("终端已关闭");
			return visible();
		};
		return {
			async quit(this: Terminal) {
				await submit(this, "/quit");
				await t.wait(
					() => {
						if (exitCode !== undefined) return true;
						active();
						return false;
					},
					"/quit 正常退出真实终端进程",
					5000,
				);
				t.equal(exitCode, 0);
				await close();
			},
			async keys(key) {
				write(keyBytes(key));
			},
			async type(text) {
				write(text);
			},
			async paste(text) {
				write(`\x1b[200~${text}\x1b[201~`);
			},
			async resize(cols, rows) {
				active();
				const size = normalizePtyDimensions(cols, rows);
				screen.resize(size.cols, size.rows);
				worker.send({ op: "resize", ...size } satisfies Input);
			},
			async screen() {
				return viewport();
			},
			cell(col, row) {
				if (closing) throw new Error("终端已关闭");
				const cell = screen.cell(col, row);
				if (!cell) return null;
				const { ch, combining, bold, dim, strikethrough } = cell;
				const fg = cell.fg ?? screen.defaultFg;
				return {
					text: combining.length ? ch + combining.join("") : ch,
					fg: fg === null ? null : "rgb" in fg ? fg.rgb : screen.paletteColor(fg.index),
					bold,
					dim,
					strikethrough,
				};
			},
			osc(code) {
				return oscRecords.get(code)?.slice() ?? [];
			},
			async waitOsc(code, payload, timeoutMs) {
				const pattern =
					typeof payload === "string" ? payload : new RegExp(payload.source, payload.flags.replace(/[gy]/g, ""));
				let match: string | undefined;
				await t.wait(
					() => {
						match = oscRecords
							.get(code)
							?.find(value => (typeof pattern === "string" ? value === pattern : pattern.test(value)));
						if (match !== undefined) return true;
						active();
						return false;
					},
					`终端收到 OSC ${code} ${String(payload)}`,
					timeoutMs,
				);
				return match!;
			},
			async replyProgramStatus() {
				write("\x1b]7501;?:states=working,blocked\x1b\\");
			},
			async escapeWithNextCursorReport() {
				active();
				if (combineEscape) throw new Error("已在等待下一次光标位置查询");
				combineEscape = true;
				try {
					await t.wait(() => {
						active();
						return !combineEscape;
					}, "终端收到光标位置查询，并在同一次写入中发送 Esc 和原样光标位置回复");
				} finally {
					combineEscape = false;
				}
			},
			async wait(text, timeoutMs) {
				const pattern = typeof text === "string" ? text : new RegExp(text.source, text.flags.replace(/[gy]/g, ""));
				let actual = "";
				await t.wait(
					() => {
						actual = viewport();
						if (typeof pattern === "string" ? actual.includes(pattern) : pattern.test(actual)) return true;
						active();
						return false;
					},
					`终端屏幕出现 ${String(text)}`,
					timeoutMs,
				);
				return actual;
			},
			close,
		};
	} catch (error) {
		if (!closing) screen.dispose();
		throw error;
	}
}
