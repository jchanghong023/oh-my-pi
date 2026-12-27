import type { CoordinationDetails } from "./wait";
import type { TruncationResult } from "../streaming-output";
import { type ProcWriteDetails } from "./proc-render";
import { type CfgWriteDetails } from "./cfg-render";
import type { FileDiagnosticsResult } from "./lsp";
import type { OutputMeta } from "../output-meta-format";

type WriteFilePreview = Pick<TruncationResult, "content" | "truncated"> | null;

/** The batch's last edit/write records corrections to earlier file previews. */
export type FormattedWrite = { toolCallId: string; resolvedPath: string } & (
	| { filePreview: WriteFilePreview }
	| { diff: string; diffOmitted?: boolean; firstChangedLine?: number }
);

/** Details returned by the write tool for transcript rendering. */
export interface WriteToolDetails {
	diagnostics?: FileDiagnosticsResult;
	meta?: OutputMeta;
	/** Set when the file was auto-chmod'd because content begins with a `#!` shebang. */
	madeExecutable?: boolean;
	/** Absolute filesystem path the write resolved to. Used by the renderer to wrap
	 * the (possibly cwd-relative) header path in an OSC 8 `file://` hyperlink. */
	resolvedPath?: string;
	/** Bounded preview of the final file text. Null denotes a known unchanged write. */
	filePreview?: WriteFilePreview;
	formattedWrites?: FormattedWrite[];
	message?: CoordinationDetails;
	proc?: ProcWriteDetails;
	cfg?: CfgWriteDetails;
	/** Set when the write touched no files: a peer message, a reply, process stdin, or background-work control. */
	touchesNoFiles?: boolean;
}
