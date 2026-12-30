import type { UserMessage } from "@oh-my-pi/pi-ai";
import { prompt, stringifyJson } from "@oh-my-pi/pi-utils";
import excerptTemplate from "../prompts/session/fast-handoff-excerpts.md" with { type: "text" };
import type { SessionEntry } from "./session-entries";

function excerptLine(line: string): string {
	const text = line.trim().replace(/\s+/gu, " ");
	// Unicode mode counts code points, including astral characters, without expanding a long paste into an array.
	return text.replace(/^(.{50}).{2,}(.{49})$/u, "$1…$2");
}

function userExcerpt(content: UserMessage["content"]): string | undefined {
	let first: string | undefined;
	let last: string | undefined;
	function collect(text: string): void {
		for (const [line] of text.matchAll(/[^\r\n\u2028\u2029]+/gu)) {
			if (!line.trim()) continue;
			if (first === undefined) first = line;
			else last = line;
		}
	}
	if (typeof content === "string") collect(content);
	else for (const block of content) if (block.type === "text") collect(block.text);
	if (first === undefined) return undefined;
	return last === undefined ? excerptLine(first) : `${excerptLine(first)}\n> ${excerptLine(last)}`;
}

/** The caller supplies only the branch prefix covered by this handoff, including pre-compaction entries. */
export function appendRecentHistory(summary: string, entries: readonly SessionEntry[]): string {
	const records: ({ text: string } | { tool: string; args: string })[] = [];
	let users = 0;
	let keptToolBatch = false;
	for (let i = entries.length - 1; i >= 0 && users < 5; i--) {
		const entry = entries[i];
		if (entry.type === "reset_boundary") break;
		if (entry.type !== "message") continue;
		const { message } = entry;
		if (message.role === "assistant") {
			if (keptToolBatch) continue;
			for (let j = message.content.length - 1; j >= 0; j--) {
				const block = message.content[j];
				if (block.type !== "toolCall") continue;
				keptToolBatch = true;
				records.push({ tool: block.name, args: stringifyJson(block.arguments) ?? "{}" });
			}
			continue;
		}
		if (
			message.role !== "user" ||
			message.synthetic ||
			message.parentIrc ||
			message.attribution === "agent" ||
			message.historyRewriteAt !== undefined
		) {
			continue;
		}
		const excerpt = userExcerpt(message.content);
		if (excerpt) {
			records.push({ text: excerpt });
			users++;
		}
	}
	return records.length ? prompt.render(excerptTemplate, { summary, records: records.reverse() }).trimEnd() : summary;
}
