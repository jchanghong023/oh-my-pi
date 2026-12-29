import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { assetName, digest, installation, metadataUrl, mockRelease, powershell, publishedAt } from "./fixture";

// Windows PowerShell runs each CNB request in a separate job. Isolate that
// boundary, process enumeration and the user PATH mutex, never registry data.
const guardedInstaller = String.raw`
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
[Net.WebRequest]::DefaultWebProxy = [Net.WebProxy]::new([Uri]$env:HTTPS_PROXY, $false)
function Start-Job {
    param($ArgumentList, $ScriptBlock)
    if ($ArgumentList[0] -cne $env:FIXTURE_METADATA_URL) { throw 'Unexpected download' }
    Microsoft.PowerShell.Core\Start-Job -ScriptBlock { @{success=$true; release_json=$env:FIXTURE_METADATA} }
}
function New-Object { throw 'Fixture blocked user PATH mutex' }
function Stop-Process { throw 'Unexpected process termination' }
function Get-CimInstance {
    @(
        @{ ProcessId = 2101; ExecutablePath = (Join-Path $env:PI_INSTALL_DIR 'omp.exe') }
        @{ ProcessId = 2102; ExecutablePath = (Join-Path $env:FIXTURE_ALIAS 'omp.exe') }
        @{ ProcessId = 2103; ExecutablePath = (Join-Path $env:TEMP 'omp.exe') }
    )
}
if ($env:FIXTURE_EXACT -eq 'yes') { & $env:OMP_E2E_INSTALL_ENTRY -Binary -Ref rolling }
else { & $env:OMP_E2E_INSTALL_ENTRY -Binary }
`;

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
	test("Windows 重装保留来源未知的新版，指定旧附件时只列出安装目录内的占用", async (t: Context) => {
		const image = await installation(t);
		const mock = mockRelease(t, image.candidate);
		const newer = new Date("2025-04-05T00:00:00Z");
		await fs.utimes(image.installed, newer, newer);
		await Bun.write(path.join(image.installedDir, `.omp.tmp.1.${"a".repeat(32)}.exe`), image.candidate);
		const alias = path.join(t.dir, "BIN");
		const sameDirectory = await Bun.file(path.join(alias, "omp.exe")).exists();
		if (!sameDirectory) await fs.mkdir(alias);
		const run = (exact: string) =>
			t.run(
				[powershell(), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", guardedInstaller],
				{
					env: {
						...mock.env,
						...image.env,
						PI_INSTALL_DIR: image.installedDir,
						TEMP: t.dir,
						TMP: t.dir,
						FIXTURE_ALIAS: alias,
						FIXTURE_EXACT: exact,
						FIXTURE_METADATA_URL: metadataUrl,
						FIXTURE_METADATA: JSON.stringify({
							tag_name: "rolling",
							assets: [
								{
									name: assetName,
									size: image.candidate.length,
									hash_algo: "sha256",
									hash_value: digest(image.candidate),
									updated_at: publishedAt,
								},
							],
						}),
						OMP_E2E_INSTALL_ENTRY: path.join(t.root, "scripts", "install.ps1"),
					},
				},
			);
		const ordinary = await run("no");
		t.check(
			ordinary.code === 0 &&
				ordinary.stdout.includes("already up to date") &&
				ordinary.stdout.includes("Fixture blocked user PATH mutex"),
			"无来源标记也不回退，仍尝试检查 PATH",
			ordinary,
		);
		await image.assertOriginal();
		await fs.writeFile(`${image.installed}:OmpCnbRelease`, `${metadataUrl}/truncated\n`);
		await fs.utimes(image.installed, newer, newer);
		const invalid = await run("no");
		t.check(
			invalid.code === 0 && invalid.stdout.includes("already up to date"),
			"损坏的来源记录不能作为切换发布来源的依据",
			invalid,
		);
		await image.assertOriginal();
		const exact = await run("yes");
		t.check(
			exact.code !== 0 &&
				exact.stdout.includes("PID=2101") &&
				exact.stdout.includes("PID=2102") === sameDirectory &&
				!exact.stdout.includes("PID=2103"),
			"明确指定旧附件后检查占用，非交互模式保留原程序，大小写别名按实际目录判断",
			exact,
		);
		await image.assertOriginal();
	}),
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
