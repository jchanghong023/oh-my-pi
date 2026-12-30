import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { powershell } from "./fixture";
export default [
	test("Windows 卸载独立版同时卸载 Bun 和 npm 全局包，保留恢复文件和会话", async (t: Context) => {
		const bin = path.join(t.dir, "managers");
		const installDir = path.join(t.dir, "standalone");
		const exe = path.join(installDir, "omp.exe");
		const recovery = path.join(installDir, `.omp.old.${"a".repeat(32)}.exe`);
		const session = path.join(t.env.OMP_CONFIG_ROOT, "session");
		const pkg = "@oh-my-pi/pi-coding-agent";
		const bunRoot = path.join(t.dir, "bun");
		const npmRoot = path.join(t.dir, "npm");
		for (const root of [bunRoot, npmRoot]) {
			await fs.mkdir(path.join(root, "node_modules", pkg), { recursive: true });
		}
		await Bun.write(exe, "standalone");
		await Bun.write(recovery, "backup");
		await Bun.write(`${recovery}.rollback`, "");
		await Bun.write(session, "saved");
		// Only disposable command shims are visible to the installer.
		await Bun.write(path.join(bin, "bun.cmd"), '@echo off\r\necho bun %*>>"%USERPROFILE%\\calls"\r\n');
		await Bun.write(
			path.join(bin, "npm.cmd"),
			[
				"@echo off",
				'if "%*"=="root -g" (echo %USERPROFILE%\\npm\\node_modules& exit /b 0)',
				'if "%*"=="prefix -g" (echo %USERPROFILE%\\npm& exit /b 0)',
				'echo npm %*>>"%USERPROFILE%\\calls"',
			].join("\r\n"),
		);
		const result = await t.run(
			[
				powershell(),
				"-NoProfile",
				"-NonInteractive",
				"-ExecutionPolicy",
				"Bypass",
				"-Command",
				"function Get-ItemProperty { throw 'Blocked registry access' }; " +
					"$env:PATH = $env:BUN_INSTALL_BIN; & $env:OMP_E2E_INSTALL_ENTRY -Uninstall",
			],
			{
				env: {
					PATH: bin,
					USERPROFILE: t.dir,
					PI_INSTALL_DIR: installDir,
					BUN_INSTALL: bunRoot,
					BUN_INSTALL_GLOBAL_DIR: bunRoot,
					BUN_INSTALL_BIN: bin,
					OMP_E2E_INSTALL_ENTRY: path.join(t.root, "scripts", "install.ps1"),
				},
			},
		);
		t.check(result.code === 0, "卸载成功", result);
		t.equal(await Bun.file(exe).exists(), false);
		t.equal((await Bun.file(path.join(t.dir, "calls")).text()).trim().split(/\r?\n/), [
			`bun remove -g ${pkg}`,
			`npm uninstall -g ${pkg}`,
		]);
		t.equal(await Bun.file(recovery).text(), "backup");
		t.equal(await Bun.file(`${recovery}.rollback`).exists(), true);
		t.equal(await Bun.file(session).text(), "saved");
	}),
];
