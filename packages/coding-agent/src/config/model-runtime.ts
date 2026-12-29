import { discoverSessionAuthStorage as discoverAuthStorage } from "../session/auth-broker-config";
import { initializeModelLane } from "./company-models";
import { ModelRegistry } from "./model-registry";
import type { Settings } from "./settings";

interface ModelRuntimeOptions {
	warn?: boolean;
	/** Opt into using these settings for registry policy as well as auth discovery. */
	useRegistrySettings?: boolean;
	/** Runs after auth discovery, before the registry loads models and their configuration. */
	beforeRegistry?: () => void;
}

/** Open a command's model lane, credentials and registry. The caller owns the returned auth store. */
export async function openModelRuntime(
	settings: Settings,
	{ warn, useRegistrySettings, beforeRegistry }: ModelRuntimeOptions = {},
) {
	const companyOffline = await initializeModelLane(settings, { warn });
	const authStorage = await discoverAuthStorage(undefined, { settings });
	try {
		beforeRegistry?.();
		const modelRegistry = new ModelRegistry(authStorage, undefined, useRegistrySettings ? { settings } : undefined);
		return { authStorage, modelRegistry, companyOffline };
	} catch (error) {
		authStorage.close();
		throw error;
	}
}
