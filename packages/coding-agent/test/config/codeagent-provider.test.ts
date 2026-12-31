import { Database } from "bun:sqlite";
import { expect, mock, test } from "bun:test";
import { AuthStorage, Effort, type Context, type FetchImpl, streamSimple } from "@oh-my-pi/pi-ai";
import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { isCompanyOffline, TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";

const PROVIDER = "codeagent";
const MODEL_ID = "deepseek-v4.1-flash-1017";
const ACCOUNT = "OMP_TEST_CODEAGENT_EMPLOYEE_ID";

test("CodeAgent saves a trimmed employee ID without calling the service", async () => {
	using dir = TempDir.createSync("codeagent-login-");
	const auth = await AuthStorage.create(":memory:");
	try {
		const registry = new ModelRegistry(auth, dir.join("models.yml"), { settings: Settings.isolated() });
		const providers = new Set([PROVIDER]);
		expect(registry.getAvailableForProviders(providers)).toEqual([]);
		expect(registry.find("codeagent-local", MODEL_ID)).toBeUndefined();
		const fetch = mock(async () => {
			throw new Error("Login must not make a network request");
		});
		const login = (answer: string) =>
			auth.oauth.login(PROVIDER, { onAuth: () => {}, onPrompt: async () => answer, fetch });

		const previous = Bun.env[ACCOUNT];
		Bun.env[ACCOUNT] = "value-that-is-not-the-employee-id";
		try {
			await login(`  ${ACCOUNT}  `);
			await expect(login("   ")).rejects.toThrow();
			expect(fetch).not.toHaveBeenCalled();
			const available = registry.getAvailableForProviders(providers);
			expect(available.map(model => model.id)).toEqual([MODEL_ID]);
			expect(await registry.getApiKey(available[0])).toBe(ACCOUNT);
		} finally {
			if (previous === undefined) delete Bun.env[ACCOUNT];
			else Bun.env[ACCOUNT] = previous;
		}
		expect(await registry.getApiKeyForProvider(PROVIDER)).toBeUndefined();
	} finally {
		auth.close();
	}
});

test("CodeAgent scopes the saved employee ID to the gateway, not the model ID", async () => {
	using dir = TempDir.createSync("codeagent-request-scope-");
	const auth = await AuthStorage.create(":memory:");
	try {
		const bundled = getBundledModel(PROVIDER, MODEL_ID);
		const config = {
			baseUrl: "https://not-the-company-gateway.invalid/v1",
			api: bundled.api,
			auth: "oauth",
			models: [{ id: "custom", baseUrl: `${bundled.baseUrl}/` }],
		};
		const file = dir.join("models.yml");
		const save = (provider: typeof config & { apiKey?: string }) =>
			Bun.write(file, JSON.stringify({ providers: { [PROVIDER]: provider } }));
		await save(config);
		await auth.oauth.login(PROVIDER, { onAuth: () => {}, onPrompt: async () => ACCOUNT });
		const registry = new ModelRegistry(auth, file, { settings: Settings.isolated() });
		const overridden = registry.find(PROVIDER, MODEL_ID);
		const custom = registry.find(PROVIDER, "custom");
		if (!overridden || !custom) throw new Error("Expected both CodeAgent model rows");
		expect(overridden.baseUrl).toBe(config.baseUrl);
		expect(registry.getAvailableForProviders(new Set([PROVIDER]))).toEqual([custom]);
		expect(registry.hasConfiguredAuth(overridden)).toBe(false);
		expect(registry.hasConfiguredAuth(custom)).toBe(true);
		expect(await registry.getApiKey(overridden)).toBeUndefined();
		expect(await registry.getApiKey(custom)).toBe(ACCOUNT);
		expect(await auth.keys.peek(PROVIDER, { baseUrl: `${bundled.baseUrl}/` })).toBe(ACCOUNT);
		expect(await auth.keys.peek(PROVIDER, { baseUrl: `${bundled.baseUrl}/other` })).toBeUndefined();
		expect(await auth.keys.peek(PROVIDER)).toBeUndefined();
		expect(await registry.getApiKeyForProvider(PROVIDER)).toBeUndefined();
		expect(await registry.resolver(overridden)({ lastChance: false, error: undefined })).toBeUndefined();

		await save({ ...config, apiKey: "separate-gateway-key" });
		await registry.refresh("offline", { refreshCommandCredentials: true });
		expect(
			registry
				.getAvailableForProviders(new Set([PROVIDER]))
				.map(model => model.id)
				.sort(),
		).toEqual(["custom", MODEL_ID]);
		expect(await registry.getApiKey(overridden)).toBe("separate-gateway-key");
	} finally {
		auth.close();
	}
});

test("CodeAgent refresh replaces IDs without importing gateway capabilities or following another endpoint", async () => {
	using dir = TempDir.createSync("codeagent-refresh-");
	const auth = await AuthStorage.create(":memory:");
	try {
		const file = dir.join("models.yml");
		const template = getBundledModel(PROVIDER, MODEL_ID);
		const requests: string[] = [];
		let ids = [MODEL_ID, "fixture-new"];
		const registry = new ModelRegistry(auth, file, {
			settings: Settings.isolated(),
			cacheDbPath: dir.join("models.db"),
			fetch: async (input, init) => {
				requests.push(String(input));
				expect(init).toMatchObject({ redirect: "error", proxy: false });
				expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${ACCOUNT}`);
				return Response.json({ data: ids.map(id => ({ id, name: "ignored", reasoning: false, max_tokens: 1 })) });
			},
		});
		await registry.refreshProvider(PROVIDER, "online");
		expect(requests).toEqual([]);
		await auth.credentials.set(PROVIDER, { type: "api_key", key: ACCOUNT, source: "login" });
		await registry.refreshProvider(PROVIDER, "online");
		if (isCompanyOffline()) {
			expect(requests).toEqual([]);
			return;
		}
		const providers = new Set([PROVIDER]);
		expect(
			registry
				.getAvailableForProviders(providers)
				.map(model => model.id)
				.sort(),
		).toEqual([MODEL_ID, "fixture-new"]);
		const discovered = registry.find(PROVIDER, "fixture-new")!;
		expect(discovered).toMatchObject({
			name: "fixture-new",
			api: template.api,
			baseUrl: template.baseUrl,
			reasoning: template.reasoning,
			thinking: template.thinking,
			supportsTools: template.supportsTools,
			input: template.input,
			contextWindow: template.contextWindow,
			maxTokens: template.maxTokens,
		});
		expect(await registry.getApiKey(discovered)).toBe(ACCOUNT);
		ids = ["replacement"];
		await registry.refreshProvider(PROVIDER, "online");
		expect(registry.getAvailableForProviders(providers).map(model => model.id)).toEqual(["replacement"]);
		await Bun.write(file, JSON.stringify({ providers: { codeagent: { baseUrl: "https://other.invalid/v1" } } }));
		await registry.refreshProvider(PROVIDER, "online");
		expect(requests).toEqual([`${template.baseUrl}/models`, `${template.baseUrl}/models`]);
		const other = new ModelRegistry(auth, file, {
			settings: Settings.isolated(),
			cacheDbPath: dir.join("models.db"),
		});
		expect(other.find(PROVIDER, MODEL_ID)?.baseUrl).toBe("https://other.invalid/v1");
		expect(other.find(PROVIDER, "replacement")).toBeUndefined();
	} finally {
		auth.close();
	}
});

test("CodeAgent keeps expired and empty rosters across a failed refresh and restart", async () => {
	using dir = TempDir.createSync("codeagent-cache-");
	const auth = await AuthStorage.create(":memory:");
	try {
		await auth.credentials.set(PROVIDER, { type: "api_key", key: ACCOUNT, source: "login" });
		const cacheDbPath = dir.join("models.db");
		let ids: string[] | undefined;
		const open = () =>
			new ModelRegistry(auth, dir.join("models.yml"), {
				settings: Settings.isolated(),
				cacheDbPath,
				fetch: async () =>
					ids ? Response.json({ data: ids.map(id => ({ id })) }) : new Response(null, { status: 503 }),
			});
		const available = (registry: ModelRegistry) =>
			registry.getAvailableForProviders(new Set([PROVIDER])).map(model => model.id);
		const first = open();
		await first.refreshProvider(PROVIDER, "online");
		expect(available(first)).toEqual([MODEL_ID]);
		if (isCompanyOffline()) return;
		for (const roster of [["replacement"], []]) {
			ids = roster;
			const synced = open();
			await synced.refreshProvider(PROVIDER, "online");
			expect(available(synced)).toEqual(roster);
			expect(available(open())).toEqual(roster);
			{
				using db = new Database(cacheDbPath);
				db.run("UPDATE model_cache SET updated_at = 1 WHERE provider_id = ?", [PROVIDER]);
			}
			ids = undefined;
			const restarted = open();
			expect(available(restarted)).toEqual(roster);
			await restarted.refreshProvider(PROVIDER, "online");
			expect(available(restarted)).toEqual(roster);
			expect(available(open())).toEqual(roster);
		}
	} finally {
		auth.close();
	}
});

test("configured CodeAgent discovery sends the employee ID only to the company gateway", async () => {
	using dir = TempDir.createSync("codeagent-discovery-");
	const auth = await AuthStorage.create(":memory:");
	try {
		await auth.credentials.set(PROVIDER, { type: "api_key", key: ACCOUNT, source: "login" });
		const baseUrl = getBundledModel(PROVIDER, MODEL_ID).baseUrl;
		const file = dir.join("models.yml");
		const requests: [string, string | null][] = [];
		for (const url of ["https://other.invalid/v1", `${baseUrl}/other`, `${baseUrl}/`]) {
			const codeagent = {
				baseUrl: url,
				api: "openai-completions",
				auth: "oauth",
				discovery: { type: "openai-models-list" },
			};
			await Bun.write(file, JSON.stringify({ providers: { codeagent } }));
			const registry = new ModelRegistry(auth, file, {
				settings: Settings.isolated(),
				fetch: async (input, init) => {
					requests.push([String(input), new Headers(init?.headers).get("authorization")]);
					expect(init).toMatchObject({ redirect: "error", proxy: false });
					return Response.json({ data: [{ id: "extra" }] });
				},
			});
			await registry.refreshProvider(PROVIDER, "online");
		}
		expect(requests).toEqual(isCompanyOffline() ? [] : [[`${baseUrl}/models`, `Bearer ${ACCOUNT}`]]);
	} finally {
		auth.close();
	}
});

test("CodeAgent refuses egress to another origin even with a previously wrapped fetch", async () => {
	const model = getBundledModel(PROVIDER, MODEL_ID);
	const fetch = mock(async () => new Response());
	const reused = transportFetch({ ...model, provider: "custom" }, fetch);
	const direct = transportFetch({ ...model, id: "custom", baseUrl: `${model.baseUrl}/` }, reused);
	await expect(direct("https://not-the-company-gateway.invalid/v1/chat/completions")).rejects.toThrow(
		/must stay on the configured origin/,
	);
	expect(fetch).not.toHaveBeenCalled();
});

test("CodeAgent uses standard Bearer and Chat Completions fields, including thinking and tool history", async () => {
	const model = getBundledModel(PROVIDER, MODEL_ID);
	const context: Context = {
		systemPrompt: ["Read the file."],
		messages: [
			{ role: "user", content: "Read the instructions", timestamp: 0 },
			{
				role: "assistant",
				provider: PROVIDER,
				api: "openai-completions",
				model: MODEL_ID,
				content: [
					{ type: "thinking", thinking: "Read the project instructions first." },
					{ type: "toolCall", id: "call_1", name: "read_file", arguments: { path: "README.md" } },
				],
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 1,
			},
			{
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "read_file",
				content: [{ type: "text", text: "File contents" }],
				isError: false,
				timestamp: 2,
			},
		],
	};
	const requests: Record<string, unknown>[] = [];
	const fetch: FetchImpl = async (input, init) => {
		expect(String(input)).toBe("http://10.242.201.214:8317/v1/chat/completions");
		const headers = new Headers(init?.headers);
		expect(init).toMatchObject({ redirect: "error", proxy: false });
		expect(headers.get("authorization")).toBe(`Bearer ${ACCOUNT}`);
		expect(headers.has("x-auth-token")).toBe(false);
		requests.push(JSON.parse(String(init?.body)));
		return new Response(
			[
				'data: {"choices":[{"index":0,"delta":{"reasoning_content":"Checked","content":"Done"},"finish_reason":null}]}',
				'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
				'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":3,"total_tokens":13}}',
				"data: [DONE]\n",
			].join("\n\n"),
			{ headers: { "content-type": "text/event-stream" } },
		);
	};

	for (const reasoning of [Effort.Low, Effort.High, Effort.Max, undefined]) {
		const result = await streamSimple(model, context, {
			apiKey: ACCOUNT,
			fetch,
			reasoning,
			disableReasoning: reasoning === undefined,
			minP: 0.2,
			stopSequences: ["stop"],
		}).result();
		expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "Done" }));
		expect(result.content).toContainEqual(expect.objectContaining({ type: "thinking", thinking: "Checked" }));
		expect(result.usage.totalTokens).toBe(13);
	}
	const [low, high, max, off] = requests;
	expect([low?.reasoning_effort, high?.reasoning_effort, max?.reasoning_effort]).toEqual(["low", "high", "max"]);
	expect(off).toMatchObject({ thinking: { type: "disabled" } });
	expect(off).not.toHaveProperty("reasoning_effort");
	expect(high).toMatchObject({
		model: MODEL_ID,
		max_tokens: 49152,
		stream_options: { include_usage: true },
		messages: [
			{ role: "system" },
			{ role: "user" },
			{
				role: "assistant",
				reasoning_content: "Read the project instructions first.",
				tool_calls: [{ id: "call_1" }],
			},
			{ role: "tool", tool_call_id: "call_1" },
		],
	});
	for (const forbidden of ["tool_stream", "store", "min_p", "stop", "prompt_cache_key", "max_completion_tokens"]) {
		expect(high).not.toHaveProperty(forbidden);
	}
});
