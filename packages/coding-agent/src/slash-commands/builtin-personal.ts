import { prompt } from "@oh-my-pi/pi-utils";
import jchimePrompt from "../prompts/jchime.md" with { type: "text" };
import type { SlashCommandSpec } from "./types";

/** Fork-personal prompt commands; registration is wired by the command registry. */
export const personalCommands: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "jchime",
		description: "Diagnose and recover Chinese input in the current intranet Linux terminal",
		allowArgs: true,
		inlineHint: "[symptoms]",
		handle: command => ({ prompt: prompt.render(jchimePrompt, { symptoms: command.args }) }),
	},
];
