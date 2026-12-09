/**
 * OMP-facing entrypoint for the embedded OpenWiki core.
 *
 * The implementation lives in `vendor/openwiki`, adapted from the pinned
 * upstream commit and deliberately free of model registration, external CLI
 * dependencies, and side effects outside the target repository's `openwiki/`.
 */
export {
	createOpenWikiSession,
	OPENWIKI_WRITE_OPERATIONS,
	OPENWIKI_OPERATIONS,
	type OpenWikiApprovalScope,
	type OpenWikiOperation,
	type OpenWikiSession,
} from "../../../../vendor/openwiki/src/index.js";
