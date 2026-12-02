import { AsyncLocalStorage } from "node:async_hooks";
import * as path from "node:path";
import { getBundledWorkflowRoot } from "./bundled-workflows";
import type { OpenSpecRequest } from "./openspec-request";

export type { OpenSpecRequest } from "./openspec-request";

interface OpenSpecCore {
	runOpenSpec(cwd: string, request: OpenSpecRequest): Promise<unknown>;
	setPackageSchemasDir(resolveDir: () => string): void;
}

const activeSchemasDir = new AsyncLocalStorage<string>();
let openSpecCore: OpenSpecCore | undefined;

export async function runBundledOpenSpec(
	cwd: string,
	agentDir: string | undefined,
	request: OpenSpecRequest,
): Promise<unknown> {
	const schemasDir = path.join(await getBundledWorkflowRoot("openspec", agentDir), "schemas");
	if (!openSpecCore) {
		// Bun resolves this exact literal to the vendored source in builds and
		// to the published in-process bundle in npm source installs.
		const core: OpenSpecCore = require("#openspec-vendor");
		// Install one resolver. Parallel sessions can use different agent caches
		// without changing the schema path observed by in-flight operations.
		core.setPackageSchemasDir(() => activeSchemasDir.getStore() ?? schemasDir);
		openSpecCore = core;
	}
	return activeSchemasDir.run(schemasDir, openSpecCore.runOpenSpec, cwd, request);
}
