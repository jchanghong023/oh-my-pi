import * as fs from "node:fs/promises";
import * as path from "node:path";
import { rpc } from "../helpers/rpc";
import { test, type Context } from "../helpers/suite";
import { terminal } from "../helpers/terminal";

const go = "opencode-go";
const stencil = "stencil";
const workModel = "deepseek-v4-pro";
const homeModel = "omen-alpha";
const oauthModel = "deepseek/deepseek-v4.1-flash";
const bootstrap = "e2e-bootstrap/local-login";
const reply = "隔离模型已完成";
const usagePercent = 17;
const loopback = "127.0.0.1";
type Profile = "default" | "work" | "home";
type Frame = Record<string, unknown>;
type Rpc = {
	readonly events: Frame[];
	send(frame: Frame): Promise<Frame>;
	notify(frame: Frame): Promise<void>;
	close(): Promise<void>;
};
type Account = { label: string; credentialId: number };
type Credential =
	| { type: "api_key"; key: string }
	| { type: "oauth"; access: string; refresh: string; expires: number };
type Entry = { provider: string; credential: Credential };

function apiKey(provider: string, key: string): Entry {
	return { provider, credential: { type: "api_key", key } };
}

async function fixture(t: Context) {
	const root = t.env.OMP_CONFIG_ROOT;
	const rootInCase = root && path.relative(t.dir, root);
	t.check(
		rootInCase && !path.isAbsolute(rootInCase) && rootInCase !== ".." && !rootInCase.startsWith(`..${path.sep}`),
		"认证配置根位于本例临时目录内",
		root,
	);
	const a = `sk-e2e-a-${crypto.randomUUID()}`;
	const b = `sk-e2e-b-${crypto.randomUUID()}`;
	const oauthTokens = [1, 2].map(() => ({
		access: `e2e-access-${crypto.randomUUID()}`,
		refresh: `e2e-refresh-${crypto.randomUUID()}`,
	}));
	for (const value of [a, b, ...oauthTokens.flatMap(({ access, refresh }) => [access, refresh])]) t.secret(value);
	const accountOf = (authorization: string | null) => {
		if (authorization === `Bearer ${a}`) return "A";
		if (authorization === `Bearer ${b}`) return "B";
		const index = oauthTokens.findIndex(({ access }) => authorization === `Bearer ${access}`);
		return index < 0 ? "unknown" : `OAuth ${index + 1}`;
	};
	let exhausted = false;
	let usageOnline = true;
	let oauthVersion = 0;
	const exchanges: number[] = [];
	const userinfo: string[] = [];
	const attempts: { model: string; account: string; status: number }[] = [];
	const grants = new Map<string, { redirect: string; challenge: string; version: number }>();
	const server = Bun.serve({
		hostname: loopback,
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			const account = accountOf(req.headers.get("authorization"));
			if (req.method === "GET" && url.pathname === "/oauth/authorize") {
				const redirect = URL.parse(url.searchParams.get("redirect_uri") ?? "");
				const state = url.searchParams.get("state");
				const challenge = url.searchParams.get("code_challenge");
				if (
					!redirect ||
					redirect.protocol !== "http:" ||
					redirect.hostname !== loopback ||
					redirect.pathname !== "/callback" ||
					!state ||
					!challenge ||
					url.searchParams.get("code_challenge_method") !== "S256" ||
					url.searchParams.get("response_type") !== "code" ||
					url.searchParams.get("client_id") !== "omp"
				) {
					return new Response("invalid authorization request", { status: 400 });
				}
				const code = crypto.randomUUID();
				grants.set(code, { redirect: redirect.href, challenge, version: oauthVersion });
				redirect.searchParams.set("code", code);
				redirect.searchParams.set("state", state);
				return Response.redirect(redirect.href, 302);
			}
			if (req.method === "POST" && url.pathname === "/oauth/token") {
				const form = new URLSearchParams(await req.text());
				const code = form.get("code") ?? "";
				const grant = grants.get(code);
				const verifier = form.get("code_verifier");
				if (
					!grant ||
					!verifier ||
					form.get("grant_type") !== "authorization_code" ||
					form.get("redirect_uri") !== grant.redirect ||
					form.get("client_id") !== "omp" ||
					Buffer.from(new Bun.CryptoHasher("sha256").update(verifier).digest()).toString("base64url") !==
						grant.challenge
				) {
					return Response.json({ error: "invalid_grant" }, { status: 400 });
				}
				grants.delete(code);
				exchanges.push(grant.version + 1);
				const tokens = oauthTokens[grant.version]!;
				return Response.json({ access_token: tokens.access, refresh_token: tokens.refresh, expires_in: 3600 });
			}
			if (req.method === "GET" && url.pathname === "/oauth/userinfo") {
				userinfo.push(account);
				if (account !== `OAuth ${oauthVersion + 1}`) return new Response(null, { status: 401 });
				return Response.json({ sub: "e2e-same-account", email: "profile-test@example.invalid" });
			}
			if (req.method === "GET" && url.pathname === "/go/v1/usage") {
				if (account !== "A" && account !== "B") return new Response(null, { status: 401 });
				if (!usageOnline) return new Response(null, { status: 503 });
				const window = {
					status: "ok",
					percent: usagePercent,
					resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
				};
				return Response.json({ usage: { rolling: window, weekly: window, monthly: window } });
			}
			if (req.method === "GET" && url.pathname === "/go/v1/models") {
				if (account !== "A" && account !== "B") return new Response(null, { status: 401 });
				return Response.json({ object: "list", data: [workModel, homeModel].map(id => ({ id, object: "model" })) });
			}
			if (req.method === "GET" && url.pathname === "/v1/models") {
				if (account !== `OAuth ${oauthVersion + 1}`) return new Response(null, { status: 401 });
				return Response.json({
					object: "list",
					data: [
						{
							id: oauthModel,
							object: "model",
							poolTier: "free",
							contextWindow: 65536,
							capabilities: ["streaming"],
						},
					],
				});
			}
			if (
				req.method === "POST" &&
				(url.pathname === "/go/v1/chat/completions" || url.pathname === "/v1/chat/completions")
			) {
				const { model } = (await req.json()) as { model: string };
				const accepted = url.pathname.startsWith("/go/")
					? account === "A" || account === "B"
					: account === `OAuth ${oauthVersion + 1}`;
				const status = !accepted ? 401 : account === "A" && exhausted ? 429 : 200;
				attempts.push({ model, account, status });
				if (status === 401)
					return Response.json({ error: { message: "test credential not accepted" } }, { status });
				if (status === 429) {
					return Response.json(
						{
							error: {
								type: "rate_limit_error",
								code: "rate_limit_exceeded",
								message: "Account rate limit exceeded",
							},
						},
						{ status, headers: { "Retry-After": "120" } },
					);
				}
				const base = { id: "mock-chat", object: "chat.completion.chunk", created: 0, model };
				return new Response(
					[
						`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }] })}\n\n`,
						`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
						"data: [DONE]\n\n",
					].join(""),
					{ headers: { "content-type": "text/event-stream" } },
				);
			}
			return new Response(null, { status: 404 });
		},
	});
	t.defer(() => server.stop(true));
	// This proxy has no forwarding or CONNECT support: unrelated automatic discovery must not reach the Internet.
	const denyProxy = Bun.serve({
		hostname: loopback,
		port: 0,
		fetch: () => new Response("fixture blocks external HTTP", { status: 403 }),
	});
	t.defer(() => denyProxy.stop(true));
	const origin = server.url.origin;
	const proxy = denyProxy.url.origin;
	const env = (profile: Profile) => ({
		OMP_CONFIG_ROOT: root,
		OMP_PROFILE: profile,
		OMP_AUTH_ENCRYPT: "0",
		STENCIL_AUTH_URL: origin,
		STENCIL_BASE_URL: origin,
		STENCIL_CLOUD_URL: origin,
		PI_PROXY: proxy,
		HTTP_PROXY: proxy,
		HTTPS_PROXY: proxy,
		ALL_PROXY: proxy,
		NO_PROXY: loopback,
	});
	const agent = (profile: Profile) =>
		profile === "default" ? path.join(root, "agent") : path.join(root, "profiles", profile, "agent");
	for (const profile of ["default", "work", "home"] as const) {
		const dir = agent(profile);
		const primary = profile === "home" ? homeModel : workModel;
		const fallback = profile === "home" ? workModel : homeModel;
		await fs.mkdir(dir, { recursive: true });
		await Promise.all([
			Bun.write(
				path.join(dir, "config.yml"),
				JSON.stringify({
					auth: { encrypt: false },
					modelRoles: { default: `${go}/${primary}` },
					retry: {
						maxRetries: 2,
						baseDelayMs: 50,
						maxDelayMs: 1000,
						fallbackChains: { default: [`${go}/${fallback}`] },
					},
					usage: { refreshInterval: "off" },
					providers: { deltaTunnel: false },
					startup: { showSplash: false },
				}),
			),
			Bun.write(
				path.join(dir, "models.yml"),
				JSON.stringify({
					providers: {
						[go]: { api: "openai-completions", baseUrl: `${origin}/go/v1` },
						"e2e-bootstrap": {
							api: "openai-completions",
							baseUrl: `${origin}/bootstrap/v1`,
							auth: "none",
							type: "vllm",
							models: [
								{
									id: "local-login",
									name: "Local login bootstrap",
									reasoning: false,
									input: ["text"],
									contextWindow: 8192,
									maxTokens: 256,
								},
							],
						},
					},
				}),
			),
		]);
	}
	return {
		a,
		b,
		env,
		agent,
		origin,
		exchanges,
		userinfo,
		attempts,
		open: (profile: Profile, args: string[] = []) =>
			rpc(t, ["--no-tools", "--thinking", "off", ...args], { env: env(profile) }),
		replaceOAuth: () => {
			oauthVersion = 1;
		},
		exhaustA: () => {
			exhausted = true;
		},
		failUsage: () => {
			usageOnline = false;
		},
	};
}

function success(t: Context, result: Frame) {
	t.check(result.success === true, `RPC ${result.command} 成功`, result);
	return result.data as Frame;
}

async function accounts(t: Context, client: Rpc, provider = go): Promise<Account[]> {
	const data = success(t, await client.send({ type: "get_logout_accounts", providerId: provider }));
	return data.accounts as Account[];
}

async function login(
	t: Context,
	client: Rpc,
	provider: string,
	answer: (event: Frame) => Promise<void>,
	method: string,
) {
	const start = client.events.length;
	const pending = client.send({ type: "login", providerId: provider });
	let result: Frame | undefined;
	let error: unknown;
	const completion = pending.then(
		value => {
			result = value;
		},
		reason => {
			error = reason;
		},
	);
	let request: Frame | undefined;
	await t.wait(() => {
		request = client.events
			.slice(start)
			.find(event => event.type === "extension_ui_request" && event.method === method);
		return request !== undefined || result !== undefined || error !== undefined;
	}, `${provider} 登录向宿主发出 ${method} 请求`);
	t.check(request, `${provider} 登录实际进入 ${method} 步骤`, result ?? String(error));
	await answer(request);
	await completion;
	if (!result) throw error;
	success(t, result);
}

async function loginKey(t: Context, client: Rpc, key: string) {
	// RPC surfaces the provider's browser URL as an event, without launching a real browser.
	await login(
		t,
		client,
		go,
		async request => {
			t.check(typeof request.id === "string", "API Key 输入请求包含可回复 ID", request.id);
			await client.notify({ type: "extension_ui_response", id: request.id, value: key });
		},
		"input",
	);
}

async function loginOAuth(t: Context, origin: string, client: Rpc) {
	await login(
		t,
		client,
		stencil,
		async event => {
			const authorize = typeof event.url === "string" && URL.parse(event.url);
			t.check(
				authorize && authorize.origin === origin && authorize.pathname === "/oauth/authorize",
				"授权页是本例模拟服务",
				authorize && authorize.origin,
			);
			const page = await fetch(authorize, { redirect: "manual", signal: t.signal });
			t.equal(page.status, 302);
			const callback = URL.parse(page.headers.get("location") ?? "");
			const expected = URL.parse(authorize.searchParams.get("redirect_uri") ?? "");
			t.check(
				callback &&
					expected &&
					callback.protocol === "http:" &&
					callback.hostname === loopback &&
					callback.origin === expected.origin &&
					callback.port &&
					callback.pathname === "/callback",
				"授权回调是本次 OMP 登录监听器",
				callback?.origin,
			);
			const completed = await fetch(callback, { redirect: "manual", signal: t.signal });
			t.equal(completed.status, 200);
			await completed.body?.cancel();
		},
		"open_url",
	);
}

async function turn(t: Context, client: Rpc, message: string) {
	const admitted = await client.send({ type: "prompt", message });
	success(t, admitted);
	let outcome: Frame | undefined;
	await t.wait(() => {
		outcome = client.events.find(event => event.type === "prompt_result" && event.id === admitted.id);
		return outcome !== undefined;
	}, `模型请求结束：${message}`);
	t.check(outcome?.status === "completed", "模型请求成功完成", outcome);
	t.equal(success(t, await client.send({ type: "get_last_assistant_text" })).text, reply);
}

async function select(t: Context, client: Rpc, provider: string, modelId: string) {
	success(t, await client.send({ type: "get_available_models" }));
	success(t, await client.send({ type: "set_model", provider, modelId }));
}

async function importAuth(t: Context, env: Record<string, string>, entries: Entry[]) {
	const result = await t.cli(["auth", "import", "-"], {
		env,
		stdin: JSON.stringify({ version: 1, credentials: entries }),
	});
	t.check(result.code === 0, "导入合成测试凭据成功", result.stderr);
}

async function exportAuth(t: Context, env: Record<string, string>): Promise<Entry[]> {
	const result = await t.cli(["auth", "export"], { env });
	t.check(result.code === 0, "导出当前 Profile 可见的测试登录成功", result.stderr);
	const document: { credentials: Entry[] } = JSON.parse(result.stdout);
	return document.credentials;
}

export default [
	test(
		"从 work 首次登录两份模型账号与 OAuth；已打开环境采用更新凭据并共享 home 登出",
		async (t: Context) => {
			const mock = await fixture(t);
			// RPC requires a model at startup. This keyless loopback entry is never prompted.
			const work = await mock.open("work", ["--model", bootstrap]);
			t.step("不启动 default，先从 work 完成两次 API Key 登录");
			t.equal(await accounts(t, work), []);
			await loginKey(t, work, mock.a);
			const [first] = await accounts(t, work);
			t.check(first, "登录 A 后出现可识别的账号", first);
			await loginKey(t, work, mock.b);
			const both = await accounts(t, work);
			t.equal(both.length, 2);
			const second = both.find(account => account.credentialId !== first.credentialId);
			t.check(second, "登录 B 新增另一账号而非覆盖 A", both);
			t.step("work 通过模拟 OAuth 授权取得另一提供商的登录");
			await loginOAuth(t, mock.origin, work);

			t.step("新开的 home、default 看到 work 保存的登录，直接使用 OAuth，无需各自登录");
			const home = await mock.open("home");
			const main = await mock.open("default");
			for (const client of [home, main]) {
				t.equal(
					(await accounts(t, client)).map(x => x.credentialId),
					both.map(x => x.credentialId),
				);
				await select(t, client, stencil, oauthModel);
				const start = mock.attempts.length;
				await turn(t, client, "验证首次共享 OAuth");
				t.equal(mock.attempts.slice(start), [{ model: oauthModel, account: "OAuth 1", status: 200 }]);
			}

			t.step("work 为同一 OAuth 身份重新登录，home 在同一会话中直接使用新令牌");
			const initialOauth = await accounts(t, home, stencil);
			t.equal(
				initialOauth.map(x => x.label),
				["profile-test@example.invalid"],
			);
			mock.replaceOAuth();
			await loginOAuth(t, mock.origin, work);
			const updated = mock.attempts.length;
			await turn(t, home, "验证已运行进程使用更新 OAuth");
			t.equal(mock.attempts.slice(updated), [{ model: oauthModel, account: "OAuth 2", status: 200 }]);
			t.equal(
				(await accounts(t, home, stencil)).map(x => x.label),
				["profile-test@example.invalid"],
			);
			t.equal(mock.exchanges, [1, 2]);
			t.equal(mock.userinfo, ["OAuth 1", "OAuth 2"]);

			t.step("在 home 的真实终端 /logout 选中 A，三个已打开进程下次请求只能使用 B");
			const ui = await terminal(t, ["--no-tools", "--no-session", "--model", `${go}/${workModel}`], {
				env: mock.env("home"),
				cols: 125,
				rows: 35,
			});
			await ui.wait(/deepseek[- ]v4[- ]pro/i);
			await ui.type(`/logout ${go}`);
			await ui.keys("enter");
			await ui.wait(second.label);
			const screen = await ui.wait(first.label);
			t.check(
				screen.indexOf(first.label) < screen.indexOf(second.label),
				"登出选择器中 A 是首项，B 是另一项",
				screen,
			);
			await ui.keys("enter");
			await ui.wait(`Successfully logged out ${first.label} from OpenCode Go`);
			await ui.close();
			for (const client of [work, home, main]) {
				t.equal(
					(await accounts(t, client)).map(x => x.credentialId),
					[second.credentialId],
				);
				await select(t, client, go, workModel);
				const start = mock.attempts.length;
				await turn(t, client, "验证登出后另一账号仍可用");
				t.equal(mock.attempts.slice(start), [{ model: workModel, account: "B", status: 200 }]);
			}
			await Promise.all([work.close(), home.close(), main.close()]);
		},
		{ timeoutMs: 90_000 },
	),

	test(
		"升级不启用旧 work 登录，当前共享账号登出后不回退，重新登录才共享；私人授权不外泄",
		async (t: Context) => {
			const mock = await fixture(t);
			const workEnv = mock.env("work");
			const defaultEnv = mock.env("default");
			// Write the retired on-disk fixture through the public import CLI in standalone mode,
			// with the historical agent directory as its default. It never points outside this case.
			const legacyEnv = { ...defaultEnv, PI_CODING_AGENT_DIR: mock.agent("work") };
			t.step("在升级前 work 的位置准备 A，而共享位置只有 B；私人 web 密钥和 MCP 授权属于 work");
			await importAuth(t, legacyEnv, [apiKey(go, mock.a)]);
			await importAuth(t, defaultEnv, [apiKey(go, mock.b)]);
			const privateKey = `e2e-private-${crypto.randomUUID()}`;
			const mcpAccess = `e2e-mcp-access-${crypto.randomUUID()}`;
			const mcpRefresh = `e2e-mcp-refresh-${crypto.randomUUID()}`;
			for (const value of [privateKey, mcpAccess, mcpRefresh]) t.secret(value);
			const privateEntries: Entry[] = [
				apiKey("exa", privateKey),
				{
					provider: "mcp_oauth_e2e_fixture",
					credential: { type: "oauth", access: mcpAccess, refresh: mcpRefresh, expires: Date.now() + 3_600_000 },
				},
			];
			await importAuth(t, workEnv, privateEntries);
			const visible = await exportAuth(t, workEnv);
			t.equal(visible.map(x => x.provider).sort(), [go, ...privateEntries.map(x => x.provider)].sort());
			for (const env of [defaultEnv, mock.env("home")])
				t.equal(
					(await exportAuth(t, env)).map(x => x.provider),
					[go],
				);

			t.step("work 使用共享 B；登出后下一请求因缺少凭据被拒");
			const client = await mock.open("work");
			const [shared, ...others] = await accounts(t, client);
			t.check(shared && others.length === 0, "work 只列出共享的 B", { shared, others });
			await select(t, client, go, workModel);
			await turn(t, client, "升级后只使用共享 B");
			t.equal(mock.attempts, [{ model: workModel, account: "B", status: 200 }]);
			success(t, await client.send({ type: "logout", providerId: go, credentialId: shared.credentialId }));
			t.equal(await accounts(t, client), []);
			const denied = await t.cli(
				["--no-tools", "--model", `${go}/${workModel}`, "--print", "共享账号删除后不能回退到旧 A"],
				{ env: workEnv },
			);
			const diagnostic = `${denied.stderr}\n${denied.stdout}`;
			t.check(
				denied.code !== 0 && /no (?:API key|(?:default )?model selected|credentials)/i.test(diagnostic),
				"缺少可用认证时明确拒绝请求",
				{ code: denied.code, diagnostic },
			);
			t.equal(mock.attempts.length, 1);
			const legacy = (await exportAuth(t, legacyEnv)).find(x => x.provider === go)?.credential;
			t.equal(legacy?.type === "api_key" && legacy.key === mock.a, true);

			t.step("work 重新登录 A，home 才能直接使用新保存的登录");
			await loginKey(t, client, mock.a);
			const home = await mock.open("home");
			await select(t, home, go, workModel);
			await turn(t, home, "使用 work 重新登录的 A");
			t.equal(mock.attempts.slice(1), [{ model: workModel, account: "A", status: 200 }]);
			await Promise.all([client.close(), home.close()]);
		},
		{ timeoutMs: 75_000 },
	),

	test(
		"work 遇到实际额度限制时独立轮换，home 仍先用自己的 A，模型、备用链及会话不串线",
		async (t: Context) => {
			const mock = await fixture(t);
			await importAuth(t, mock.env("default"), [apiKey(go, mock.a)]);
			const work = await mock.open("work");
			const home = await mock.open("home");
			const state = async (client: Rpc) => success(t, await client.send({ type: "get_state" }));
			success(t, await work.send({ type: "set_session_name", name: "额度测试 work" }));
			success(t, await home.send({ type: "set_session_name", name: "额度测试 home" }));
			const summarize = (value: Frame) => ({
				model: (value.model as Frame | undefined)?.id,
				id: value.sessionId,
				name: value.sessionName,
			});
			t.step("在各自模型、会话下使用唯一可选的 A，随后在第三个进程增加共享 B");
			await turn(t, work, "work 首次选择 A");
			await turn(t, home, "home 首次选择 A");
			const workBefore = summarize(await state(work));
			const homeBefore = summarize(await state(home));
			t.equal(
				[workBefore.model, workBefore.name, homeBefore.model, homeBefore.name],
				[workModel, "额度测试 work", homeModel, "额度测试 home"],
			);
			t.check(workBefore.id && homeBefore.id && workBefore.id !== homeBefore.id, "两个 Profile 各自拥有会话", [
				workBefore,
				homeBefore,
			]);
			t.equal(mock.attempts, [
				{ model: workModel, account: "A", status: 200 },
				{ model: homeModel, account: "A", status: 200 },
			]);
			await importAuth(t, mock.env("default"), [apiKey(go, mock.b)]);
			mock.exhaustA();

			t.step("一次 work 提问中 A 被限额，自动请求 B；一次 home 提问仍须独立经历相同的提供商限制");
			await turn(t, work, "work 遇限额，轮换 B");
			t.equal(mock.attempts.slice(2), [
				{ model: workModel, account: "A", status: 429 },
				{ model: workModel, account: "B", status: 200 },
			]);
			await turn(t, work, "work 后续请求保留可用账号");
			t.equal(mock.attempts.slice(4), [{ model: workModel, account: "B", status: 200 }]);
			await turn(t, home, "home 的 A 也会受到服务端限额");
			t.equal(mock.attempts.slice(5), [
				{ model: homeModel, account: "A", status: 429 },
				{ model: homeModel, account: "B", status: 200 },
			]);
			t.equal(summarize(await state(work)), workBefore);
			t.equal(summarize(await state(home)), homeBefore);
			for (const [profile, fallback] of [
				["work", homeModel],
				["home", workModel],
			] as const) {
				const config = await t.cli(["config", "get", "retry.fallbackChains", "--json"], { env: mock.env(profile) });
				t.check(config.code === 0, `${profile} 可读取备用链`, config.stderr);
				const parsed: { value: { default: string[] } } = JSON.parse(config.stdout);
				t.equal(parsed.value.default, [`${go}/${fallback}`]);
			}
			await Promise.all([work.close(), home.close()]);
		},
		{ timeoutMs: 60_000 },
	),

	test(
		"共享 A 不共享用量缓存：服务出错时只有取到过报告的 work 可查看上次用量",
		async (t: Context) => {
			const mock = await fixture(t);
			await importAuth(t, mock.env("default"), [apiKey(go, mock.a)]);
			const readUsage = async (profile: Profile) => {
				const result = await t.cli(["usage", "--provider", go, "--json"], { env: mock.env(profile) });
				t.check(result.code === 0, `${profile} 的用量命令成功返回`, result.stderr);
				const data = JSON.parse(result.stdout) as {
					reports: { limits: { amount: { used: number } }[] }[];
					accountsWithoutUsage: unknown[];
				};
				return {
					used: data.reports.flatMap(report => report.limits.map(limit => limit.amount.used)),
					unreported: data.accountsWithoutUsage.length,
				};
			};
			t.step("work 从模拟服务拿到三种窗口的用量，随后模拟服务无可用报告");
			t.equal(await readUsage("work"), { used: [usagePercent, usagePercent, usagePercent], unreported: 0 });
			mock.failUsage();
			t.equal(await readUsage("home"), { used: [], unreported: 1 });
			t.equal(await readUsage("work"), { used: [usagePercent, usagePercent, usagePercent], unreported: 0 });
		},
		{ timeoutMs: 45_000 },
	),
];
