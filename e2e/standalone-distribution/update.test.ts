import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import {
	assetName,
	beijingTime,
	digest,
	installation,
	isolatedCli,
	metadataUrl,
	mockRelease,
	publishedAt,
	redirectUrl,
	signedUrl,
} from "./fixture";
export default [
	test("仅检查时用北京时间报告更新，不请求 EXE", async (t: Context) => {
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
		const current = await isolatedCli(t, ["update"], env);
		t.check(current.code === 0 && current.stdout.includes("Already up to date"), "更新后再次执行不重复下载", current);
		t.equal(mock.urls(), [metadataUrl, redirectUrl, signedUrl, metadataUrl]);
	}),
];
