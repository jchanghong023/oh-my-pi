import { describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	captureFetch,
	createCodexTestToken,
	createCompletedCodexSse,
	createSseTestModel,
	installCodexTestHooks,
	sseResponse,
} from "../../ai/test/helpers/tai5";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const model = createSseTestModel("https://attachment-chat.invalid/v1");
const compressor = createSseTestModel("https://attachment-summary.invalid/v1");
const digest = "Inspection: the outage began at 13:57.";
const instruction = "Compare the reports and explain the outage.";
const mandatory = '<file path="policy.md">Do not edit the reports.</file>';

function report(bytes: number) {
	const data = new Uint8Array(bytes);
	let seed = bytes;
	for (let i = 0; i < bytes; i++) {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		data[i] = seed >>> 24;
	}
	return data.toBase64();
}

async function start(kit: LeanSessionKit, maxContext: number, summary = digest) {
	const key = createCodexTestToken();
	kit.authStorage.keys.setRuntime(model.provider, key);
	kit.authStorage.keys.setRuntime("attachment-summary", key);
	kit.modelRegistry.registerProvider("attachment-summary", {
		api: compressor.api,
		apiKey: key,
		baseUrl: compressor.baseUrl,
		models: [
			{
				id: "digest",
				name: "Attachment digest",
				input: ["text"],
				reasoning: true,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 128_000,
				preferWebsockets: false,
			},
		],
	});
	const settings = Settings.isolated({
		modelRoles: { compress: "attachment-summary/digest" },
		"advisor.enabled": false,
		"providers.openaiWebsockets": "off",
	});
	settings.maxContext = maxContext;
	const sent: string[] = [];
	const summaries: string[] = [];
	const fetch = captureFetch(({ url, body }) => {
		const input = JSON.stringify(body.input);
		if (url.startsWith(compressor.baseUrl)) {
			summaries.push(input);
			return sseResponse(createCompletedCodexSse(summary));
		}
		sent.push(input);
		return sseResponse(createCompletedCodexSse("## Goal\nContinue investigating the outage."));
	});
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch((input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			return url.startsWith(model.baseUrl) || url.startsWith(compressor.baseUrl)
				? fetch(input, init)
				: new Response(null, { status: 404 });
		}),
	);
	const session = await kit.start({
		settings,
		model,
		bindProcessState: false,
		cacheWarming: "off",
		enableIrc: false,
		toolNames: [],
		customSystemPrompt: "Inspect incident reports.",
	});
	const submit = async (contents: string[]) => {
		const paths = contents.map((_, i) => `report-${i}.txt`);
		await Promise.all(contents.map((content, i) => fs.writeFile(kit.dir.join(paths[i]!), content)));
		await session.sendCustomMessage(
			{ customType: "report-policy", content: mandatory, attribution: "user", display: false },
			{ deliverAs: "nextTurn" },
		);
		await session.prompt(`${instruction} ${paths.map(path => `@${path}`).join(" ")}`);
		await session.waitForIdle();
		const mention = session.messages.find(message => message.role === "fileMention");
		expect(mention?.files.map(file => file.path)).toEqual(paths);
		expect(mention?.files.map(file => file.content)).toEqual(contents);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toContain(instruction);
		expect(sent[0]).toContain("Do not edit the reports.");
		for (const path of paths) expect(sent[0]).toContain(`<file path=\\"${path}\\">`);
	};
	return { session, sent, summaries, submit };
}

describe("bounded Codex text attachments", () => {
	installCodexTestHooks();

	test("fits only the necessary file before a token-limited request and reuses it in a real handoff", async () => {
		await using kit = new LeanSessionKit();
		const { session, sent, summaries, submit } = await start(kit, 12_000);
		const big = report(38_000);
		const small = "The gateway restarted at 14:20.";
		await submit([big, small]);
		expect(summaries).toHaveLength(1);
		expect(summaries[0]).toContain(big);
		expect(summaries[0]).not.toContain(small);
		expect(summaries[0]).not.toContain(instruction);
		await session.prompt("Which report was earlier?");
		await session.waitForIdle();
		await session.compact(undefined, { mode: "handoff", fastHandoff: {} });
		expect(sent).toHaveLength(3);
		expect(summaries).toHaveLength(1);
		for (const input of sent) {
			expect(input).toContain(digest);
			expect(input).toContain(small);
			expect(input).not.toContain(big);
		}
	});

	test("remeasures a byte-limited upload between files and drops the digest after a rewrite", async () => {
		await using kit = new LeanSessionKit();
		const { session, sent, summaries, submit } = await start(kit, 128_000);
		const big = report(37_000);
		const other = report(34_000);
		const third = report(32_000);
		await submit([big, other, third]);
		expect(summaries).toHaveLength(1);
		expect(summaries[0]).toContain(big);
		expect(sent[0]).toContain(digest);
		expect(sent[0]).toContain(other);
		expect(sent[0]).toContain(third);
		session.replaceMessagesFromSessionContext(
			session.messages.map(message =>
				message.role === "fileMention"
					? { ...message, files: [{ path: "report-0.txt", content: "Correction: no outage occurred." }] }
					: message,
			),
		);
		await session.prompt("Check the correction.");
		await session.waitForIdle();
		expect(sent.at(-1)).toContain("Correction: no outage occurred.");
		expect(sent.at(-1)).not.toContain(digest);
	});

	test("locally clips unusable digests without discarding a developer rule or changing the transcript", async () => {
		await using kit = new LeanSessionKit();
		const { sent, summaries, submit } = await start(kit, 12_000, " ");
		const big = report(38_000);
		await submit([big, "Unrelated small report."]);
		expect(summaries).toHaveLength(1);
		expect(sent[0]).toContain("[... omitted ...]");
		expect(sent[0]).toContain("Unrelated small report.");
		expect(sent[0]).not.toContain(big);
	});

	test("leaves complete attachments alone when both budgets fit", async () => {
		await using kit = new LeanSessionKit();
		const { sent, summaries, submit } = await start(kit, 98_000);
		const contents = [report(8000), report(6000)];
		await submit(contents);
		expect(summaries).toHaveLength(0);
		for (const content of contents) expect(sent[0]).toContain(content);
	});
});
