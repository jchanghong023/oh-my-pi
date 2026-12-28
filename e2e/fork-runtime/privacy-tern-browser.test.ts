import * as path from "node:path";
import { test, type Context } from "../helpers/suite";
import { chatReply, model, onlyFixtureMcp, privacyFixture } from "./privacy-fixture";

export default [
	test(
		"PI 在本例独立 Tern 网页读取文字、点击并输入，回环站点收到实际提交",
		async (t: Context) => {
			const tern = Bun.which("tern", { PATH: t.env.PATH });
			if (!tern) t.block("缺少本机 Tern CLI，不会借用现有 Tern 窗格或改用其他浏览器");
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
			const socket =
				process.platform === "win32"
					? `\\\\.\\pipe\\omp-privacy-tern-real-${crypto.randomUUID()}`
					: path.join(t.dir, "privacy-real-tern.sock");
			const control = path.join(t.dir, "privacy-tern-control.sock");
			const ternEnv = {
				TERN_DAEMON_SOCKET: socket,
				TERN_CONFIG_DIR: path.join(t.dir, "tern-config"),
				STENCIL_LOG_DIR: path.join(t.dir, "tern-logs"),
				TERN_AUTH_URL: site.url.origin,
				TERN_BUILD_URL: site.url.origin,
				HTTP_PROXY: site.url.origin,
				HTTPS_PROXY: site.url.origin,
				ALL_PROXY: site.url.origin,
				NO_PROXY: "127.0.0.1,localhost",
			};
			const daemon = Bun.spawn([tern, "daemon", "--socket", socket], {
				cwd: t.cwd,
				env: { ...t.env, ...ternEnv },
				stdin: "ignore",
				stdout: "ignore",
				stderr: "pipe",
				signal: t.signal,
			});
			const daemonOutput = new Response(daemon.stderr).text();
			t.defer(async () => {
				daemon.kill();
				const [code, stderr] = await Promise.all([daemon.exited, daemonOutput]);
				t.capture("本例独立 Tern 守护进程", `${code}: ${stderr}`);
			});
			const window = Bun.spawn([tern, "--control", control, t.cwd], {
				cwd: t.cwd,
				env: { ...t.env, ...ternEnv },
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				signal: t.signal,
			});
			const windowOutput = Promise.all([
				window.exited,
				new Response(window.stdout).text(),
				new Response(window.stderr).text(),
			]);
			t.defer(async () => {
				try {
					const stop = Bun.spawn([tern, "daemon", "stop", "--socket", socket], {
						cwd: t.cwd,
						env: { ...t.env, ...ternEnv },
						stdin: "ignore",
						stdout: "ignore",
						stderr: "pipe",
						timeout: 5_000,
					});
					const [code, stderr] = await Promise.all([stop.exited, new Response(stop.stderr).text()]);
					if (code !== 0) t.capture("独立 Tern 清理", `${code}: ${stderr}`);
				} finally {
					window.kill();
					t.capture("本例独立 Tern 窗口", JSON.stringify(await windowOutput));
				}
			});
			let probe = "";
			try {
				await t.wait(
					async () => {
						const result = await t.run([tern, "ctl", "--control", control, "state"], { env: ternEnv });
						probe = result.stderr || result.stdout;
						return result.code === 0;
					},
					"仅本例 Tern 控制端点就绪",
					8_000,
				);
				await t.wait(
					async () => {
						const result = await t.run([tern, "ls", "--json"], { env: ternEnv });
						probe = result.stderr || result.stdout;
						return result.code === 0;
					},
					"本例独立守护进程窗口可用",
					6_000,
				);
			} catch {
				t.block(`独立 Tern 未就绪：${probe}`);
			}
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
			const launch = path.join(t.dir, "privacy-tern-launch.ts");
			await Bun.write(
				launch,
				`
const { TERN_PANE, TERN_PANE_SOCKET } = process.env;
if (!TERN_PANE || TERN_PANE_SOCKET?.toLowerCase() !== ${JSON.stringify(socket.toLowerCase())}) {
  console.error("Test refuses to start outside its own Tern pane.");
  process.exit(77);
}
const child = Bun.spawn(${JSON.stringify(argv)}, {
  cwd: ${JSON.stringify(t.cwd)}, env: { ...${JSON.stringify({ ...t.env, ...fixture.env({ OMP_OFFLINE: "1", PI_BROWSER_RELAY: "0" }) })}, TERN_PANE, TERN_PANE_SOCKET },
  stdin: "inherit", stdout: "inherit", stderr: "inherit",
});
process.exit(await child.exited);
`,
			);
			const session = "privacy-private-browser";
			const start = await t.run(
				[tern, "new", "session", session, "--cwd", t.cwd, "--keep-open", "--", process.execPath, launch],
				{ env: ternEnv },
			);
			t.equal(start.code, 0);
			const finished = await t.run([tern, "wait", `${session}/@focused`, "--until", "exit", "--timeout", "14"], {
				env: ternEnv,
			});
			const capture = await t.run([tern, "capture", `${session}/@focused`, "--scrollback"], { env: ternEnv });
			if (finished.code === 77) t.block("Tern 没有分配本例守护进程的独立窗格，未启动 OMP");
			t.check(finished.code === 0 && capture.code === 0, "独立窗格中的真实 OMP 正常退出", { finished, capture });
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
