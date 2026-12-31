import { prompt } from "@oh-my-pi/pi-utils";
import evalDescription from "../../../prompts/tools/eval.md" with { type: "text" };
import piEvalDescription from "../pi/tools/eval.md" with { type: "text" };

type EvalContext = NonNullable<Parameters<typeof prompt.doc<typeof piEvalDescription>>[1]>;

export function evalDescriptionDoc(context: EvalContext) {
	return context.completionOnlyWait ? prompt.doc(piEvalDescription, context) : prompt.doc(evalDescription, context);
}
