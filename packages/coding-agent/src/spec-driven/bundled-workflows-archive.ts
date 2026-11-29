/**
 * Placeholder for the bundled-workflow resource archive.
 *
 * A checkout reads resources from `vendor/<name>` and leaves this null.
 * `scripts/embed-bundled-workflows.ts` replaces this module during `Bun.build`
 * with a static file import plus the archive's contents digest, so compiled
 * binaries and npm bundles carry one uncompressed-at-source tar.gz instead of
 * the application text module.
 */
export const embeddedBundledWorkflowArchive: {
	readonly path: string;
	readonly digest: string;
} | null = null;
