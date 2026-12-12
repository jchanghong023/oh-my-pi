import type { KeyEvent, PasteEvent } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";

export interface TermDrawViewport {
	readonly columns: number;
	readonly rows: number;
	readonly revision: number;
}

export type TermDrawInput =
	| { type: "resize"; viewport: TermDrawViewport }
	| { type: "key"; key: KeyEvent }
	| { type: "paste"; paste: PasteEvent }
	| { type: "mouse"; revision: number; mouse: MouseEvent };

export type TermDrawOutput =
	| { type: "frame"; viewport: TermDrawViewport; lines: string[] }
	| { type: "save"; art: string }
	| { type: "cancel" };

export type TermDrawWorkerInput = TermDrawInput | { type: "close" };
export type TermDrawWorkerOutput = TermDrawOutput | { type: "failure"; message: string } | { type: "closed" };
