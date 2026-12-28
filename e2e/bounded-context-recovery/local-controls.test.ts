import { sse, textEvents, toolEvents } from "../../packages/ai/test/fixtures/openai-responses-server";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { answer, command, configure, lean, prompt, provider, refusal, replies, result, startup } from "./fixture";

export default [
	test("最小请求仍被拒绝时，保持可取消的间隔重试而不继续丢弃用户目标", async (t: Context) => {
		const sent: number[] = [];
		const remote = provider(t, {
			http() {
				sent.push(performance.now());
				return refusal(403, "Permission denied by model provider");
			},
		});
		await configure(t, remote.url, {
			retry: { enabled: true, maxRetries: 1, baseDelayMs: 30, modelFallback: false },
		});
		const client = await rpc(t, [...startup, ...lean, "--max-context", "30k", "--no-session"]);
		await prompt(t, client, "minimal", "KEEP-MINIMAL-USER-GOAL");
		await t.wait(
			() => client.events.filter(event => event.type === "auto_retry_start").length >= 6,
			"最小请求被多次拒绝后仍显示可取消等待",
		);
		await command(t, client, { type: "abort" });
		await result(t, client, "minimal", ["aborted", "error"]);
		const steady = remote.requests.slice(-3);
		t.equal(steady.length, 3);
		const bodies = steady.map(frame => frame.body.input);
		t.check(
			bodies.every(body => JSON.stringify(body).includes("KEEP-MINIMAL-USER-GOAL")),
			"每个最小请求仍保留目标",
			bodies,
		);
		t.equal(bodies.slice(1), [bodies[0], bodies[0]]);
		t.check(
			sent.slice(1).every((at, index) => at - sent[index]! >= 20),
			"服务端未收到无间隔重试",
			sent,
		);
		t.equal(await replies(t, client), []);
	}),
	test("真实记账超过显式费用上限时，后续任务不请求模型或进入持续恢复", async (t: Context) => {
		const remote = provider(t, {
			http(_request, index) {
				const events = textEvents("BILLABLE-RESULT", `resp_${index}`);
				Object.assign(events.at(-1)!.response as object, { usage: { input_tokens: 2_000, output_tokens: 4 } });
				return sse(events);
			},
		});
		await configure(t, remote.url);
		const client = await rpc(t, [
			"--model",
			"openai/e2e-cost",
			...startup.slice(2),
			...lean,
			"--max-context",
			"30k",
			"--max-cost",
			"1",
			"--no-session",
		]);
		await prompt(t, client, "billable", "Complete this one billable task.");
		await result(t, client, "billable");
		await prompt(t, client, "over-cost", "OVER-COST-MUST-NOT-REPLAY");
		await result(t, client, "over-cost", "error");
		const settled = client.events.find(event => event.type === "prompt_result" && event.id === "over-cost");
		t.equal((settled?.error as { code?: string } | undefined)?.code, "cost_cap");
		t.check(JSON.stringify(settled?.error).includes("$20.00"), "报告模拟供应商用量形成的实际费用", settled);
		t.equal(remote.requests.length, 1);
		t.equal(
			client.events.filter(event => event.type === "auto_retry_start"),
			[],
		);
		t.equal(await replies(t, client), ["BILLABLE-RESULT"]);
	}),
	test("真实网站返回 403 时由抓取工具处理，不触发模型的持续重试", async (t: Context) => {
		const hits: string[] = [];
		const site = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				hits.push(new URL(request.url).pathname);
				return new Response("Fixture site refuses this page", { status: 403 });
			},
		});
		t.defer(() => {
			site.stop(true);
		});
		const remote = provider(t, {
			http(request, index) {
				if (index === 1)
					return sse(
						toolEvents(
							"read",
							JSON.stringify({ path: `${site.url.origin}/restricted` }),
							"resp_site",
							"call_site",
						),
					);
				const input = request.body.input as { type?: string; call_id?: string; output?: string }[];
				const tool = input.find(item => item.type === "function_call_output" && item.call_id === "call_site");
				return String(tool?.output).includes("403")
					? answer("WEBSITE-403-HANDLED", index)
					: refusal(400, "Missing tool 403");
			},
		});
		await configure(t, remote.url, { fetch: { enabled: true } });
		const client = await rpc(t, [
			...startup,
			"--no-extensions",
			"--tools",
			"read",
			"--max-context",
			"30k",
			"--no-session",
		]);
		await prompt(t, client, "website", "Fetch the isolated page and report its access restriction.");
		await result(t, client, "website");
		t.check(hits.includes("/restricted"), "实际网站收到模型工具触发的抓取", hits);
		t.equal(remote.requests.length, 2);
		t.equal(
			client.events.filter(event => event.type === "auto_retry_start"),
			[],
		);
		t.equal(await replies(t, client), ["WEBSITE-403-HANDLED"]);
	}),
];
