import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { resolveGatewayApiKey } from "@oh-my-pi/pi-ai/auth-gateway/dispatch";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { type ModelKind, modelKind } from "@oh-my-pi/pi-catalog/types";
import { selectorCandidates, stdioModelResolver } from "@oh-my-pi/pi-coding-agent/cli/auth-gateway-stdio";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TempDir } from "@oh-my-pi/pi-utils";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");

const fast = getBundledModel("google", "gemini-3.5-flash")!;
const mini = getBundledModel("openai", "gpt-4o-mini")!;
const vertex = getBundledModel("google-vertex", "gemini-3.5-flash")!;
const models = [fast, mini, vertex];
const registry = { getAll: () => models, getAvailable: () => models };
const key = (model: typeof fast) => `${model.provider}/${model.id}`;

describe("auth-gateway stdio model selectors", () => {
	function candidates(selector: string, config: Parameters<typeof Settings.isolated>[0] = {}, primary?: typeof fast) {
		const settings = Settings.isolated(config);
		if (primary) settings.setModelRole("smol", key(primary));
		return selectorCandidates(selector, settings, registry);
	}

	const inherited = { default: [key(vertex)] };
	const roleChain = { smol: [key(vertex), key(fast)] };

	it("uses the first resolvable selector, with role defaults only supplying the primary", () => {
		expect(candidates("@commit")).toEqual([]);
		expect(candidates("@smol")).toEqual([fast]);
		expect(candidates("@smol", {}, vertex)).toEqual([vertex]);
		expect(candidates("@commit,@smol", { "retry.fallbackChains": roleChain }, fast)).toEqual([fast, vertex]);
		expect(candidates("@smol", { "retry.fallbackChains": roleChain })).toEqual([fast, vertex]);
	});

	it("inherits default chains only when the role has no explicit chain", () => {
		expect(candidates("@smol", { "retry.fallbackChains": inherited })).toEqual([fast, vertex]);
		expect(candidates("@smol", { "retry.fallbackChains": { ...inherited, smol: [] } })).toEqual([fast]);
		expect(candidates("@smol", { "retry.modelFallback": false, "retry.fallbackChains": inherited })).toEqual([fast]);
	});

	it("prefers a model-keyed chain to the role chain for configured or default primaries", () => {
		const config = { "retry.fallbackChains": { smol: [key(mini)], [key(fast)]: [key(vertex)] } };
		expect(candidates("@smol", config, fast)).toEqual([fast, vertex]);
		expect(candidates("@smol", config)).toEqual([fast, vertex]);
	});

	it("expands role fallbacks transitively without retrying models in a cycle", () => {
		expect(
			candidates("@smol", {
				"retry.fallbackChains": {
					smol: [key(vertex)],
					[key(vertex)]: [key(mini), key(fast)],
					[key(mini)]: [key(vertex)],
				},
			}),
		).toEqual([fast, vertex, mini]);
	});

	it("follows a concrete model's own chain and stops at the first resolvable entry", () => {
		expect(candidates(key(fast))).toEqual([fast]);
		expect(
			candidates(`${key(mini)},${key(fast)}`, { "retry.fallbackChains": { [key(mini)]: [key(vertex)] } }),
		).toEqual([mini, vertex]);
	});

	describe("on a judge route", () => {
		const jev = getBundledModel("typesafe", "jev-1.14.0")!;
		const catalog = [...models, jev];
		const byKind = (kind: ModelKind | "all" = "chat") =>
			kind === "all" ? catalog : catalog.filter(model => modelKind(model) === kind);
		const kinded = { getAll: byKind, getAvailable: byKind };

		it("resolves a judge model id and the judge role to the judge runner", () => {
			const settings = Settings.isolated({});
			expect(selectorCandidates(key(jev), settings, kinded, "judge")).toEqual([jev]);
			expect(selectorCandidates("@judge", settings, kinded, "judge")).toEqual([jev]);
		});

		it("keeps judge models out of chat routes", () => {
			expect(selectorCandidates(key(jev), Settings.isolated({}), kinded)).toEqual([]);
		});
	});
});

describe("auth-gateway stdio model resolver", () => {
	// A video job id is stateless: a fresh process must poll it without having submitted it.
	it("resolves an unrouted id only to the available video model it names", () => {
		const video = getBundledModel("openrouter", "alibaba/wan-2.6")!;
		const catalog = [fast, video];
		const resolve = stdioModelResolver(new Map(), {
			getAvailable: (kind: ModelKind | "all" = "chat") => catalog.filter(model => modelKind(model) === kind),
		});
		expect(resolve(key(video))).toBe(video);
		expect(resolve(key(fast))).toBeUndefined();
	});
});

