/**
 * Constants required by the vendored OpenWiki repository lifecycle.
 *
 * Faithful subset of upstream `src/config/constants.ts` at commit
 * 2fa8776fdb2e96a8d0b7f7b2fb3f38306ee5af39. Provider, model, connector, and
 * telemetry configuration is intentionally excluded: OMP supplies the model
 * and credentials from the active session.
 */
export const OPEN_WIKI_DIR = "openwiki";
export const PAGE_MANIFEST_PATH = `${OPEN_WIKI_DIR}/.page-manifest.json`;
export const UPDATE_METADATA_PATH = `${OPEN_WIKI_DIR}/.last-update.json`;

export const BASETEN_API_KEY_ENV_KEY = "BASETEN_API_KEY";
export const COPILOT_API_KEY_ENV_KEY = "COPILOT_API_KEY";
export const FIREWORKS_API_KEY_ENV_KEY = "FIREWORKS_API_KEY";
export const MISTRAL_API_KEY_ENV_KEY = "MISTRAL_API_KEY";
export const NEBIUS_API_KEY_ENV_KEY = "NEBIUS_API_KEY";
export const NVIDIA_API_KEY_ENV_KEY = "NVIDIA_API_KEY";
export const OPENAI_API_KEY_ENV_KEY = "OPENAI_API_KEY";
export const OPENAI_COMPATIBLE_API_KEY_ENV_KEY = "OPENAI_COMPATIBLE_API_KEY";
export const ANTHROPIC_API_KEY_ENV_KEY = "ANTHROPIC_API_KEY";
export const OPENROUTER_API_KEY_ENV_KEY = "OPENROUTER_API_KEY";
export const BEDROCK_AWS_ACCESS_KEY_ID_ENV_KEY = "BEDROCK_AWS_ACCESS_KEY_ID";
export const BEDROCK_AWS_SECRET_ACCESS_KEY_ENV_KEY =
  "BEDROCK_AWS_SECRET_ACCESS_KEY";
export const BEDROCK_AWS_SESSION_TOKEN_ENV_KEY = "BEDROCK_AWS_SESSION_TOKEN";
export const AWS_ACCESS_KEY_ID_ENV_KEY = "AWS_ACCESS_KEY_ID";
export const AWS_SECRET_ACCESS_KEY_ENV_KEY = "AWS_SECRET_ACCESS_KEY";
export const AWS_SESSION_TOKEN_ENV_KEY = "AWS_SESSION_TOKEN";
export const AWS_WEB_IDENTITY_TOKEN_FILE_ENV_KEY =
  "AWS_WEB_IDENTITY_TOKEN_FILE";
export const AWS_BEARER_TOKEN_BEDROCK_ENV_KEY = "AWS_BEARER_TOKEN_BEDROCK";
export const GEMINI_API_KEY_ENV_KEY = "GEMINI_API_KEY";
