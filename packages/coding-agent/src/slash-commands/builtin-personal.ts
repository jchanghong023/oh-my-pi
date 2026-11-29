import { prompt } from "@oh-my-pi/pi-utils";
import jchimePrompt from "../prompts/jchime.md" with { type: "text" };
import minimalPrompt from "../prompts/minimal.md" with { type: "text" };
import type { SlashCommandSpec } from "./types";

const renderMinimalPrompt = prompt.compile(minimalPrompt.trim());
const renderJchimePrompt = prompt.compile(jchimePrompt.trim());

/** Fork-personal prompt commands; registration is wired by the command registry. */
export const personalCommands: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "minimal",
		description: "Complete the task with the smallest sufficient change and directly relevant verification",
		allowArgs: true,
		inlineHint: "[task]",
		handle: command => ({ prompt: renderMinimalPrompt({ task: command.args }) }),
	},
	{
		name: "jchime",
		description: "Diagnose and recover Chinese input in the current intranet Linux terminal",
		allowArgs: true,
		inlineHint: "[symptoms]",
		handle: command => ({ prompt: renderJchimePrompt({ symptoms: command.args }) }),
	},
];
