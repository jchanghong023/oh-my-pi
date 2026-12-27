import { isRecord } from "@oh-my-pi/pi-utils";
import type { FormAnswer, OptionNote } from "../html-form/data";

export const ASK_TIMED_OUT_UNANSWERED =
	"The ask timed out before the user answered its required fields; no answer was given.";

export function isUnansweredAskTimeout(details: unknown, text?: string): boolean {
	return (
		isRecord(details) &&
		Array.isArray(details.answers) &&
		details.answers.length === 0 &&
		(details.timedOut === true || text === ASK_TIMED_OUT_UNANSWERED)
	);
}

/** Answers and their notes (on options and cards) displayed for an ask tool result. */
export interface AskToolDetails {
	/** Each named field's question and answer text, in form order (from `formAnswers`). */
	answers: FormAnswer[];
	/** Notes attached to options (chosen or not) and cards; separate from the answer data. */
	notes?: OptionNote[];
	/** The deadline ended the ask; an empty answers array means nothing was submitted. */
	timedOut?: boolean;
}
