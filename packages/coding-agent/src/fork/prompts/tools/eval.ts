import { prompt } from "@oh-my-pi/pi-utils";
import evalDescription from "../../../prompts/tools/eval.md" with { type: "text" };
import type { ToolSession } from "../../../tools";
import { usePiToolPrompt } from "../pi/profile";
import piEvalDescription from "../pi/tools/eval.md" with { type: "text" };
import piMainEvalDescription from "../pi/tools/eval-main.md" with { type: "text" };

type EvalContext = NonNullable<Parameters<typeof prompt.doc<typeof piEvalDescription>>[1]>;

export function renderEvalDescription(
	context: EvalContext,
	inlineTopics: Record<string, string> | undefined,
	session?: ToolSession,
): string {
	const description = usePiToolPrompt(session)
		? prompt.doc(piMainEvalDescription, context)
		: context.completionOnlyWait
			? prompt.doc(piEvalDescription, context)
			: prompt.doc(evalDescription, context);
	for (const name in inlineTopics) description.block("inlineTopics").append(inlineTopics[name]);
	return description.render();
}
