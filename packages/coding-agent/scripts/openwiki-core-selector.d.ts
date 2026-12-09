/** Published typing seam for `#openwiki-core`; checkout builds use the TS entry. */
export interface OpenWikiSessionContext {
	cwd: string;
	signal?: AbortSignal;
	approve?: (scope: OpenWikiApprovalScope) => Promise<void>;
	[key: string]: unknown;
}

export interface OpenWikiApprovalScope {
	roots: readonly string[];
	kind: "read" | "write";
	recursive?: boolean;
}

export interface OpenWikiSession {
	execute(operation: string, input: unknown, context: OpenWikiSessionContext): Promise<unknown>;
}

export declare function createOpenWikiSession(): OpenWikiSession;
export declare const OPENWIKI_OPERATIONS: readonly string[];
export declare const OPENWIKI_WRITE_OPERATIONS: ReadonlySet<string>;
