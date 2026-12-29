export interface Options {
	cwd?: string;
	env?: Record<string, string>;
	stdin?: string;
}

export interface CommandResult {
	code: number;
	stdout: string;
	stderr: string;
}

export interface Context {
	readonly root: string;
	readonly dir: string;
	readonly cwd: string;
	readonly profile: string;
	readonly env: Record<string, string>;
	readonly signal: AbortSignal;
	readonly timeoutMs: number;
	step(name: string): void;
	check(ok: unknown, expected: string, actual: unknown): asserts ok;
	equal(actual: unknown, expected: unknown): void;
	block(reason: string): never;
	defer(cleanup: () => void | Promise<void>): void;
	capture(label: string, value: string): void;
	secret(value: string): void;
	wait(predicate: () => boolean | Promise<boolean>, expected: string, timeoutMs?: number): Promise<void>;
	run(argv: string[], options?: Options): Promise<CommandResult>;
	cliArgs(args: string[]): string[];
	cli(args: string[], options?: Options): Promise<CommandResult>;
}

interface CaseOptions {
	kind?: "normal" | "model" | "team";
	timeoutMs?: number;
	exclusive?: boolean;
	/** Only the two file attribution scenarios need a workspace outside the OS temp privacy exclusion. */
	trackFileChanges?: boolean;
	skip?: string;
}

export interface TestCase extends CaseOptions {
	name: string;
	body: (t: Context) => Promise<void> | void;
}

export function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
		throw error;
	}
}

// Importing a file only declares cases. Nothing is launched by general test discovery.
export function test(name: string, body: TestCase["body"], options: CaseOptions = {}): TestCase {
	return { name, body, ...options };
}
