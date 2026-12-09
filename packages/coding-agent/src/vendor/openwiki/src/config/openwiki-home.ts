import os from "node:os";
import path from "node:path";

export const OPENWIKI_CONFIG_DIR_ENV_KEY = "OPENWIKI_CONFIG_DIR";

export function resolveOpenWikiHomeDir(
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const configuredDir = environment[OPENWIKI_CONFIG_DIR_ENV_KEY]?.trim();

  if (!configuredDir) {
    return path.join(os.homedir(), ".openwiki");
  }

  // `path.resolve` does not expand a leading `~`, and several environments
  // that set env vars (PowerShell, docker-compose, a hand-edited `.env`) leave
  // it literal. Mirror the tilde handling used by `normalizeLocalPath`.
  if (configuredDir === "~") {
    return path.join(os.homedir());
  }

  if (configuredDir.startsWith("~/") || configuredDir.startsWith("~\\")) {
    return path.resolve(os.homedir(), configuredDir.slice(2));
  }

  return path.resolve(configuredDir);
}
