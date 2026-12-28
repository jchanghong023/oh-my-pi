import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { assetName, installation, isolatedCli, mockRelease, signedUrl } from "./fixture";

const defaultMetadata = "https://cnb.cool/jchanghong/bin/-/releases/tags/omp";
const defaultAttachment = `https://cnb.cool/jchanghong/bin/-/releases/download/omp/${assetName}`;

export default [
	test("默认 CNB 更新为每个目标使用模拟的 Windows 自动代理，解析失效后仍可检查", async (t: Context) => {
		const install = await installation(t);
		const mock = mockRelease(t, install.candidate, true);
		const ledger = path.join(t.dir, "proxy-requests.txt");
		const env = {
			...mock.env,
			...install.env,
			PI_PROXY: "",
			HTTP_PROXY: "",
			HTTPS_PROXY: "",
			ALL_PROXY: "",
			JCHTOOLS_UPDATE_SOURCE: "CNB",
			OMP_E2E_WINDOWS_PROXY_LEDGER: ledger,
		};
		t.step("用可控的 Windows 查询程序替代外部代理解析，不读取、写入或使用用户 PAC");
		const result = await isolatedCli(t, ["update"], { ...env, OMP_E2E_WINDOWS_PROXY_ANSWER: mock.local });
		t.check(
			result.code === 0 && result.stdout.includes("Restart omp"),
			"模拟系统自动代理可用于默认 CNB 更新",
			result,
		);
		const updateTargets = [defaultMetadata, defaultAttachment, signedUrl];
		t.equal(mock.urls(), updateTargets);
		t.equal((await Bun.file(ledger).text()).trim().split("\n"), ["static", ...updateTargets]);
		t.equal(mock.proxies, [mock.local, mock.local, mock.local]);

		t.step("系统代理查询程序不可用时按默认网络路径请求且检查仍成功");
		const fallback = await isolatedCli(t, ["update", "--check"], env);
		t.check(
			fallback.code === 0 && fallback.stdout.includes("Already up to date"),
			"没有自动代理时沿用原网络路由",
			fallback,
		);
		t.equal(mock.urls(), [...updateTargets, defaultMetadata]);
		t.equal((await Bun.file(ledger).text()).trim().split("\n"), [
			"static",
			...updateTargets,
			"static",
			defaultMetadata,
		]);
		t.equal(mock.proxies, [mock.local, mock.local, mock.local, null]);
		await install.assertNoSwapResidue();
	}),
];
