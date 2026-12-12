/**
 * Split command arguments on spaces/tabs.
 *
 * Default mode treats prose apostrophes literally: a `'`/`"` only delimits when it starts an
 * argument or follows an option `=`, and a matching quote ends one (`--model="model selector"`
 * stays one argument; `don't stop` splits into `don't`, `stop`). `strict` applies shell-style
 * quoting and escapes instead and throws on an unterminated quote or trailing backslash.
 */
export function parseCommandArgs(argsString: string, options?: { strict?: boolean }): string[] {
	const args: string[] = [];
	scanCommandArgs(argsString, options?.strict ?? false, value => args.push(value));
	return args;
}

interface CommandArgument {
	value: string;
	/** Inclusive offset in the original input, including any opening quote. */
	start: number;
	/** Exclusive offset in the original input, including any closing quote. */
	end: number;
}

/** Parse in default mode and retain each argument's raw span for slicing the input. */
export function parseCommandArgsWithSpans(argsString: string): CommandArgument[] {
	const args: CommandArgument[] = [];
	scanCommandArgs(argsString, false, (value, start, end) => args.push({ value, start, end }));
	return args;
}

function scanCommandArgs(
	argsString: string,
	strict: boolean,
	emit: (value: string, start: number, end: number) => void,
): void {
	let current = "";
	let inQuote: string | null = null;
	let start = -1;

	for (let i = 0; i < argsString.length; i++) {
		const char = argsString[i];
		if (!inQuote && (char === " " || char === "\t")) {
			if (current || (strict && start !== -1)) emit(current, start, i);
			current = "";
			start = -1;
			continue;
		}

		const started = start !== -1;
		if (!started) start = i;
		if (strict && char === "\\" && inQuote !== "'") {
			const next = argsString[i + 1];
			if (next === undefined) throw new Error("Incomplete command escape.");
			if (inQuote === null || next === '"' || next === "\\" || next === "$" || next === "`") {
				current += next;
				i++;
				continue;
			}
		}
		if (inQuote) {
			if (char === inQuote) {
				inQuote = null;
			} else {
				current += char;
			}
		} else if ((char === '"' || char === "'") && strict) {
			inQuote = char;
		} else if ((char === '"' || char === "'") && (!started || current.endsWith("="))) {
			const close = findClosingQuote(argsString, i);
			current += close === -1 ? char : argsString.slice(i + 1, close);
			if (close !== -1) i = close;
		} else {
			current += char;
		}
	}

	if (strict && inQuote) throw new Error("Unterminated command quote.");
	if (current || (strict && start !== -1)) emit(current, start, argsString.length);
}

/** Index of the quote matching `argsString[open]` that ends an argument, or -1 when none does. */
function findClosingQuote(argsString: string, open: number): number {
	const quote = argsString[open];
	for (let i = open + 1; i < argsString.length; i++) {
		const next = argsString[i + 1];
		if (argsString[i] === quote && (next === undefined || next === " " || next === "\t")) return i;
	}
	return -1;
}

/**
 * Substitute argument placeholders in template content
 * Supports $1, $2, ... for positional args, $@ and $ARGUMENTS for all args
 *
 * Note: Replacement happens on the template string only. Argument values
 * containing patterns like $1, $@, or $ARGUMENTS are NOT recursively substituted.
 */
export function substituteArgs(content: string, args: string[]): string {
	const allArgs = args.join(" ");

	return content.replace(
		/\$@\[(\d+)(?::(\d*)?)?\]|\$ARGUMENTS|\$@|\$(\d+)/g,
		(match, startRaw?: string, lengthRaw?: string, positionalNum?: string) => {
			if (positionalNum !== undefined) {
				const index = Number.parseInt(positionalNum, 10) - 1;
				return args[index] ?? "";
			}

			if (startRaw !== undefined) {
				const start = Number.parseInt(startRaw, 10);
				if (!Number.isFinite(start) || start < 1) return "";
				const startIndex = start - 1;
				if (startIndex >= args.length) return "";

				if (lengthRaw === undefined || lengthRaw === "") {
					return args.slice(startIndex).join(" ");
				}

				const length = Number.parseInt(lengthRaw, 10);
				if (!Number.isFinite(length) || length <= 0) return "";
				return args.slice(startIndex, startIndex + length).join(" ");
			}

			if (match === "$ARGUMENTS" || match === "$@") {
				return allArgs;
			}

			return match;
		},
	);
}
