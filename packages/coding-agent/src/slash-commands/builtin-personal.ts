import { prompt } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../async/job-manager";
import jchimePrompt from "../prompts/jchime.md" with { type: "text" };
import { cfgTaskMaxConcurrency } from "../task/settings";
import { thenClear } from "./helpers/spec-handlers";
import type { SlashCommandSpec } from "./types";

const maxConcurrency = 100;
const concurrencyHint = `[1-${maxConcurrency}|reset]`;

export const personalCommands: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "maxconcurrency",
		description: "Show or temporarily set this session's subagent concurrency limit",
		allowArgs: true,
		inlineHint: concurrencyHint,
		handleTui: thenClear((ctx, { args }) => {
			const { session } = ctx;
			const arg = args.trim();
			if (arg === "reset") session.taskConcurrencyOverride = undefined;
			else if (arg) {
				const limit = Number(arg);
				if (!/^\d+$/.test(arg) || limit < 1 || limit > maxConcurrency) {
					return ctx.showWarning(`Usage: /maxconcurrency ${concurrencyHint}`);
				}
				session.taskConcurrencyOverride = limit;
			}
			if (arg && session.asyncJobManager instanceof AsyncJobManager) {
				session.asyncJobManager.notifyTaskConcurrencyChanged();
			}
			const limit = session.taskConcurrencyOverride ?? cfgTaskMaxConcurrency.get(session.settings);
			ctx.showStatus(`Max concurrent tasks: ${limit || "Unlimited"}`);
		}),
	},
	{
		name: "jchime",
		description: "Diagnose and recover Chinese input in the current intranet Linux terminal",
		allowArgs: true,
		inlineHint: "[symptoms]",
		handle: command => ({ prompt: prompt.render(jchimePrompt, { symptoms: command.args }) }),
	},
];
