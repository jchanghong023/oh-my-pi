import { afterEach, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadMnemopiConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { loadMnemopi, loadMnemopiCore } from "@oh-my-pi/pi-coding-agent/mnemopi/module";
import { MnemopiSessionState, setMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { MemoryRecallTool } from "@oh-my-pi/pi-coding-agent/tools/memory-recall";
import { MemoryRetainTool } from "@oh-my-pi/pi-coding-agent/tools/memory-retain";
import { TempDir } from "@oh-my-pi/pi-utils";

// Mnemopi is lazy-loaded at runtime; preload it for synchronous state construction.
await Promise.all([loadMnemopi(), loadMnemopiCore()]);

const SESSION_ID = "recall-features-session";
const states: MnemopiSessionState[] = [];
const dirs: TempDir[] = [];

function startSession(overrides: Record<string, unknown>): { state: MnemopiSessionState; tools: ToolSession } {
	const dir = TempDir.createSync("mnemopi-recall-features-");
	dirs.push(dir);
	const settings = Settings.isolated({
		"memory.backend": "mnemopi",
		"mnemopi.scoping": "global",
		"mnemopi.dbPath": dir.join("mnemopi.db"),
		"mnemopi.noEmbeddings": true,
		"mnemopi.llmMode": "none",
		...overrides,
	});
	const state = new MnemopiSessionState({
		sessionId: SESSION_ID,
		config: loadMnemopiConfig(settings, dir.path()),
		session: {
			sessionId: SESSION_ID,
			settings,
			modelRegistry: {
				getApiKeyForProvider: async () => undefined,
				resolver: () => async () => undefined,
			} as never,
			sessionManager: { getEntries: () => [], getCwd: () => dir.path() } as never,
			emitNotice: () => {},
			getHindsightSessionState: () => undefined,
			subscribe: () => () => {},
		} as never,
	});
	setMnemopiSessionState(state.session as never, state);
	states.push(state);
	const tools = {
		cwd: dir.path(),
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionId: () => SESSION_ID,
		getSessionSpawns: () => null,
		getHindsightSessionState: () => undefined,
		getMnemopiSessionState: () => state,
	} as unknown as ToolSession;
	return { state, tools };
}

async function retain(tools: ToolSession, ...contents: string[]): Promise<void> {
	await MemoryRetainTool.createIf(tools)!.execute("retain", { items: contents.map(content => ({ content })) });
}

async function recallText(tools: ToolSession, query: string): Promise<string> {
	const [block] = (await MemoryRecallTool.createIf(tools)!.execute("recall", { query })).content;
	if (block?.type !== "text") throw new Error("memory recall returned no text block");
	return block.text;
}

afterEach(async () => {
	for (const state of states.splice(0)) await state.dispose();
	for (const dir of dirs.splice(0)) await dir.remove();
});

it.each([false, true])("follows graph-linked memories only with polyphonic recall (%s)", async polyphonicRecall => {
	const { tools } = startSession({ "mnemopi.polyphonicRecall": polyphonicRecall, "mnemopi.proactiveLinking": true });
	const owner = "Alice owns the durable launch checklist";
	const linked = "The durable launch checklist lives in the Notion workspace";
	await retain(tools, owner, linked);
	const text = await recallText(tools, "Alice");
	expect(text).toContain(owner);
	if (polyphonicRecall) expect(text).toContain(linked);
	else expect(text).not.toContain("Notion workspace");
});

it.each([false, true])("only enhanced scoped recall reuses results for similar queries (%s)", async enhancedRecall => {
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const { input } = (await request.json()) as { input: string[] };
			return Response.json({
				data: input.map(text => ({ embedding: text.includes("release handbook") ? [1, 0.1, 0] : [1, 0, 0] })),
			});
		},
	});
	const { state, tools } = startSession({
		"mnemopi.enhancedRecall": enhancedRecall,
		"mnemopi.noEmbeddings": false,
		"mnemopi.embeddingModel": "openai/text-embedding-3-small",
		"mnemopi.embeddingApiUrl": server.url.href,
		"mnemopi.embeddingApiKey": "test-key",
	});
	await retain(tools, "The deploy runbook and release handbook live in the ops wiki");
	await state.memory.flushExtractions();
	// A cache hit replays the original result; a fresh ranking reads the bumped recall count.
	const [first] = await state.recallResultsScoped("deploy runbook");
	const [second] = await state.recallResultsScoped("release handbook");
	expect([first?.recall_count, second?.recall_count]).toEqual(enhancedRecall ? [0, 0] : [0, 1]);
});