it("resolves a saved CodeAgent employee ID only for the original bundled endpoint", async () => {
	const storage = await AuthStorage.create(":memory:");
	try {
		const employeeId = "123456";
		await storage.credentials.set("codeagent", { type: "api_key", key: employeeId, source: "login" });
		const model = getBundledModel("codeagent", "deepseek-v4.1-flash-1017")!;
		const signal = new AbortController().signal;
		expect(await resolveGatewayApiKey({ storage }, model, "session", signal, "test")).toMatchObject({
			apiKey: employeeId,
		});
		expect(
			await resolveGatewayApiKey(
				{ storage },
				{ ...model, baseUrl: "https://example.invalid" },
				"session",
				signal,
				"test",
			),
		).toMatchObject({ status: 401 });
	} finally {
		storage.close();
	}
});

it("stdio calls an explicitly selected company model with the Claude credential in offline mode", async () => {
	using home = TempDir.createSync("omp-gw-stdio-company-");
	const token = "test-company-token";
	const model = "Deepseek-v4.1-Flash";
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const body = (await req.json()) as { model?: string };
			if (
				new URL(req.url).pathname !== "/v1/chat/completions" ||
				req.headers.get("authorization") !== `Bearer ${token}` ||
				body.model !== model
			) {
				return new Response("Unexpected upstream request", { status: 403 });
			}
			const chunk = {
				id: "company-test",
				object: "chat.completion.chunk",
				created: 0,
				model,
				choices: [{ index: 0, delta: { content: "company reply" }, finish_reason: "stop" }],
			};
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
				headers: { "Content-Type": "text/event-stream" },
			});
		},
	});
	try {
		await Bun.write(
			home.join("settings.json"),
			JSON.stringify({ env: { ANTHROPIC_BASE_URL: server.url.origin, ANTHROPIC_AUTH_TOKEN: token } }),
		);
		const request = Bun.file(home.join("request.jsonl"));
		await Bun.write(
			request,
			`${JSON.stringify({
				id: 1,
				path: "/v1/chat/completions",
				body: { model: `company/${model}`, messages: [{ role: "user", content: "hello" }] },
			})}\n`,
		);
		const proc = Bun.spawn([process.execPath, cliEntry, "auth-gateway", "stdio"], {
			cwd: home.path(),
			env: {
				...process.env,
				HOME: home.path(),
				USERPROFILE: home.path(),
				CLAUDE_CONFIG_DIR: home.path(),
				OMP_CONFIG_ROOT: home.join("omp"),
				OMP_OFFLINE: "1",
				OMP_PROFILE: undefined,
				PI_PROFILE: undefined,
				PI_CODING_AGENT_DIR: undefined,
				OMP_AUTH_BROKER_URL: undefined,
				PI_CONFIG_FILES: undefined,
			},
			stdin: request,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exit] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect(exit, stderr).toBe(0);
		expect(
			stdout
				.trim()
				.split("\n")
				.map(line => JSON.parse(line)),
		).toContainEqual(
			expect.objectContaining({
				id: 1,
				status: 200,
				body: expect.objectContaining({
					choices: [expect.objectContaining({ message: expect.objectContaining({ content: "company reply" }) })],
				}),
			}),
		);
	} finally {
		server.stop(true);
	}
}, 15_000);

describe.skipIf(process.platform === "win32")("auth-gateway stdio process", () => {
	// Responses used to be cut off at 128 KiB when stdin ended before the reader caught up.
	it("delivers a response larger than the pipe buffer whole after its input ends", async () => {
		using agentDir = TempDir.createSync("omp-gw-stdio-");
		const id = "x".repeat(300_000);
		const requestPath = agentDir.join("request.jsonl");
		await Bun.write(requestPath, `${JSON.stringify({ id, path: "/v1/unknown" })}\n`);
		// `sleep` keeps the reply unread until the gateway has had time to quit; nothing it emits marks that.
		const script = `"${process.execPath}" "${cliEntry}" auth-gateway stdio < "${requestPath}" | (sleep 3; cat)`;
		const proc = Bun.spawn(["bash", "-c", script], {
			cwd: agentDir.path(),
			env: { ...process.env, PI_CODING_AGENT_DIR: agentDir.path() },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
		});
		const output = await new Response(proc.stdout).text();
		expect(await proc.exited).toBe(0);
		const lines = output.trim().split("\n");
		expect(JSON.parse(lines.at(-1)!).id).toBe(id);
	}, 30_000);
});
