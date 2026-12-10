import { type FormAnswer, type OptionNote } from "../html-form/data";

/** Answers and their notes (on chosen options and cards) displayed for an ask tool result. */
export interface AskToolDetails {
	/** Each named field's question and answer text, in form order (from `formAnswers`). */
	answers: FormAnswer[];
	/** Notes attached to chosen options and cards; separate from the answer data. */
	notes?: OptionNote[];
	/** The deadline elapsed without a user submission. */
	timedOut?: boolean;
	repeatSkipped?: true;
	/** Autopilot used the form's validated recommendation after the deadline. */
	usedRecommendation?: true;
}
