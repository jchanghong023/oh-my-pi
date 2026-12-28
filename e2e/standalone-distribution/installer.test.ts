import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { mockRelease, powershell } from "./fixture";

export default [
	test("Windows 安装入口拒绝把非空目录当作 omp.exe 覆盖", async (t: Context) => {
		const mock = mockRelease(t);
		const installDir = path.join(t.dir, "disposable-install");
		const directoryNamedExe = path.join(installDir, "omp.exe");
		const keep = path.join(directoryNamedExe, "keep.txt");
		await fs.mkdir(directoryNamedExe, { recursive: true });
		await Bun.write(keep, "existing user data");
		const script = path.join(t.root, "scripts", "install.ps1");
		const command =
			"[Console]::OutputEncoding = [Text.Encoding]::UTF8; $ErrorActionPreference = 'Stop'; " +
			"[Net.WebRequest]::DefaultWebProxy = [Net.WebProxy]::new([Uri]$env:HTTPS_PROXY, $false); " +
			"& $env:OMP_E2E_INSTALL_ENTRY -Binary";
		// The requested target cannot be an executable and the only network
		// path is a loopback peer that refuses any installer request. Neither
		// successful completion nor its real HKCU/PATH writes may be reached.
		const result = await t.run(
			[powershell(), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
			{
				env: {
					...mock.env,
					PATH: installDir,
					PI_INSTALL_DIR: installDir,
					PI_UPDATE_REPOSITORY: "invalid",
					OMP_E2E_INSTALL_ENTRY: script,
				},
			},
		);
		t.check(
			result.code !== 0 &&
				result.stderr.includes("Refusing to replace a directory") &&
				result.stderr.includes(directoryNamedExe),
			"正式 PowerShell 安装入口以非零退出并报告不能替换的目录",
			result,
		);
		t.equal(await Bun.file(keep).text(), "existing user data");
		t.equal(await fs.readdir(installDir), ["omp.exe"]);
		t.equal(mock.urls(), []);
	}),
];
