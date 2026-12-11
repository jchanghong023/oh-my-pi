import { clearSubmittedText } from "./helpers/draft";
import type { SlashCommandSpec } from "./types";
import { MAGIC_KEYWORDS } from "../modes/magic-keywords";
import { cfgMagicKeyword, cfgMagicKeywordsEnabled } from "../modes/settings";

/**
 * Slash commands for the magic keywords that also have one: `/ultrathink`,
 * `/orchestrate`, and `/workflowz`. Each submits its keyword exactly once with
 * the caller's task; the keyword machinery supplies the hidden notice, so the
 * handler never injects guidance or schedules a second turn itself.
 *
 * A keyword whose settings toggle is off or whose required tools are inactive
 * reports why and consumes the command without submitting anything.
 *
 * Registration is wired by the command registry.
 */
/** Keyword ids that also expose a slash command (`/ultrathink`, `/orchestrate`, `/workflowz`). */
const SLASH_COMMAND_KEYWORD_IDS: Record<string, true> = { ultrathink: true, orchestrate: true, workflow: true };
export const magicKeywordCommands: ReadonlyArray<SlashCommandSpec> = MAGIC_KEYWORDS.filter(
	keyword => keyword.id in SLASH_COMMAND_KEYWORD_IDS,
).map(keyword => ({
	name: keyword.word,
	description: `Send the ${keyword.word} magic keyword`,
	allowArgs: true,
	inlineHint: "[task]",
	handleTui: (command, runtime) => {
		clearSubmittedText(runtime);
		const { session, settings } = runtime.ctx;
		if (!cfgMagicKeywordsEnabled.get(settings) || !cfgMagicKeyword[keyword.id].get(settings)) {
			runtime.ctx.showWarning(`/${keyword.word} is disabled in Magic Keywords settings.`);
			return;
		}
		if (keyword.requires.length > 0) {
			const enabled = session.getEnabledToolNames();
			const missing = keyword.requires.filter(tool => !enabled.includes(tool));
			if (missing.length > 0) {
				runtime.ctx.showWarning(`/${keyword.word} requires enabled tools: ${missing.join(", ")}.`);
				return;
			}
		}
		const args = command.args.trim();
		return { prompt: args ? `${keyword.word} ${args}` : keyword.word };
	},
}));
