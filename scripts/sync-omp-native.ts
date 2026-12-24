import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pathExists } from "@oh-my-pi/pi-utils/fs-error";
import { initLoaderContext, loadNative, nativeAddonStatus } from "../packages/natives/native/loader-state.js";
import { containsLegacyVersionSentinel, containsVersionStamp } from "../packages/natives/native/version-sentinel.js";

if (process.platform !== "win32") throw new Error("devNoRust 仅支持 Windows。");

const { nativeDir, versionedDir, addonFilename, packageVersion } = initLoaderContext();
const dest = path.join(nativeDir, addonFilename);
const omp = Bun.which("omp.exe");
const installDir = Bun.env.PI_INSTALL_DIR || (omp ? path.dirname(omp) : path.join(Bun.env.LOCALAPPDATA!, "omp"));
const dirs = [installDir, versionedDir];
if (await pathExists(versionedDir)) {
	for (const entry of await fs.readdir(versionedDir, { withFileTypes: true })) {
		if (entry.isDirectory() && entry.name.startsWith("embedded-")) dirs.push(path.join(versionedDir, entry.name));
	}
}

const names = [addonFilename];
if (process.arch === "x64") names.push("pi_natives.win32-x64-baseline.node", "pi_natives.win32-x64-modern.node");
let source: string | undefined;
let addon: Buffer | undefined;
for (const dir of dirs) {
	for (const name of names) {
		const file = path.join(dir, name);
		if (!(await pathExists(file))) continue;
		const bytes = await fs.readFile(file);
		if (!containsVersionStamp(bytes, packageVersion) && !containsLegacyVersionSentinel(bytes, packageVersion))
			continue;
		if (addon && !addon.equals(bytes)) throw new Error(`找到不同的同版本插件，请确认来源：\n${source}\n${file}`);
		source = file;
		addon = bytes;
	}
}

const existing = await pathExists(dest);
if (!addon && !existing)
	throw new Error(
		`请先运行一次 Windows 安装版 OMP ${packageVersion}，再重试。未找到 ${addonFilename}：${versionedDir}`,
	);
if (addon && (!existing || !addon.equals(await fs.readFile(dest)))) {
	const temp = `${dest}.tmp.${process.pid}`;
	try {
		await Bun.write(temp, addon);
		await fs.rename(temp, dest);
	} catch (cause) {
		await fs.rm(temp, { force: true });
		throw new Error(`无法更新 ${dest}，请关闭占用插件的进程后重试。`, { cause });
	}
	console.log(`已同步 ${source}`);
}

loadNative();
const loaded = nativeAddonStatus();
if (loaded?.path !== dest || loaded.stale || loaded.version !== packageVersion) {
	throw new Error(`项目需要 Windows 原生插件 ${packageVersion}，请检查安装版版本：${dest}`);
}
console.log(`使用原生插件 ${packageVersion}：${dest}`);
