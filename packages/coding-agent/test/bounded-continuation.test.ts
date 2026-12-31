import { expect, test, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	captureFetch,
	codexResponseEvents,
	createCodexTestToken,
	createCompletedCodexSse,
	createSseTestModel,
	sseResponse,
	toSse,
} from "../../ai/test/helpers/tai5";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

test("bounded Codex carries a cut-off answer's continuation across fast handoff for exactly one request", async () => {
	const model = createSseTestModel("https://continuation.invalid/v1");
	const question = "List the probe results and identify the failed port.";
	// The reply alone crosses 10% of 98k tokens, well below the upload limit even without compression.
	const partial = `Probe results:${" ok".repeat(15_500)}\nThe failed port was`;
	const progress = "Probe 8123 failed; the list was delivered up to 'The failed port was'.";
	const remainder = "8123.";
	const followUp = "Which probe needs a rerun?";
	const resume = /continue from the last visible words/i;
	const gateway = captureFetch(({ body }, index) => {
		if (index === 0) {
			const events = codexResponseEvents({
				text: partial,
				response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
			});
			events.at(-1)!.type = "response.incomplete";
			return sseResponse(toSse(events));
		}
		if (index === 1) return sseResponse(createCompletedCodexSse(`## Goal\n${progress}`));
		if (index === 2) {
			const input = JSON.stringify(body.input);
			const continued = input.includes(progress) && resume.test(input);
			return sseResponse(createCompletedCodexSse(continued ? remainder : "Restarted."));
		}
		return sseResponse(createCompletedCodexSse("Rerun probe 8123."));
	});
	const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch((input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			return url.startsWith(model.baseUrl) ? gateway(input, init) : new Response(null, { status: 404 });
		}),
	);
	try {
		await using kit = new LeanSessionKit("pi-bounded-continuation-");
		kit.authStorage.keys.setRuntime(model.provider, createCodexTestToken());
		const settings = Settings.isolated({
			"advisor.enabled": false,
			"compaction.enabled": false,
			"compaction.thresholdPercent": 10,
			"providers.openaiWebsockets": "off",
			"todo.enabled": false,
		});
		settings.maxContext = 98_000;
		const session = await kit.start({
			model,
			settings,
			bindProcessState: false,
			cacheWarming: "off",
			enableIrc: false,
			toolNames: [],
			customSystemPrompt: "Report probe results.",
		});
		await session.prompt(question);
		await session.waitForIdle();

		expect(gateway.requests).toHaveLength(3);
		const inputs = gateway.requests.map(request => JSON.stringify(request.body.input));
		expect(inputs[0]).toContain(question);
		expect(inputs[1]).toContain("The failed port was");
		expect(inputs[1]).not.toMatch(resume);
		expect(inputs[2]).not.toContain(" ok".repeat(100));
		const resumed = gateway.requests[2]!.body.input as { role?: string; content?: unknown }[];
		const handoff = resumed.findIndex(item => JSON.stringify(item).includes(progress));
		const instructions = resumed.filter(item => resume.test(JSON.stringify(item)));
		expect(handoff).toBeGreaterThanOrEqual(0);
		expect(instructions).toHaveLength(1);
		expect(instructions[0]?.role).toBe("developer");
		expect(resumed.indexOf(instructions[0]!)).toBeGreaterThan(handoff);
		expect(session.getLastAssistantMessage()?.content).toContainEqual(expect.objectContaining({ text: remainder }));
		expect(JSON.stringify(session.messages)).not.toMatch(resume);

		await session.prompt(followUp);
		await session.waitForIdle();
		expect(gateway.requests).toHaveLength(4);
		const next = JSON.stringify(gateway.requests[3]!.body.input);
		expect(next).not.toMatch(resume);
		expect(next).not.toContain(" ok".repeat(100));
		expect(next.match(/Probe 8123 failed|8123\.|Which probe needs a rerun\?/g)).toEqual([
			"Probe 8123 failed",
			remainder,
			followUp,
		]);
		const entries = session.sessionManager.getEntries();
		expect(entries.filter(entry => entry.type === "compaction")).toHaveLength(1);
		expect(JSON.stringify(entries)).not.toMatch(resume);
		const transcript = entries.flatMap(entry => {
			if (entry.type !== "message") return [];
			const message = entry.message;
			if (message.role !== "user" && message.role !== "assistant") return [];
			return typeof message.content === "string"
				? [message.content]
				: message.content.flatMap(part => (part.type === "text" ? [part.text] : []));
		});
		expect(transcript).toEqual([question, partial, remainder, followUp, "Rerun probe 8123."]);
	} finally {
		fetchSpy.mockRestore();
	}
});
