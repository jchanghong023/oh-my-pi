#!/usr/bin/env bun
import * as path from "node:path";
import { prompt } from "@oh-my-pi/pi-utils";
import { Glob } from "bun";

const SOURCE_DIR = path.resolve(import.meta.dir, "../src");
const FORK_PROMPT_DIR = path.join(SOURCE_DIR, "fork", "prompts") + path.sep;

const PROMPT_FORMAT_OPTIONS = {
	renderPhase: "pre-render",
	replaceAsciiSymbols: true,
	normalizeRfc2119: true,
} as const;

const FORK_FORMAT_OPTIONS = { ...PROMPT_FORMAT_OPTIONS, normalizeRfc2119: false };

async function main() {
	const glob = new Glob("**/prompts/**/*.md");
	let changed = 0;
	const check = process.argv.includes("--check");

	for await (const fullPath of glob.scan({ cwd: SOURCE_DIR, absolute: true })) {
		const original = await Bun.file(fullPath).text();
		const isFork = path.normalize(fullPath).startsWith(FORK_PROMPT_DIR);
		const formatted = prompt.format(original, isFork ? FORK_FORMAT_OPTIONS : PROMPT_FORMAT_OPTIONS);
		const output = isFork && !original.endsWith("\n") ? formatted : `${formatted}\n`;

		if (original !== output) {
			if (check) {
				console.log(`Would format: ${fullPath}`);
			} else {
				await Bun.write(fullPath, output);
				console.log(`Formatted: ${fullPath}`);
			}
			changed++;
		}
	}

	if (check && changed > 0) {
		console.log(`\n${changed} file(s) need formatting. Run 'bun run format-prompts' to fix.`);
		process.exit(1);
	} else if (changed === 0) {
		console.log("All prompt files are formatted.");
	} else {
		console.log(`\nFormatted ${changed} file(s).`);
	}
}

main();
