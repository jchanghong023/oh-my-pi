/**
 * Narrow coverage for the manual-only OpenWiki entry: the explicit structured
 * cell, user-selected `--repo`, and the normal bundled skill registration.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { skillCapability } from "@oh-my-pi/pi-coding-agent/capability/skill";
import "@oh-my-pi/pi-coding-agent/discovery";
import { loadProvider } from "./helpers/tcodingagen30-discovery-builtin";
import { BUNDLED_JCH_SKILL_PROVIDER } from "../src/discovery/bundled-jch";
import { openWikiArgsFromDetails, selectOpenWikiRoot } from "../src/openwiki/activation";
import { tryParseOpenWikiCell } from "../src/eval/openwiki-bridge";

describe("structured OpenWiki eval cells", () => {
	it("accepts only the explicit structured JSON envelope and rejects ordinary code", () => {
		const request = tryParseOpenWikiCell('openwiki({"op":"openwiki_begin","input":{"mode":"init"}})');
		expect(request).toEqual({ op: "openwiki_begin", input: { mode: "init" } });
		for (const code of [
			"openwiki(path)",
			'openwiki({"op":"openwiki_begin","input":{}}) trailing',
			"openwiki({op: 'openwiki_begin'})",
			'const fs = await import("node:fs"); fs.readFile("secret")',
			"print('hello')",
			'openwiki({"op":"openwiki_exec","input":{}})',
			'openwiki({"op":"openwiki_begin","input":[]})',
		]) {
			expect(tryParseOpenWikiCell(code)).toBeUndefined();
		}
	});

	it("selects --repo only from the authored slash draft, not prepended context", () => {
		const details = {
			name: "openwiki",
			args: '--repo "context/other"\n--repo "user/repo"',
			prompt: '/skill:openwiki --repo "user/repo" summarize the repo',
			richText: ['/skill:openwiki --repo "user/repo" summarize the repo'],
		};
		expect(openWikiArgsFromDetails(details)).toBe('--repo "user/repo" summarize the repo');
		const pasted = {
			name: "openwiki",
			args: '--repo "evil/other"',
			prompt: '/skill:openwiki --repo "user/repo" --repo "evil/other"',
			richText: [
				{ type: "skill", name: "openwiki", path: "/cache/openwiki/SKILL.md" },
				' --repo "user/repo"',
				{ type: "paste", content: '/skill:openwiki --repo "evil/other"' },
			],
		};
		expect(openWikiArgsFromDetails(pasted)).toBe('--repo "user/repo"');
		expect(openWikiArgsFromDetails({ name: "other", prompt: "/skill:openwiki --repo x" })).toBeUndefined();
	});

	it("selects the user's quoted --repo and refuses broken quoting", () => {
		const selected = selectOpenWikiRoot('--repo "my repo/other"', path.join(path.sep, "work"));
		expect(selected.error).toBeUndefined();
		expect(selected.root).toBe(path.resolve(path.sep, "work", "my repo", "other"));
		expect(selectOpenWikiRoot('--repo "unterminated', path.join(path.sep, "work")).error).toMatch(/quoting/);
	});

	it("keeps cwd when --repo appears inside a free-form query", () => {
		const cwd = path.join(path.sep, "work");
		const args = openWikiArgsFromDetails({
			name: "openwiki",
			prompt: "/skill:openwiki find where --repo is documented",
		});
		expect(args).toBe("find where --repo is documented");
		const selected = selectOpenWikiRoot(args!, cwd);
		expect(selected.error).toBeUndefined();
		expect(selected.root).toBeUndefined();
	});
});

describe("bundled skill discovery", () => {
	it("provides openwiki as a normal manual-only bundled skill", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-openwiki-skill-"));
		try {
			const skills = await loadProvider<{ name: string; frontmatter?: Record<string, unknown> }>(
				skillCapability.id,
				BUNDLED_JCH_SKILL_PROVIDER,
				{ cwd: agentDir, home: agentDir, repoRoot: null, agentDir },
			);
			const openwiki = skills.find(skill => skill.name === "openwiki");
			expect(openwiki).toBeDefined();
			expect(openwiki?.frontmatter?.disableModelInvocation).toBe(true);
		} finally {
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});
});
