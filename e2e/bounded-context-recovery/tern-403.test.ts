import { sse, toolEvents } from "../../packages/ai/test/fixtures/openai-responses-server";
import { type Context, test } from "../helpers/suite";
import { launchTern } from "../helpers/tern";
import { answer, configure, provider, startup } from "./fixture";

export default [
	test(
		"隔离 Tern 窗格实际打开返回 403 的网站，模型不进入错误重试",
		async (t: Context) => {
			let visits = 0;
			const site = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch(request) {
					if (new URL(request.url).pathname !== "/restricted") return new Response(null, { status: 404 });
					visits++;
					return new Response("<html><body>ONLY-FIXTURE-TERN-HTTP-403</body></html>", {
						status: 403,
						headers: {
							"content-type": "text/html",
							"content-security-policy": "default-src 'none'",
						},
					});
				},
			});
			t.defer(() => {
				site.stop(true);
			});
			let toolResponse = "";
			const url = `${site.url.origin}/restricted`;
			const remote = provider(t, {
				http(request, index) {
					if (index === 1) {
						const args = JSON.stringify({
							language: "js",
							code: `const tab = await browser.open({ name: 'isolated-403', app: 'tern', url: ${JSON.stringify(url)} });\ntry { print(await tab.evaluate(() => document.body.innerText)); } finally { await tab.close(); }`,
						});
						return sse(toolEvents("eval", args, "resp_tern", "call_tern"));
					}
					const input = request.body.input as { type?: string; call_id?: string; output?: unknown }[];
					toolResponse =
						JSON.stringify(
							input.find(item => item.type === "function_call_output" && item.call_id === "call_tern")?.output,
						) ?? "";
					return answer(
						toolResponse?.includes("ONLY-FIXTURE-TERN-HTTP-403") ? "TERN-403-HANDLED" : "TERN-403-NOT-OBSERVED",
						index,
					);
				},
			});
			await configure(t, remote.url);
			const argv = t.cliArgs([
				...startup,
				"--mode",
				"json",
				"--print",
				"--no-session",
				"--no-extensions",
				"--tools",
				"eval",
				"--max-context",
				"30k",
				"Open only the loopback fixture site in this test Tern pane and report the result.",
			]);
			const tern = await launchTern(t, { proxy: site.url.origin, session: "bounded-tern-403", argv });
			const captured = await tern.finish();
			t.check(
				captured.stdout.includes("TERN-403-HANDLED") && !captured.stdout.includes('"type":"auto_retry_start"'),
				"403 页面证据送回本轮，未启动模型重试",
				{ toolResponse, capture: captured.stderr },
			);
			t.check(visits > 0, "本例真实回环服务器收到 Tern 页面导航并返回 403", visits);
			t.equal(remote.requests.length, 2);
		},
		{ timeoutMs: 40_000 },
	),
];
