import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pathExists } from "@oh-my-pi/pi-utils/fs-error";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { initLoaderContext, loadNative, nativeAddonStatus } from "../packages/natives/native/loader-state.js";
import { containsLegacyVersionSentinel, containsVersionStamp } from "../packages/natives/native/version-sentinel.js";

if (process.platform !== "win32") throw new Error("devNoRust 仅支持 Windows。");

const { nativeDir, versionedDir, addonFilename, packageVersion } = initLoaderContext();
const dest = path.join(nativeDir, addonFilename);
// Bun prepends workspace node_modules/.bin launchers to PATH. Those run the
// checkout itself and cannot extract an installed binary's embedded addon.
async function findInstalledOmp(): Promise<string> {
	const override = Bun.env.PI_INSTALL_DIR?.trim();
	const dirs = override ? [override] : (Bun.env.PATH ?? "").split(path.delimiter);
	for (const entry of dirs) {
		const dir = entry.trim().replace(/^"|"$/g, "");
		if (!dir || (!override && !path.isAbsolute(dir))) continue;
		const exe = path.resolve(dir, "omp.exe");
		if (exe.toLowerCase().split(path.sep).includes("node_modules")) continue;
		if (await Bun.file(exe).exists()) return exe;
	}
	if (override) throw new Error(`PI_INSTALL_DIR 必须指向安装版 omp.exe 所在目录，请检查：${override}`);
	return path.join(Bun.env.LOCALAPPDATA!, "omp", "omp.exe");
}

const omp = await findInstalledOmp();
const installDir = path.dirname(omp);
const names = [addonFilename];
if (process.arch === "x64") names.push("pi_natives.win32-x64-baseline.node", "pi_natives.win32-x64-modern.node");

async function findAddon(dirs: string[]): Promise<Buffer | undefined> {
	let addon: Buffer | undefined;
	for (const dir of dirs) {
		for (const name of names) {
			const file = path.join(dir, name);
			if (!(await pathExists(file))) continue;
			const bytes = await fs.readFile(file);
			if (!containsVersionStamp(bytes, packageVersion) && !containsLegacyVersionSentinel(bytes, packageVersion))
				continue;
			if (addon && !addon.equals(bytes)) throw new Error(`无法确定安装版插件，请检查 PI_INSTALL_DIR 和 ${omp}。`);
			addon = bytes;
		}
	}
	return addon;
}

async function installedAddon(): Promise<Buffer | undefined> {
	const installed = await pathExists(omp);
	// Fork releases can share a version. Let the active executable extract its own
	// build, without inheriting or pruning any other build's embedded-* cache.
	await using temp = await TempDir.create("omp-native-");
	if (installed) {
		console.log(`使用安装版：${omp}`);
		const result = Bun.spawnSync([omp, "grep", "pi-natives", path.join(nativeDir, "..", "package.json")], {
			env: { ...process.env, PI_NATIVES_DIR: temp.absolute() },
			stdin: "ignore",
			stdout: "ignore",
			stderr: "pipe",
		});
		if (!result.success) throw new Error(`安装版无法加载原生插件：${omp}\n${result.stderr.toString()}`);
	}
	const root = installed ? temp.join(packageVersion) : versionedDir;
	if (await pathExists(root)) {
		const entries = await fs.readdir(root, { withFileTypes: true });
		const dirs = entries
			.filter(entry => entry.isDirectory() && entry.name.startsWith("embedded-"))
			.map(entry => path.join(root, entry.name));
		const embedded = await findAddon(dirs);
		if (embedded) {
			const hash = Bun.hash.xxHash64(embedded).toString(16).padStart(16, "0");
			if (!dirs.includes(path.join(root, `embedded-${hash}`)))
				throw new Error(`原生插件内容与构建标识不符：${root}`);
			console.log(`原生插件构建：${hash}`);
			return embedded;
		}
	}
	// Unbundled installations can ship the addon next to the executable.
	const loose = await findAddon(installed ? [installDir] : [installDir, root]);
	if (!loose && installed)
		throw new Error(`${omp} 未释放匹配的 ${addonFilename}，请检查安装版版本（需要 ${packageVersion}）和架构。`);
	return loose;
}

const addon = await installedAddon();
const existing = await pathExists(dest);
if (!addon && !existing) throw new Error(`未找到 ${addonFilename}，请将 PI_INSTALL_DIR 指向安装版 omp.exe 所在目录。`);
if (addon && (!existing || !addon.equals(await fs.readFile(dest)))) {
	const temp = `${dest}.tmp.${process.pid}`;
	try {
		await Bun.write(temp, addon);
		await fs.rename(temp, dest);
	} catch (cause) {
		await fs.rm(temp, { force: true });
		throw new Error(`无法更新 ${dest}，请关闭占用插件的进程后重试。`, { cause });
	}
	console.log("已同步安装版原生插件");
}

loadNative();
const loaded = nativeAddonStatus();
if (loaded?.path !== dest || loaded.stale || loaded.version !== packageVersion) {
	throw new Error(`项目需要 Windows 原生插件 ${packageVersion}，请检查安装版版本：${dest}`);
}
console.log(`使用原生插件 ${packageVersion}：${dest}`);
