import { test, type Context } from "../helpers/suite";
import { launchTern } from "../helpers/tern";
import { chatReply, model, onlyFixtureMcp, privacyFixture } from "./privacy-fixture";

export default [
	test(
		"PI 在本例独立 Tern 网页读取文字、点击并输入，回环站点收到实际提交",
		async (t: Context) => {
			let visited = 0;
			const submitted: unknown[] = [];
			const heading = "Independent privacy test form";
			const value = "Only synthetic input";
			const site = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(request) {
					const url = new URL(request.url);
					if (url.pathname === "/commit" && request.method === "POST") {
						submitted.push(await request.json());
						return new Response("SAVED-IN-LOCAL-FIXTURE");
					}
					if (url.pathname !== "/form" || request.method !== "GET") return new Response(null, { status: 404 });
					visited++;
					return new Response(
						`<!doctype html><meta charset="utf-8"><h1>${heading}</h1>
<button id="edit">Edit</button><input id="field" disabled><button id="send">Send</button><output id="result"></output>
<script>
  document.getElementById('edit').onclick = () => { document.getElementById('field').disabled = false; };
  document.getElementById('send').onclick = async () => {
    const field = document.getElementById('field');
    if (field.disabled) return;
    document.getElementById('result').textContent = await (await fetch('/commit', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: field.value })
    })).text();
  };
</script>`,
						{ headers: { "content-type": "text/html; charset=utf-8" } },
					);
				},
			});
			t.defer(() => site.stop(true));
			const url = new URL("/form", site.url).href;
			const fixture = await privacyFixture(t, {
				settings: { browser: { enabled: true, relay: false } },
				respond(chat, count) {
					if (count > 1) {
						const output = JSON.stringify(chat.messages.filter(message => message.role === "tool"));
						return chatReply(
							output.includes(heading) && output.includes("SAVED-IN-LOCAL-FIXTURE")
								? "PRIVACY-TERN-PAGE-INTERACTION-COMPLETE"
								: "PRIVACY-TERN-PAGE-EVIDENCE-MISSING",
						);
					}
					return chatReply("", {
						name: "eval",
						args: {
							language: "js",
							code: `const page = await browser.open({ app: "tern", url: ${JSON.stringify(url)}, name: "privacy-page", allowed_domains: ["127.0.0.1"] });
try {
  const result = await page.run(async ({ tab }) => {
    const heading = await tab.evaluate(() => document.querySelector("h1").textContent);
    await tab.click("#edit");
    await tab.type("#field", ${JSON.stringify(value)});
    await tab.click("#send");
    const receipt = await tab.evaluate(() => new Promise(resolve => {
      const output = document.querySelector("#result");
      if (output.textContent) return resolve(output.textContent);
      new MutationObserver((_entries, observer) => { if (output.textContent) { observer.disconnect(); resolve(output.textContent); } })
        .observe(output, { childList: true, characterData: true, subtree: true });
    }));
    return { heading, receipt };
  });
  print(result);
} finally { await page.close(); }`,
						},
					});
				},
			});
			const { overlay } = await fixture.config();
			const argv = fixture.guardedContext.cliArgs([
				"--model",
				model,
				"--config",
				overlay,
				...onlyFixtureMcp,
				"--pi",
				"--approval-mode",
				"yolo",
				"--mode",
				"json",
				"-p",
				"--no-session",
				"Operate only the loopback fixture form in this isolated Tern pane.",
			]);
			const tern = await launchTern(t, {
				proxy: site.url.origin,
				session: "privacy-private-browser",
				argv,
				env: fixture.env({ OMP_OFFLINE: "1", PI_BROWSER_RELAY: "0" }),
			});
			const capture = await tern.finish();
			t.check(
				capture.stdout.includes("PRIVACY-TERN-PAGE-INTERACTION-COMPLETE"),
				"真实模型请求含实际读取和提交回执",
				fixture.chats,
			);
			t.check(visited > 0, "真实独立 Tern 访问本例回环表单", visited);
			t.equal(submitted, [{ text: value }]);
		},
		{ timeoutMs: 40_000 },
	),
];
