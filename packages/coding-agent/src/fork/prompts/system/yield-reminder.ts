import { prompt } from "@oh-my-pi/pi-utils";
import submitReminderTemplate from "../../../prompts/system/subagent-yield-reminder.md" with { type: "text" };
import reportReminderTemplate from "./subagent-yield-reminder.md" with { type: "text" };

type YieldReminderContext = NonNullable<Parameters<typeof prompt.render<typeof reportReminderTemplate>>[1]>;

export function renderYieldReminder(context: YieldReminderContext): string {
	if (context.budgetStop && context.reportOnly) return prompt.render(reportReminderTemplate, context);
	return prompt.render(submitReminderTemplate, context);
}
