/**
 * OMP-facing entrypoint for the embedded OpenWiki core.
 *
 * The implementation lives in the root `vendor/openwiki` checkout, adapted from
 * the pinned upstream commit and deliberately free of model registration,
 * external CLI dependencies, and side effects outside the target repository's
 * `openwiki/`. OMP-authored adapters live beside this entry in reviewed source.
 */
export {
	createOpenWikiSession,
	OPENWIKI_WRITE_OPERATIONS,
	OPENWIKI_OPERATIONS,
	type OpenWikiApprovalScope,
	type OpenWikiSession,
} from "#openwiki-core";
