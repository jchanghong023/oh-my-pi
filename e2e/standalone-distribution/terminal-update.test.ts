import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { digest, guardedContext, holdImage, installation, intranetUrl, metadataUrl, mockRelease } from "./fixture";

function pausedDownload(t: Context, bytes: Uint8Array<ArrayBuffer>) {
	const fixture = mockRelease(t, bytes);
	const rest = Promise.withResolvers<void>();
	t.defer(rest.resolve);
	const firstChunk = 137;
	fixture.respondWith(
		() =>
			new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(bytes.subarray(0, firstChunk));
					},
					async pull(controller) {
						await rest.promise;
						controller.enqueue(bytes.subarray(firstChunk));
						controller.close();
					},
				}),
			),
	);
	return { fixture, releaseRest: rest.resolve, progress: `${firstChunk}B / ${(bytes.length / 1024).toFixed(1)}KB` };
}

export default [
	test(
		"终端实时显示已接收和总字节，明确同意后只结束安装目录内的旧映像",
		async (t: Context) => {
			const install = await installation(t);
			const { fixture: mock, releaseRest, progress } = pausedDownload(t, install.candidate);
			const otherDir = path.join(t.dir, "other-install");
			await fs.mkdir(otherDir);
			const otherImage = path.join(otherDir, "omp.exe");
			await fs.copyFile(install.installed, otherImage);
			const old = await holdImage(t, install.installed);
			const outside = await holdImage(t, otherImage);
			const guarded = guardedContext(t, {
				...mock.env,
				...install.env,
				OMP_E2E_ALLOWED_STOP_PID: String(old.pid),
				OMP_E2E_ALLOWED_STOP_IMAGE: install.installed,
			});
			const ui = await terminal(guarded, ["update"], { cols: 180 });
			t.step("剩余下载未提供时先观测实际进度");
			const downloading = await ui.wait(progress);
			t.check(downloading.includes(progress), "真实终端在传输中显示已接收字节和总量", downloading);
			releaseRest();

			t.step("确认前保留程序；同意后只结束已经列出的隔离旧映像");
			const confirmation = await ui.wait("[y/n]");
			t.check(
				confirmation.includes("Force close omp processes") &&
					confirmation.includes(`Running omp process ${old.pid}:`),
				"列出旧映像并询问是否关闭",
				confirmation,
			);
			t.check(
				!confirmation.includes(`Running omp process ${outside.pid}:`),
				"不询问其他安装目录的进程",
				confirmation,
			);
			t.equal(old.exitCode, null);
			await install.assertOriginal();
			await ui.type("y");
			await ui.keys("enter");

			await t.wait(
				async () => (await Bun.file(install.relayCall).exists()) && old.exitCode !== null,
				"旧映像退出并完成替换后的 Relay 同步触发",
			);
			t.equal(outside.exitCode, null);
			await ui.wait("Restart omp");
			t.equal(mock.urls(), [metadataUrl, intranetUrl]);
			t.equal(digest(new Uint8Array(await Bun.file(install.installed).arrayBuffer())), digest(install.candidate));
			t.equal(await Bun.file(install.relayCall).text(), "candidate");
			await install.assertNoSwapResidue();
		},
		{ timeoutMs: 45_000 },
	),
];
