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
			const oldImage = path.join(install.installedDir, `.omp.old.${"1".repeat(32)}.exe`);
			const otherDir = path.join(t.dir, "other-install");
			await fs.mkdir(otherDir);
			const otherImage = path.join(otherDir, "omp.exe");
			await fs.copyFile(install.installed, oldImage);
			await fs.copyFile(install.installed, otherImage);
			const old = await holdImage(t, oldImage);
			const outside = await holdImage(t, otherImage);
			const guarded = guardedContext(t, {
				...mock.env,
				...install.env,
				OMP_E2E_ALLOWED_STOP_PID: String(old.pid),
				OMP_E2E_ALLOWED_STOP_IMAGE: oldImage,
				OMP_E2E_FAIL_FIRST_STOP: "1",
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
			const result = await ui.screen();
			t.check(
				result.includes(`Could not close process ${old.pid}`) &&
					result.includes("fixture process termination denied"),
				"先报告该 PID 和模拟访问拒绝，再沿用同一次同意重试",
				result,
			);
			t.equal(mock.urls(), [metadataUrl, intranetUrl]);
			t.equal(digest(new Uint8Array(await Bun.file(install.installed).arrayBuffer())), digest(install.candidate));
			t.equal(await Bun.file(install.relayCall).text(), "candidate");
			await install.assertNoSwapResidue();
		},
		{ timeoutMs: 45_000 },
	),
	test(
		"非 OMP 程序锁住文件时报告移动错误，解锁后同一条更新命令可重试",
		async (t: Context) => {
			const install = await installation(t);
			const mock = mockRelease(t, install.candidate);
			const locker = path.join(t.dir, "file-locker.exe");
			await fs.copyFile(install.installed, locker);
			const lock = await holdImage(t, locker, install.installed);

			t.step("文件不能移动时先报告目标和错误，保留旧版，不结束非 OMP 程序");
			const ui = await terminal(guardedContext(t, { ...mock.env, ...install.env }), ["update"], { cols: 180 });
			const blocked = await ui.wait("Resolve the issue and retry the replacement?");
			t.check(blocked.includes(`Could not move ${install.installed}`), "显示移动失败的具体文件", blocked);
			t.check(!blocked.includes("Force close omp processes"), "普通文件占用需要用户手动解除", blocked);
			t.equal(lock.exitCode, null);
			await install.assertOriginal();

			t.step("正常退出夹具以释放文件，再同意重试");
			lock.stdin.end();
			t.equal(await lock.exited, 0);
			await ui.type("y");
			await ui.keys("enter");
			await ui.wait("Restart omp");
			t.equal(mock.urls(), [metadataUrl, intranetUrl]);
			t.equal(digest(new Uint8Array(await Bun.file(install.installed).arrayBuffer())), digest(install.candidate));
			await install.assertNoSwapResidue();
		},
		{ timeoutMs: 45_000 },
	),
	test("终端明确拒绝结束旧会话时提示正常退出后重试，原安装不变", async (t: Context) => {
		const install = await installation(t);
		const mock = mockRelease(t, install.candidate);
		const old = await holdImage(t, install.installed);
		const ui = await terminal(
			guardedContext(t, {
				...mock.env,
				...install.env,
				OMP_E2E_ALLOWED_STOP_PID: String(old.pid),
				OMP_E2E_ALLOWED_STOP_IMAGE: install.installed,
			}),
			["update"],
			{ cols: 180 },
		);
		const prompt = await ui.wait("[y/n]");
		t.check(
			prompt.includes(`Running omp process ${old.pid}`) && prompt.includes("Force close omp processes"),
			"列出旧会话并等待选择",
			prompt,
		);
		await ui.type("n");
		await ui.keys("enter");
		const refused = await ui.wait("close the running omp processes");
		t.check(refused.includes("Update cancelled") && refused.includes("retry"), "提示先退出后重试", refused);
		t.equal(old.exitCode, null);
		t.equal(mock.urls(), [metadataUrl, intranetUrl]);
		await install.assertOriginal();
		await install.assertNoSwapResidue();
		t.equal(await Bun.file(install.relayCall).exists(), false);
	}),
	test(
		"下载中在终端按 Ctrl+C，保留旧程序且不留下未完成下载",
		async (t: Context) => {
			const install = await installation(t);
			const { fixture: mock, progress } = pausedDownload(t, install.candidate);
			const ui = await terminal(guardedContext(t, { ...mock.env, ...install.env }), ["update"], { cols: 180 });
			t.step("观察到部分字节后按 Ctrl+C，不再提供余下的文件");
			await ui.wait(progress);
			await ui.type("\x03");
			const cancelled = await ui.wait(/Update cancelled by Ctrl\+C/);
			t.check(cancelled.includes("Update cancelled by Ctrl+C"), "更新命令说明取消原因", cancelled);
			t.equal(mock.urls(), [metadataUrl, intranetUrl]);
			await install.assertOriginal();
			await install.assertNoSwapResidue();
			t.equal(await Bun.file(install.relayCall).exists(), false);
		},
		{ timeoutMs: 45_000 },
	),
];
