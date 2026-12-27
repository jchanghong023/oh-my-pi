import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { __saveDirsForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { cfgShareRedactSecrets, cfgShareServerUrl, cfgShareStore } from "../src/commands/settings";
import * as open from "../src/utils/open";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { interactiveFixture } from "./helpers/ucodingagen25";

const shareId = "synthetic-share-id";
const publicText = "Synthetic transcript: keep the context";
const fakeToken = `ghp_${"notarealtoken12345".repeat(2)}`;
const disabledWarning = /redaction was disabled/i;

async function openSharedSnapshot(url: URL, sealed: Uint8Array<ArrayBuffer>): Promise<string> {
	const key = await crypto.subtle.importKey("raw", Buffer.from(url.hash.slice(1), "base64url"), "AES-GCM", false, [
		"decrypt",
	]);
	const compressed = await crypto.subtle.decrypt(
		{ name: "AES-GCM", iv: sealed.subarray(0, 12) },
		key,
		sealed.subarray(12),
	);
	return new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(compressed)));
}

describe("/share redaction in terminal and headless command entry points", () => {
	let agentDir: TempDir;
	let restoreDirs: () => void;
	beforeEach(() => {
		restoreDirs = __saveDirsForTests();
		agentDir = TempDir.createSync("omp-share-entry-agent-");
		setAgentDir(agentDir.path());
	});
	const fixture = interactiveFixture("omp-share-entry-", { columns: 120, rows: 32 });
	afterEach(async () => {
		try {
			AgentStorage.close();
			HistoryStorage.close();
			closeSessionIndex();
			closeModelCache();
			await agentDir.remove();
		} finally {
			restoreDirs();
		}
	});

	it.each([
		["terminal", "default"],
		["terminal", "disabled"],
		["headless", "default"],
		["headless", "disabled"],
	] as const)("%s reports and uploads the snapshot with %s redaction", async (entry, redaction) => {
		const { mode, session, term } = fixture;
		const uploads: Uint8Array<ArrayBuffer>[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.method !== "POST") return new Response(null, { status: 405 });
				uploads.push(new Uint8Array(await request.arrayBuffer()));
				return Response.json({ id: shareId });
			},
		});
		const fetch = globalThis.fetch;
		using _localOnly = spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch((input, init) => {
				const url = input instanceof Request ? input.url : String(input);
				if (new URL(url).origin !== server.url.origin) throw new Error("Test only permits the loopback receiver");
				return fetch(input, { ...init, redirect: "error" });
			}),
		);
		using _noBrowser = spyOn(open, "openPath").mockImplementation(() => {});
		try {
			cfgShareServerUrl.override(session.settings, server.url.origin);
			cfgShareStore.override(session.settings, "blob");
			if (redaction === "disabled") cfgShareRedactSecrets.override(session.settings, false);
			session.sessionManager.appendMessage({ role: "user", timestamp: 1, content: `${publicText}: ${fakeToken}` });

			let receipt: string;
			if (entry === "terminal") {
				await mode.init({ suppressWelcomeIntro: true });
				void mode.getUserInput();
				await term.settle();
				term.type("/share");
				term.press("enter");
				await term.waitFor(rows => rows.some(row => /Share URL:|Failed to share session:/i.test(row)));
				receipt = term.text();
			} else {
				const output: string[] = [];
				await executeAcpBuiltinSlashCommand("/share", {
					session,
					sessionManager: session.sessionManager,
					settings: session.settings,
					cwd: session.sessionManager.getCwd(),
					output: text => {
						output.push(text);
					},
					refreshCommands: () => {},
					reloadPlugins: restart => session.reloadSources(restart),
				});
				receipt = output.join("\n");
			}

			const link = receipt.match(/Share URL:\s*(\S+)/i)?.[1];
			expect(link?.split("#")[0], receipt).toBe(`${server.url.origin}/${shareId}`);
			expect(uploads).toHaveLength(1);
			const snapshot = await openSharedSnapshot(new URL(link!), uploads[0]!);
			expect(snapshot).toContain(publicText);
			if (redaction === "disabled") {
				expect(snapshot).toContain(fakeToken);
				expect(receipt).toMatch(disabledWarning);
			} else {
				expect(snapshot).not.toContain(fakeToken);
				expect(receipt).not.toMatch(disabledWarning);
			}
			expect(receipt).not.toMatch(/trimmed to fit/i);
		} finally {
			server.stop(true);
		}
	});
});
