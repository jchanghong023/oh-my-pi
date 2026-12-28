import * as path from "node:path";
import type { Context } from "../helpers/suite";

/** Start a separate, loopback-only Chromium process; never attach to a user session. */
export async function isolatedChromium(t: Context, denyProxy: string): Promise<string> {
	if (process.platform !== "win32") t.block("独立浏览器夹具仅配置 Windows 启动路径。");
	const roots = [t.env.ProgramFiles, t.env["ProgramFiles(x86)"]].filter((value): value is string => !!value);
	const executables = roots.flatMap(root => [
		path.join(root, "Google", "Chrome", "Application", "chrome.exe"),
		path.join(root, "Chromium", "Application", "chrome.exe"),
		path.join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
	]);
	let exe: string | undefined;
	for (const candidate of executables) {
		if (await Bun.file(candidate).exists()) {
			exe = candidate;
			break;
		}
	}
	if (!exe) t.block("未找到系统安装的 Chromium 浏览器；禁止下载或附着到真实用户会话。");
	const profile = path.join(t.dir, "network-browser-profile");
	const stderr = Bun.file(path.join(t.dir, "network-browser-stderr"));
	const browser = Bun.spawn(
		[
			exe,
			"--headless=new",
			`--user-data-dir=${profile}`,
			"--remote-debugging-port=0",
			"--remote-debugging-address=127.0.0.1",
			`--proxy-server=${denyProxy}`,
			"--proxy-bypass-list=127.0.0.1",
			"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
			"--disable-quic",
			"--disable-background-networking",
			"--disable-component-update",
			"--disable-sync",
			"--disable-default-apps",
			"--disable-features=DnsOverHttps,MediaRouter,OptimizationHints",
			"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
			"--no-first-run",
			"--no-default-browser-check",
			"about:blank",
		],
		{ cwd: t.cwd, env: t.env, stdin: "ignore", stdout: "ignore", stderr, signal: t.signal },
	);
	t.defer(async () => {
		if (browser.exitCode === null && browser.signalCode === null) {
			const terminate = Bun.spawn(
				[path.join(t.env.SystemRoot!, "System32", "taskkill.exe"), "/f", "/t", "/pid", String(browser.pid)],
				{ env: t.env, stdout: "ignore", stderr: "ignore", timeout: 3_000 },
			);
			if ((await terminate.exited) !== 0 && browser.exitCode === null && browser.signalCode === null) browser.kill();
		}
		await browser.exited;
	});
	const endpoint = Bun.file(path.join(profile, "DevToolsActivePort"));
	await t.wait(
		async () => (await endpoint.exists()) || browser.exitCode !== null || browser.signalCode !== null,
		"独立浏览器公布本地调试端口或明确退出",
		8_000,
	);
	if (!(await endpoint.exists())) t.block(`独立浏览器无法启动：${(await stderr.text()).slice(-600)}`);
	const port = Number((await endpoint.text()).split(/\r?\n/, 1)[0]);
	t.check(Number.isInteger(port) && port > 0 && port < 65536, "独立 Chromium 返回有效的本地调试端口", port);
	return `http://127.0.0.1:${port}`;
}
