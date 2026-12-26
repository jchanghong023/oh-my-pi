import { afterEach, expect, test, vi } from "bun:test";
import type { Message } from "@oh-my-pi/pi-ai";
import { REQUEST_BODY_LIMIT } from "@oh-my-pi/pi-ai/utils/request-budget";
import * as catalog from "../src/config/free-candidates";
import { JCH_FREE_MODEL } from "../src/config/jch-free";
import { compressMessages } from "../src/session/compress-role";
import { SessionManager } from "../src/session/session-manager";
import { testModel, useRegistryFixture } from "./helpers/t-model-3";
import { openMockSession, quietWorkerSettings } from "./helpers/Ucodingagen10";

const fixture = useRegistryFixture("compress-role-");
afterEach(() => vi.restoreAllMocks());

function reply(content: string): Response {
	const chunks = [
		{ choices: [{ index: 0, delta: { role: "assistant", content } }] },
		{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
	];
	return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", {
		headers: { "content-type": "text/event-stream" },
	});
}

test.each([403, 413])(
	"jch/free delegates a large HTTP %i once and keeps the recovered context for the next turn",
	async status => {
		const { auth, dir } = fixture;
		const requests: string[] = [];
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch(request) {
				const body = await request.text();
				requests.push(body);
				if (requests.length === 1) return new Response(null, { status });
				return reply(requests.length === 2 ? "The audit recorded build 275." : "OK");
			},
		});
		try {
			auth.keys.setRuntime("opencode-go", "test-key");
			const free = testModel({ provider: "opencode-go", id: "free-test", baseUrl: `${server.url.origin}/v1` });
			vi.spyOn(catalog, "getLocalFreeCandidates").mockResolvedValue([free]);
			vi.spyOn(catalog, "getFreeCandidates").mockResolvedValue({
				models: [free],
				refreshed: true,
				discoveryFailed: false,
			});
			const settings = quietWorkerSettings({ modelRoles: { compress: "jch/free" } });
			settings.maxContext = 30_000;
			const session = await openMockSession(dir, auth, {
				model: JCH_FREE_MODEL,
				settings,
				sessionManager: SessionManager.inMemory(dir.path()),
				systemPrompt: ["Main session only"],
			});
			try {
				const padding = status === 403 ? 46_000 : 15_000;
				const log = `${"A".repeat(padding)} build 275 ${"B".repeat(padding)}`;
				await session.prompt(`Check this log: ${log}`);
				await session.prompt("Which build?");
				expect(requests).toHaveLength(4);
				expect(requests[0]).toContain(log);
				expect(requests[1]).toContain(log);
				expect(requests[1]).not.toContain("Main session only");
				for (const body of requests.slice(2)) {
					expect(body).toContain("The audit recorded build 275.");
					expect(body).not.toContain(log);
				}
				expect(requests[3]).toContain("Which build?");
				expect(session.getLastAssistantText()).toBe("OK");
				expect(JSON.stringify(session.messages)).toContain(log);
			} finally {
				await session.dispose();
			}
		} finally {
			await server.stop(true);
		}
	},
);

test("the explicit free compressor fits escaped history on the wire without losing late evidence", async () => {
	const { auth, dir } = fixture;
	const sent: { body: string; authorization: string | null }[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(request) {
			const body = await request.text();
			sent.push({ body, authorization: request.headers.get("authorization") });
			return reply(body.includes("ABC-12") ? "Invoice 459; code ABC-12." : "Invoice 459.");
		},
	});
	try {
		auth.keys.setRuntime("opencode-go", "compress-test-key");
		const free = testModel({ provider: "opencode-go", id: "free-test", baseUrl: `${server.url.origin}/v1` });
		vi.spyOn(catalog, "getLocalFreeCandidates").mockResolvedValue([free]);
		vi.spyOn(catalog, "getFreeCandidates").mockResolvedValue({
			models: [free],
			refreshed: true,
			discoveryFailed: false,
		});
		const settings = quietWorkerSettings();
		settings.maxContext = 16_000;
		const session = await openMockSession(dir, auth, {
			model: JCH_FREE_MODEL,
			settings,
			sessionManager: SessionManager.inMemory(dir.path()),
			systemPrompt: ["Main session only"],
		});
		try {
			const messages: Message[] = [
				{ role: "user", content: `Remember invoice 459. ${"a".repeat(55_000)}`, timestamp: 1 },
				{
					role: "toolResult",
					toolName: "read",
					toolCallId: "call-1",
					isError: false,
					content: [{ type: "text", text: `${'"'.repeat(16_000)}\nExact code ABC-12.` }],
					timestamp: 2,
				},
			];
			expect(await compressMessages(session, messages)).toBeUndefined();
			expect(sent).toEqual([]);
			session.settings.overrideModelRoles({ compress: "jch/free" });
			const cancelled = new Error("Cancel compression");
			await expect(compressMessages(session, messages, AbortSignal.abort(cancelled))).rejects.toBe(cancelled);
			expect(await compressMessages(session, messages)).toBe("Invoice 459; code ABC-12.");
			expect(sent).toHaveLength(2);
			for (const { body, authorization } of sent) {
				expect(Buffer.byteLength(body)).toBeLessThanOrEqual(REQUEST_BODY_LIMIT);
				expect(authorization).toBe("Bearer compress-test-key");
				expect(body).not.toContain("Main session only");
				expect(JSON.parse(body).tools).toBeUndefined();
			}
			expect(sent[0]?.body).toContain("Remember invoice 459.");
			expect(sent[1]?.body).toContain("prior summary");
			expect(sent[1]?.body).toContain("tool result read (call-1)");
			expect(sent[1]?.body).toContain("Exact code ABC-12.");
			expect(session.sessionManager.getEntries().filter(entry => entry.type === "model_usage")).toMatchObject([
				{ role: "compress", provider: "opencode-go", purpose: "compaction:compress" },
				{ role: "compress", provider: "opencode-go", purpose: "compaction:compress" },
			]);
		} finally {
			await session.dispose();
		}
	} finally {
		await server.stop(true);
	}
});
