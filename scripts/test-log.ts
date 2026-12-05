import * as fs from "node:fs";
import * as path from "node:path";

export interface TestLog {
	fd: number;
	write(text: string): void;
	close(): void;
}

export function openTestLog(repoRoot: string, language: "ts" | "rs"): TestLog {
	const dir = path.join(repoRoot, ".tmp");
	const file = path.join(dir, `test-${language}.log`);
	let fd: number;
	try {
		fs.mkdirSync(dir, { recursive: true });
		const { O_WRONLY, O_CREAT, O_TRUNC, O_APPEND } = fs.constants;
		fd = fs.openSync(file, O_WRONLY | O_CREAT | O_TRUNC | O_APPEND);
	} catch (cause) {
		throw new Error(`Cannot open test log ${file}`, { cause });
	}
	console.log(`Test log: ${file}`);
	return {
		fd,
		write(text) {
			fs.writeFileSync(fd, text);
		},
		close() {
			fs.closeSync(fd);
		},
	};
}
