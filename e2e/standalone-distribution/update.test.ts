import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import {
	assetName,
	beijingTime,
	digest,
	holdImage,
	installation,
	intranetUrl,
	isolatedCli,
	metadataUrl,
	mockRelease,
	publishedAt,
	redirectUrl,
	signedUrl,
} from "./fixture";

const downloadFailureCases = [
	{
		reason: "404 文件不可用",
		response: () => new Response(null, { status: 404 }),
		diagnostic: /HTTP 404: file not available/,
	},
	{
		reason: "503 暂不可用且下次可重试",
		response: () => new Response(null, { status: 503 }),
		diagnostic: /HTTP 503: temporarily unavailable/,
		retry: true,
	},
	{
		reason: "302 重定向不跟随也不回退 CNB",
		response: () => new Response(null, { status: 302, headers: { location: signedUrl } }),
		diagnostic: /Intranet OMP download failed \(HTTP 302\)/,
	},
	{
		reason: "短文件大小不符",
		response: (bytes: Uint8Array) => new Response(bytes.slice(0, -1)),
		diagnostic: /Download size mismatch/,
	},
	{
		reason: "等长篡改的文件散列不符",
		response: (bytes: Uint8Array) => {
			const bad = bytes.slice();
			bad[bad.length - 1] ^= 0xff;
			return new Response(bad);
		},
		diagnostic: /Download digest mismatch/,
	},
];

