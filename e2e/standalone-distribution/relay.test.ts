import * as fs from "node:fs/promises";
import * as path from "node:path";
import { VERSION } from "@oh-my-pi/pi-utils";
import { type Context, test } from "../helpers/suite";
import { digest, guardedContext, installation, intranetUrl, metadataUrl, mockRelease } from "./fixture";

export default [
	test(
		"更新完成后通过新启动器同步已安装 Relay 的网页资源",
		async (t: Context) => {
			const asset = Bun.file(
				path.join(t.root, "packages/coding-agent/src/tools/browser/relay/extension.generated.json"),
			);
			if (!(await asset.exists()))
				t.block(
					"当前源码未生成浏览器扩展资源；需要本仓库的 gen:relay-extension 产物，验收不会自动构建或操作 Chrome。",
				);
			const assets = (await asset.json()) as { build: string; files: Record<string, unknown> };
			const originalWorker = assets.files["background.js"];
			t.check(
				typeof originalWorker === "string" && originalWorker.length > 0,
				"当前版本有可读取的 Relay worker 产物",
				typeof originalWorker,
			);
			const install = await installation(t);
			const mock = mockRelease(t, install.candidate);
			const root = t.env.OMP_CONFIG_ROOT;
			const relayDir = path.join(root, "browser-relay");
			const installedExtension = path.join(t.dir, "existing-extension");
			const worker = path.join(installedExtension, "background.js");
			const manifest = path.join(installedExtension, "manifest.json");
			const registry = path.join(relayDir, "installs.json");
			const oldVersion = "1.1.0";
			await fs.mkdir(relayDir, { recursive: true });
			await fs.mkdir(installedExtension);
			await Bun.write(
				registry,
				JSON.stringify({ installs: [{ dir: installedExtension, ompVersion: oldVersion, writtenAt: 1 }] }),
			);
			await Bun.write(manifest, JSON.stringify({ version_name: oldVersion }));
			await Bun.write(worker, `/* old Relay ${oldVersion} */`);

			const [program, ...argv] = guardedContext(t, {}).cliArgs(["browser-relay", "sync"]);
			const cli = guardedContext(t, {
				...mock.env,
				...install.env,
				OMP_E2E_RELAY_PROGRAM: program,
				OMP_E2E_RELAY_ARGS: argv.map(arg => `"${arg}"`).join(" "),
			});
			t.step("由已验证的候选 PE 转交给本仓库的真实 browser-relay sync 入口");
			const updated = await t.run(cli.cliArgs(["update"]), { env: cli.env });
			t.check(updated.code === 0 && updated.stdout.includes("Restart omp"), "独立版更新成功并提示重启", updated);
			t.equal(mock.urls(), [metadataUrl, intranetUrl]);
			t.equal(await Bun.file(install.relayCall).text(), "candidate");
			t.equal(digest(new Uint8Array(await Bun.file(install.installed).arrayBuffer())), digest(install.candidate));
			await install.assertNoSwapResidue();

			const {
				installs: [row],
			} = await Bun.file(registry).json();
			const published = await Bun.file(worker).text();
			t.check(
				published.includes(`const OMP_INSTALL_BUILD = ${JSON.stringify(assets.build)}`) &&
					published.endsWith(originalWorker),
				"Relay worker 包含当前生成的发布资源和构建标识",
				{ size: published.length, prefix: published.slice(0, 160) },
			);
			t.equal((await Bun.file(manifest).json()).version_name, VERSION);
			t.equal(row.ompVersion, VERSION);
			// Sync works on the real files in the isolated Relay registry; it never
			// registers a native host or asks Chrome to start.
			t.equal(await Bun.file(path.join(relayDir, "native-host.cmd")).exists(), false);
		},
		{ timeoutMs: 45_000 },
	),
];
