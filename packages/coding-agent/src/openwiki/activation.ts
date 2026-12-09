/**
 * OpenWiki skill identity and repository selection for the bundled manual skill.
 *
 * Authorization comes only from the user's own `/skill:openwiki` message, read
 * through AgentSession's existing user-attributed skill metadata. There are no
 * tokens, grants, queues or custom tool guards: the bridge is reachable only
 * from an `openwiki({op,input})` cell while that message is the current turn.
 */
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import { parseSkillInvocation } from "../extensibility/skills";
import { OPENWIKI_OPERATIONS, type OpenWikiOperation } from "./core";

const OPENWIKI_SKILL_NAME = "openwiki";

const OPERATIONS = new Set<string>(OPENWIKI_OPERATIONS);

export function isOpenWikiOperation(op: string): op is OpenWikiOperation {
	return OPERATIONS.has(op);
}

/**
 * Parse only a leading `--repo` option value from the user's authored skill arguments.
 * A `--repo` appearing later in a free-form query never selects a repository;
 * ordinary task prose (including apostrophes) is never shell-parsed, and an
 * unquoted Windows path keeps its backslashes.
 */
export function selectOpenWikiRoot(args: string, cwd: string): { root: string | undefined; error?: string } {
	const match = /^--repo(?:=|\s+)([\s\S]*)$/.exec(args.trimStart());
	if (!match) return { root: undefined };
	const rest = match[1]!.trimStart();
	if (!rest) return { root: undefined, error: "--repo needs a path; quote paths containing spaces." };
	let value: string;
	if (rest[0] === '"' || rest[0] === "'") {
		const quote = rest[0];
		const end = rest.indexOf(quote, 1);
		if (end < 0) return { root: undefined, error: "Invalid --repo quoting in the /skill:openwiki invocation." };
		value = rest.slice(1, end);
	} else {
		const end = rest.search(/\s/);
		value = end < 0 ? rest : rest.slice(0, end);
	}
	if (!value) return { root: undefined, error: "--repo needs a path." };
	return { root: path.resolve(cwd, value) };
}

/**
 * Read `--repo` args from the user's own `/skill:openwiki` draft. CLI stdin and
 * `@file` context are prepended to `details.args`, so they must never select a
 * repository; interactive `details.prompt` can likewise expand pasted text.
 */
export function openWikiArgsFromDetails(details: unknown): string | undefined {
	if (!isRecord(details) || details.name !== OPENWIKI_SKILL_NAME) return undefined;
	if (Array.isArray(details.richText)) {
		const parts: readonly unknown[] = details.richText;
		const literals = parts.filter((part): part is string => typeof part === "string");
		const hasSkillAtom = parts.some(
			part => isRecord(part) && part.type === "skill" && part.name === OPENWIKI_SKILL_NAME,
		);
		// The skill atom and literal strings are authored arguments; paste and attachment atoms are context.
		if (hasSkillAtom) return literals.join(" ").trim();
		const fromLiterals = parseSkillInvocation(literals.join(" "));
		return fromLiterals?.name === OPENWIKI_SKILL_NAME ? (fromLiterals.args ?? "") : undefined;
	}
	// Plain CLI fallback: `details.prompt` is the authored draft, not context-prefixed `details.args`.
	if (typeof details.prompt !== "string") return undefined;
	const invocation = parseSkillInvocation(details.prompt);
	return invocation?.name === OPENWIKI_SKILL_NAME ? (invocation.args ?? "") : undefined;
}