export default [
	test("仅检查时用北京时间报告更新，再次检查相同附件不请求 EXE", async (t: Context) => {
		const install = await installation(t);
		const mock = mockRelease(t, install.candidate);
		const env = { ...mock.env, ...install.env };
		t.step("默认来源仅检查 CNB 元数据，不请求内网 EXE");
		const before = await fs.readdir(install.installedDir);
		const result = await isolatedCli(t, ["update", "--check"], env);
		t.check(
			result.code === 0 && result.stdout.includes(`New binary available: ${beijingTime}`),
			"报告 CNB 附件的北京时间",
			result,
		);
		t.equal(mock.requests, [
			{
				url: metadataUrl,
				method: "GET",
				accept: "application/vnd.cnb.api+json",
				redirect: "manual",
				proxyDisabled: false,
			},
		]);
		t.equal(await fs.readdir(install.installedDir), before);
		await install.assertOriginal();

		t.step("附件时间等于文件修改时间时不下载");
		const time = new Date(publishedAt);
		await fs.utimes(install.installed, time, time);
		const current = await isolatedCli(t, ["update"], { ...env, JCHTOOLS_UPDATE_SOURCE: "CNB" });
		t.check(current.code === 0 && current.stdout.includes("Already up to date"), "手动更新识别同一份附件", current);
		t.equal(mock.urls(), [metadataUrl, metadataUrl]);
		await install.assertOriginal();
	}),
	test("CNB 手动更新接受同版本的新附件并仅替换隔离安装", async (t: Context) => {
		const install = await installation(t);
		const mock = mockRelease(t, install.candidate);
		const untouchedDir = path.join(t.dir, "another-install");
		await fs.mkdir(untouchedDir);
		const untouched = path.join(untouchedDir, "omp.exe");
		await fs.copyFile(install.installed, untouched);
		const env = { ...mock.env, ...install.env, JCHTOOLS_UPDATE_SOURCE: "CNB" };
		t.step("手动下载并替换同标签、同版本而发布时间较新的文件");
		const updated = await isolatedCli(t, ["update"], env);
		t.check(
			updated.code === 0 &&
				updated.stdout.includes(`Downloading ${assetName}`) &&
				updated.stdout.includes("Installing update"),
			"重定向下载和阶段提示成功",
			updated,
		);
		t.check(!/(^|[^\r])\r[^\n]/u.test(updated.stdout), "管道输出没有实时进度控制回车", updated.stdout);
		t.equal(mock.urls(), [metadataUrl, redirectUrl, signedUrl]);
		t.equal(digest(new Uint8Array(await Bun.file(install.installed).arrayBuffer())), digest(install.candidate));
		t.equal(digest(new Uint8Array(await Bun.file(untouched).arrayBuffer())), install.original);
		t.equal((await fs.stat(install.installed)).mtime.toISOString(), new Date(publishedAt).toISOString());
		t.equal((await t.run([install.installed, "--version"], { env: install.env })).stdout.trim(), "omp/4.5.6");
		t.equal(await Bun.file(install.relayCall).text(), "candidate");
		await install.assertNoSwapResidue();
	}),
	test("Windows 并发更新：下载期间已安装较新附件，旧下载不能覆盖它", async (t: Context) => {
		const install = await installation(t);
		const stale = new Uint8Array(await Bun.file(install.installed).arrayBuffer());
		const mock = mockRelease(t, stale);
		const newerAt = new Date(Date.parse(publishedAt) + 1000);
		const winner = path.join(t.dir, "winner.exe");
		await Bun.write(winner, install.candidate);
		await fs.utimes(winner, newerAt, newerAt);
		t.step("另一安装在旧附件下载结束前完成替换");
		mock.respondWith(
			() =>
				new Response(
					new ReadableStream<Uint8Array>({
						async start(controller) {
							await fs.rename(winner, install.installed);
							controller.enqueue(stale);
							controller.close();
						},
					}),
				),
		);
		const result = await isolatedCli(t, ["update"], { ...mock.env, ...install.env, JCHTOOLS_UPDATE_SOURCE: "CNB" });
		t.check(result.code === 0 && result.stdout.includes("Already up to date"), "跳过过期附件并正常退出", result);
		t.equal(mock.urls(), [metadataUrl, redirectUrl, signedUrl]);
		t.equal(digest(new Uint8Array(await Bun.file(install.installed).arrayBuffer())), digest(install.candidate));
		t.equal((await fs.stat(install.installed)).mtime.toISOString(), newerAt.toISOString());
		t.equal(await Bun.file(install.relayCall).exists(), false);
		await install.assertNoSwapResidue();
	}),
	...downloadFailureCases.map(({ reason, response, diagnostic, retry }) =>
		test(`默认下载：${reason}，保留原程序并清理临时文件`, async (t: Context) => {
			const install = await installation(t);
			const mock = mockRelease(t, install.candidate);
			mock.respondWith(() => response(install.candidate));
			t.step("只把实际选定的下载 URL 路由到模拟服务，不连接真实内网");
			const result = await isolatedCli(t, ["update"], { ...mock.env, ...install.env });
			t.check(result.code !== 0 && diagnostic.test(result.stderr), `非零退出并报告 ${reason}`, result);
			t.equal(mock.urls(), [metadataUrl, intranetUrl]);
			const payload = mock.requests[1];
			t.equal(
				{ method: payload.method, redirect: payload.redirect, proxyDisabled: payload.proxyDisabled },
				{ method: "GET", redirect: "manual", proxyDisabled: true },
			);
			await install.assertOriginal();
			await install.assertNoSwapResidue();
			t.equal(await Bun.file(install.relayCall).exists(), false);

			if (retry) {
				t.step("模拟文件恢复可用，用户再次手动更新而不重新准备安装");
				mock.respondWith(() => new Response(install.candidate));
				const retried = await isolatedCli(t, ["update"], { ...mock.env, ...install.env });
				t.check(
					retried.code === 0 && retried.stdout.includes("Restart omp"),
					"再次手动执行后安装这份附件",
					retried,
				);
				t.equal(mock.urls(), [metadataUrl, intranetUrl, metadataUrl, intranetUrl]);
				t.equal(digest(new Uint8Array(await Bun.file(install.installed).arrayBuffer())), digest(install.candidate));
				await install.assertNoSwapResidue();
			}
		}),
	),
	...[
		{ name: "响应发送部分数据后连接断开", closeSocket: true, diagnostic: /ECONNRESET|socket.*closed/i },
		{ name: "响应不再发送数据时下载超时", closeSocket: false, diagnostic: /timeout|timed out/i },
	].map(({ name, closeSocket, diagnostic }) =>
		test(name, async (t: Context) => {
			const install = await installation(t);
			const mock = mockRelease(t, install.candidate);
			mock.respondWith((request, server) => {
				if (closeSocket) server.timeout(request, 1);
				return new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(install.candidate.subarray(0, 137));
						},
					}),
				);
			});
			t.step("让真实下载流断开或保持沉默，不补发剩余字节");
			const result = await isolatedCli(t, ["update"], { ...mock.env, ...install.env });
			t.check(result.code !== 0 && diagnostic.test(result.stderr), `更新应报告${name}且返回非零`, result);
			t.equal(mock.urls(), [metadataUrl, intranetUrl]);
			await install.assertOriginal();
			await install.assertNoSwapResidue();
			t.equal(await Bun.file(install.relayCall).exists(), false);
		}),
	),
	test("校验通过后发现目录里的 OMP 仍运行：无交互终端时不杀进程也不移动旧文件", async (t: Context) => {
		const install = await installation(t);
		const locked = await holdImage(t, install.installed);
		const mock = mockRelease(t, install.candidate);
		t.step("保持隔离 OMP 进程运行，从管道发起已校验的更新");
		const result = await isolatedCli(t, ["update"], { ...mock.env, ...install.env });
		t.check(
			result.code !== 0 &&
				result.stdout.includes(`Running omp process ${locked.pid}:`) &&
				result.stdout.includes(install.installed),
			"列出目标映像及其 PID",
			result,
		);
		t.check(
			result.stderr.includes("close the running omp processes") && result.stderr.includes("retry"),
			"提示正常退出后重试",
			result,
		);
		t.equal(mock.urls(), [metadataUrl, intranetUrl]);
		t.equal(locked.exitCode, null);
		await install.assertOriginal();
		await install.assertNoSwapResidue();
	}),
	test("已下载的新程序替换后版本核验失败时恢复可用旧版本", async (t: Context) => {
		const install = await installation(t);
		const mock = mockRelease(t, install.candidate);
		t.step("模拟新文件能启动，但在最终安装路径报告错误版本");
		const result = await isolatedCli(t, ["update"], { ...mock.env, ...install.env, OMP_E2E_BAD_FINAL_VERSION: "1" });
		t.check(
			result.code !== 0 && result.stderr.includes("4.5.7") && result.stderr.includes("4.5.6"),
			"明确报告安装后版本与候选版本不一致",
			result,
		);
		t.equal(mock.urls(), [metadataUrl, intranetUrl]);
		await install.assertOriginal();
		await install.assertNoSwapResidue();
		t.equal(await Bun.file(install.relayCall).exists(), false);
	}),
];
