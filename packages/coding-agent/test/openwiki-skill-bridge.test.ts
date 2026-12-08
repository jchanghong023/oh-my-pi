/**
 * Narrow coverage for the manual-only OpenWiki entry: strict structured cells, user-submission
 * activation ownership, and the scoped tool guard that keeps generic file access out of the run.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { skillCapability } from "@oh-my-pi/pi-coding-agent/capability/skill";
import "@oh-my-pi/pi-coding-agent/discovery";
import { loadProvider } from "./helpers/tcodingagen30-discovery-builtin";
import {
	BUNDLED_OPENWIKI_PROVIDER,
	bindOpenWikiDetails,
	clearOpenWikiActivation,
	getOpenWikiActivationBySession,
	guardOpenWikiPath,
	isOpenWikiOperation,
	isSelectedOpenWikiRoot,
	markOpenWikiDelivered,
	OPENWIKI_TOKEN_KEY,
	resolveOpenWikiToken,
	toolGuardFor,
	updateOpenWikiScope,
	startOpenWikiActivation,
	selectOpenWikiRoot,
} from "../src/openwiki/activation";
import { parseOpenWikiCell } from "../src/eval/openwiki-bridge";

const sessions: string[] = [];
afterEach(() => {
	for (const sessionId of sessions.splice(0)) clearOpenWikiActivation(sessionId);
});

function activate(sessionId: string = crypto.randomUUID(), cwd = path.join(path.sep, "repo")) {
	sessions.push(sessionId);
	const token = startOpenWikiActivation({ sessionId, cwd, skillPath: "/cache/openwiki/SKILL.md", generation: 4 });
	return { token, activation: getOpenWikiActivationBySession(sessionId)! };
}

describe("structured OpenWiki eval cells", () => {
	it("accepts only the private structured JSON form", () => {
		const request = parseOpenWikiCell('openwiki({"token":"t","op":"openwiki_begin","input":{"mode":"init"}})');
		expect(request).toEqual({ token: "t", op: "openwiki_begin", input: { mode: "init" } });
	});

	it("selects the user's quoted --repo and refuses model retargeting", () => {
		const selected = selectOpenWikiRoot('--repo "my repo/other"', path.join(path.sep, "work"));
		expect(selected.error).toBeUndefined();
		expect(selected.root).toBe(path.resolve(path.sep, "work", "my repo", "other"));
		expect(
			isSelectedOpenWikiRoot("other", {
				cwd: path.join(path.sep, "work"),
				root: selected.root!,
			} as never),
		).toBe(false);
		expect(selectOpenWikiRoot('--repo "unterminated', path.join(path.sep, "work")).error).toMatch(/quoting/);
	});
	it.each([
		'const fs = await import("node:fs"); fs.readFile("secret")',
		'openwiki({"op":"openwiki_begin","input":{}}) trailing',
		"openwiki({op: 'openwiki_begin'})",
		'openwiki({"token":"t","op":"openwiki_exec","input":{}})',
		'openwiki({"token":"t","op":"openwiki_begin","input":[]})',
	])("refuses %s", code => {
		expect(() => parseOpenWikiCell(code)).toThrow();
	});

	it("keeps the bridge operation list aligned with pinned Core", () => {
		for (const op of [
			"openwiki_begin",
			"openwiki_search",
			"openwiki_source_paths",
			"openwiki_read_source",
			"openwiki_changed_paths",
			"openwiki_finish",
		]) {
			expect(isOpenWikiOperation(op)).toBe(true);
		}
		expect(isOpenWikiOperation("read")).toBe(false);
	});
});

describe("user-invocation activation", () => {
	it("binds one delivered grant to its session and refuses a replay", () => {
		const { token, activation } = activate();
		const details = { name: "openwiki" };
		bindOpenWikiDetails(activation.sessionId, details);
		expect((details as Record<symbol, unknown>)[OPENWIKI_TOKEN_KEY]).toBe(token);
		expect(resolveOpenWikiToken(token, "other-session")).toBeUndefined();
		expect(resolveOpenWikiToken("forged", activation.sessionId)).toBeUndefined();
		markOpenWikiDelivered(details);
		expect(activation.delivered).toBe(true);
		// A second identical submission (replay) drops the grant instead of extending it.
		markOpenWikiDelivered(details);
		expect(getOpenWikiActivationBySession(activation.sessionId)).toBeUndefined();
	});

	it("single active grant per session", () => {
		const { token: first } = activate("one");
		sessions.push("one");
		const second = startOpenWikiActivation({
			sessionId: "one",
			cwd: path.join(path.sep, "repo"),
			skillPath: "/cache/openwiki/SKILL.md",
			generation: 5,
		});
		expect(resolveOpenWikiToken(first, "one")).toBeUndefined();
		expect(resolveOpenWikiToken(second, "one")?.generation).toBe(5);
	});
	it("clears an assigned page with an explicit undefined scope update", () => {
		const { token, activation } = activate();
		updateOpenWikiScope(token, { assignedPage: "page" });
		updateOpenWikiScope(token, { assignedPage: undefined });
		expect(activation.assignedPage).toBeUndefined();
	});
});

describe("scoped tool guard", () => {
	it("blocks generic repository access but permits the canonical assigned page", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-openwiki-guard-"));
		const page = path.join(dir, "openwiki", "a.md");
		await fs.mkdir(path.dirname(page), { recursive: true });
		await fs.writeFile(page, "---\ntype: page\n---\n");
		const { token, activation } = activate("guard-test", dir);
		bindOpenWikiDetails(activation.sessionId, {});
		updateOpenWikiScope(token, { root: dir, assignedPage: page });
		const guard = await toolGuardFor(activation);
		await expect(guardOpenWikiPath(guard, "src/secret.ts", "read")).rejects.toThrow(/scoped bridge/);
		await expect(guardOpenWikiPath(guard, page, "write")).resolves.toBeUndefined();
		await expect(guardOpenWikiPath(guard, "local://repo/src/secret.ts", "read")).rejects.toThrow(/internal URL/);
		await expect(guardOpenWikiPath(guard, [".env", "src/secret.ts"], "read")).rejects.toThrow(/scoped bridge/);
		await expect(guardOpenWikiPath(guard, path.join(os.tmpdir(), "outside.txt"), "read")).rejects.toThrow(
			/scoped bridge/,
		);
		await fs.rm(dir, { recursive: true, force: true });
	});
	it("also guards a user-selected sibling repository outside the session cwd", async () => {
		const { token, activation } = activate("sibling-test", path.join(path.sep, "work"));
		updateOpenWikiScope(token, { root: path.join(path.sep, "work", "sibling") });
		const guard = await toolGuardFor(activation);
		await expect(
			guardOpenWikiPath(guard, path.join(path.sep, "work", "sibling", "src", "x.ts"), "read"),
		).rejects.toThrow(/scoped bridge/);
	});
});

describe("bundled skill discovery", () => {
	it("provides a hidden manual-only skill without adding a model tool", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-openwiki-skill-"));
		try {
			const skills = await loadProvider<{ name: string; frontmatter?: Record<string, unknown> }>(
				skillCapability.id,
				BUNDLED_OPENWIKI_PROVIDER,
				{ cwd: agentDir, home: agentDir, repoRoot: null, agentDir },
			);
			expect(skills.map(skill => skill.name)).toEqual(["openwiki"]);
			expect(skills[0]?.frontmatter?.hide).toBe(true);
			expect(skills[0]?.frontmatter?.disableModelInvocation).toBe(true);
		} finally {
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});
});
